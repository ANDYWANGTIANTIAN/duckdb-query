"""Pi coding-agent plugin lifecycle manager.

Manages the isolated ``<UserData>/plugins/pi/`` directory, pinned platform
release metadata, background HTTP(S) download, offline ``.zip`` archive import
(with strict Zip Slip protection and SHA-256 verification), built-in extension
and CPA audit skill seeding, runtime verification, and uninstallation.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import platform
import re
import shutil
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.parse
import uuid
import zipfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, Dict, List, Optional, Tuple

import httpx

from core.common import crypto
from core.common.paths import get_user_data_dir
from core.common.timezone_utils import get_current_time_iso
from core.services import ai_config

logger = logging.getLogger(__name__)

# ==================== Pinned Platform Asset Manifest ====================

PI_EXPECTED_VERSION = "1.10.0"
_MAX_ARCHIVE_BYTES = 512 * 1024 * 1024  # 512 MiB
_MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024  # 1 GiB
_MAX_ARCHIVE_ENTRIES = 2048
_DOWNLOAD_CHUNK_SIZE = 256 * 1024
_DOWNLOAD_CONNECT_TIMEOUT_SECONDS = 15.0
_DOWNLOAD_TIMEOUT_SECONDS = 60.0
_VERIFY_BINARY_TIMEOUT_SECONDS = 15
_VERIFY_LLM_TIMEOUT_SECONDS = 25
_SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_ANTHROPIC_VERSION = "2023-06-01"

# China mainland accessible GitHub Release acceleration proxies tried automatically
# before falling back to direct github.com. Every download is verified against the
# pinned official SHA-256 digest before extraction.
CHINA_GITHUB_MIRROR_PREFIXES: Tuple[str, ...] = (
    "https://gh-proxy.com/",
    "https://ghfast.top/",
    "https://ghproxy.net/",
)


@dataclass(frozen=True)
class PlatformAsset:
    """Pinned release artifact metadata for a single target platform."""

    platform_id: str
    version: str
    default_url: str
    sha256: str
    binary_name: str


PLATFORM_ASSETS: Dict[str, PlatformAsset] = {
    "windows-x64": PlatformAsset(
        platform_id="windows-x64",
        version=PI_EXPECTED_VERSION,
        default_url=(
            f"https://github.com/earendil-works/pi/releases/download/"
            f"v{PI_EXPECTED_VERSION}/pi-windows-x64.zip"
        ),
        sha256="ebfb395df6253aebf410f1efb27c8bc763d126b525f6a6b0adef6b952e5761cb",
        binary_name="pi.exe",
    ),
    "windows-arm64": PlatformAsset(
        platform_id="windows-arm64",
        version=PI_EXPECTED_VERSION,
        default_url=(
            f"https://github.com/earendil-works/pi/releases/download/"
            f"v{PI_EXPECTED_VERSION}/pi-windows-arm64.zip"
        ),
        sha256="28cd1c08118f53f643067af6f10b035cfa23138613da4356f67543400ed6f527",
        binary_name="pi.exe",
    ),
    "darwin-arm64": PlatformAsset(
        platform_id="darwin-arm64",
        version=PI_EXPECTED_VERSION,
        default_url=(
            f"https://github.com/earendil-works/pi/releases/download/"
            f"v{PI_EXPECTED_VERSION}/pi-darwin-arm64.tar.gz"
        ),
        sha256="f62b267c3f5a47b5cf2c560f883b599f530be1729e5a33b4df4769e9b32b1f8f",
        binary_name="pi",
    ),
    "darwin-x64": PlatformAsset(
        platform_id="darwin-x64",
        version=PI_EXPECTED_VERSION,
        default_url=(
            f"https://github.com/earendil-works/pi/releases/download/"
            f"v{PI_EXPECTED_VERSION}/pi-darwin-x64.tar.gz"
        ),
        sha256="ef00212bb6347f81c9c0ab1fde4d07ba958ffb26078e07e6c6202ab1907fe4e6",
        binary_name="pi",
    ),
    "linux-x64": PlatformAsset(
        platform_id="linux-x64",
        version=PI_EXPECTED_VERSION,
        default_url=(
            f"https://github.com/earendil-works/pi/releases/download/"
            f"v{PI_EXPECTED_VERSION}/pi-linux-x64.tar.gz"
        ),
        sha256="9d3ab63c88f9974b74526b206592f50b2ef6e5858a5016d174a0234b28a6bd82",
        binary_name="pi",
    ),
    "linux-arm64": PlatformAsset(
        platform_id="linux-arm64",
        version=PI_EXPECTED_VERSION,
        default_url=(
            f"https://github.com/earendil-works/pi/releases/download/"
            f"v{PI_EXPECTED_VERSION}/pi-linux-arm64.tar.gz"
        ),
        sha256="8a481b3a167f8442813e2263b1f6025a99480ac39b1d02f841b4627a8b2aaaba",
        binary_name="pi",
    ),
}


class PiPluginError(RuntimeError):
    """Structured error raised by Pi plugin management operations."""

    def __init__(
        self,
        message: str,
        code: str = "PI_PLUGIN_ERROR",
        status_code: int = 400,
        details: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.details = details or {}


# ==================== Path Helpers ====================


def get_platform_key() -> str:
    """Resolve the current OS/arch key matching PLATFORM_ASSETS."""
    machine = (platform.machine() or "").lower()
    is_arm = machine in ("arm64", "aarch64")
    if sys.platform.startswith("win"):
        return "windows-arm64" if is_arm else "windows-x64"
    if sys.platform == "darwin":
        return "darwin-arm64" if is_arm else "darwin-x64"
    return "linux-arm64" if is_arm else "linux-x64"


def get_platform_asset() -> PlatformAsset:
    """Return the pinned PlatformAsset for the current OS/arch."""
    return PLATFORM_ASSETS[get_platform_key()]


def get_pi_binary_name() -> str:
    """Return the platform-appropriate Pi executable filename."""
    return "pi.exe" if sys.platform.startswith("win") else "pi"


def get_pi_plugin_dir() -> Path:
    """Return ``<UserData>/plugins/pi`` root directory."""
    return get_user_data_dir() / "plugins" / "pi"


def get_pi_bin_dir() -> Path:
    """Return ``<UserData>/plugins/pi/bin`` directory."""
    return get_pi_plugin_dir() / "bin"


def get_pi_binary_path() -> Path:
    """Return ``<UserData>/plugins/pi/bin/pi(.exe)`` path."""
    return get_pi_bin_dir() / get_pi_binary_name()


def get_pi_manifest_path() -> Path:
    """Return ``<UserData>/plugins/pi/manifest.json`` path."""
    return get_pi_plugin_dir() / "manifest.json"


def get_pi_agent_home_dir() -> Path:
    """Return ``<UserData>/plugins/pi/agent-home`` directory."""
    return get_pi_plugin_dir() / "agent-home"


def get_pi_sessions_dir() -> Path:
    """Return ``<UserData>/plugins/pi/sessions`` directory."""
    return get_pi_plugin_dir() / "sessions"


def get_pi_ext_dir() -> Path:
    """Return ``<UserData>/plugins/pi/ext`` directory."""
    return get_pi_plugin_dir() / "ext"


def get_pi_ext_path() -> Path:
    """Return ``<UserData>/plugins/pi/ext/duckquery-cpa.ts`` path."""
    return get_pi_ext_dir() / "duckquery-cpa.ts"


def get_pi_skills_dir() -> Path:
    """Return ``<UserData>/plugins/pi/skills`` directory."""
    return get_pi_plugin_dir() / "skills"


def get_bundled_assets_dir() -> Path:
    """Locate bundled ``assets/pi`` across source tree and PyInstaller frozen bundle."""
    candidates: List[Path] = []
    meipass = getattr(sys, "_MEIPASS", None)
    if getattr(sys, "frozen", False):
        if meipass:
            candidates.append(Path(meipass) / "assets" / "pi")
        candidates.append(Path(sys.executable).resolve().parent / "assets" / "pi")
    # Source tree: api/core/services/pi_plugin_manager.py -> api/assets/pi
    candidates.append(Path(__file__).resolve().parents[2] / "assets" / "pi")
    for candidate in candidates:
        if candidate.is_dir():
            return candidate
    return candidates[-1]


def is_pi_installed() -> bool:
    """Return True when the Pi executable is present and non-empty."""
    binary = get_pi_binary_path()
    try:
        return binary.is_file() and binary.stat().st_size > 0
    except OSError:
        return False


# ==================== Manifest & Hashing Helpers ====================


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _atomic_write_json(path: Path, payload: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(path.parent),
        prefix=f"{path.name}.",
        suffix=".tmp",
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
        os.replace(tmp_name, str(path))
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _read_manifest() -> Dict[str, Any]:
    path = get_pi_manifest_path()
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError) as exc:
        logger.warning("Failed to read Pi plugin manifest: %s", exc)
        return {}


def _write_manifest(data: Dict[str, Any]) -> None:
    _atomic_write_json(get_pi_manifest_path(), data)


def _normalize_sha256(expected_sha256: Optional[str]) -> Optional[str]:
    if expected_sha256 is None:
        return None
    cleaned = expected_sha256.strip().lower()
    if not cleaned:
        return None
    if not _SHA256_RE.match(cleaned):
        raise PiPluginError(
            "Invalid expected_sha256: must be a 64-character hexadecimal string",
            code="VALIDATION_ERROR",
            status_code=400,
        )
    return cleaned


def _validate_download_url(url: str) -> str:
    cleaned = (url or "").strip()
    if not cleaned:
        raise PiPluginError(
            "Download URL must not be empty",
            code="VALIDATION_ERROR",
            status_code=400,
        )
    parsed = urllib.parse.urlparse(cleaned)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise PiPluginError(
            "Invalid download URL: only http:// and https:// URLs are allowed",
            code="VALIDATION_ERROR",
            status_code=400,
        )
    return cleaned


# ==================== Built-in Asset Seeding ====================


def _sync_file_if_changed(src: Path, dst: Path) -> bool:
    """Copy src to dst when dst is missing or content differs. Return True if updated."""
    src_bytes = src.read_bytes()
    if dst.is_file():
        try:
            if dst.read_bytes() == src_bytes:
                return False
        except OSError:
            pass
    dst.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(dst.parent),
        prefix=f"{dst.name}.",
        suffix=".tmp",
    )
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(src_bytes)
        os.replace(tmp_name, str(dst))
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return True


def ensure_pi_assets_seeded() -> Dict[str, Any]:
    """Seed built-in Pi extension and CPA audit skills into ``<UserData>/plugins/pi/``.

    Updates built-in assets when the application upgrades while preserving any
    user-created custom skills in ``<UserData>/plugins/pi/skills/``.
    """
    plugin_dir = get_pi_plugin_dir()
    for subdir in (
        plugin_dir,
        get_pi_bin_dir(),
        get_pi_agent_home_dir(),
        get_pi_sessions_dir(),
        get_pi_ext_dir(),
        get_pi_skills_dir(),
    ):
        subdir.mkdir(parents=True, exist_ok=True)

    # Ensure offline-safe default settings.json exists in agent-home without overwriting user config.
    settings_path = get_pi_agent_home_dir() / "settings.json"
    if not settings_path.is_file():
        _atomic_write_json(
            settings_path,
            {
                "offline": True,
                "telemetry": False,
                "autoUpdate": False,
            },
        )

    bundled_dir = get_bundled_assets_dir()
    seeded_ext = False
    bundled_ext = bundled_dir / "duckquery-cpa.ts"
    target_ext = get_pi_ext_path()
    if bundled_ext.is_file():
        seeded_ext = _sync_file_if_changed(bundled_ext, target_ext)

    seeded_skills: List[str] = []
    bundled_skills_dir = bundled_dir / "skills"
    target_skills_dir = get_pi_skills_dir()
    if bundled_skills_dir.is_dir():
        for md_file in sorted(bundled_skills_dir.glob("*.md")):
            if not md_file.is_file():
                continue
            target_md = target_skills_dir / md_file.name
            if _sync_file_if_changed(md_file, target_md):
                seeded_skills.append(md_file.name)

    # Optional pre-bundled offline Pi archive staged by build-windows-offline.ps1 -BundlePiAgent.
    if not is_pi_installed():
        prebuilt_dir = bundled_dir / "prebuilt"
        if prebuilt_dir.is_dir():
            archives = sorted(
                p
                for p in prebuilt_dir.iterdir()
                if p.is_file() and (p.name.endswith(".zip") or p.name.endswith(".tar.gz") or p.name.endswith(".tgz"))
            )
            if archives:
                try:
                    import_offline_archive(
                        archives[0].read_bytes(),
                        filename=archives[0].name,
                        source="bundled",
                    )
                except Exception as exc:
                    logger.warning("Failed to seed prebuilt Pi archive %s: %s", archives[0].name, exc)

    return {
        "seeded_ext": seeded_ext,
        "seeded_skills": seeded_skills,
        "ext_path": str(target_ext),
        "skills_dir": str(target_skills_dir),
    }


# ==================== Install Progress State ====================

_progress_lock = threading.Lock()
_install_progress: Dict[str, Any] = {
    "status": "idle",
    "progress_pct": 0,
    "bytes_done": 0,
    "bytes_total": 0,
    "message": "",
    "task_id": None,
}


def get_install_progress() -> Dict[str, Any]:
    """Return current install/download progress snapshot."""
    with _progress_lock:
        return {
            "status": _install_progress["status"],
            "progress_pct": _install_progress["progress_pct"],
            "bytes_done": _install_progress["bytes_done"],
            "bytes_total": _install_progress["bytes_total"],
            "message": _install_progress["message"],
        }


def _set_install_progress(**fields: Any) -> None:
    with _progress_lock:
        _install_progress.update(fields)


def _reset_install_progress() -> None:
    _set_install_progress(
        status="idle",
        progress_pct=0,
        bytes_done=0,
        bytes_total=0,
        message="",
        task_id=None,
    )


# ==================== PiBridge Lazy Hooks ====================


def _is_bridge_running() -> bool:
    try:
        from core.services import pi_bridge

        if hasattr(pi_bridge, "is_running"):
            return bool(pi_bridge.is_running())
        if hasattr(pi_bridge, "get_pi_bridge"):
            bridge = pi_bridge.get_pi_bridge()
            return bool(getattr(bridge, "is_running", lambda: False)())
    except Exception:
        return False
    return False


def _stop_bridge_if_running() -> None:
    try:
        from core.services import pi_bridge

        if hasattr(pi_bridge, "shutdown_sync"):
            pi_bridge.shutdown_sync()
    except Exception as exc:
        logger.warning("Failed to stop running PiBridge during uninstall: %s", exc)


# ==================== Status ====================


def get_status() -> Dict[str, Any]:
    """Return current Pi plugin installation, verification, and runtime status."""
    asset = get_platform_asset()
    manifest = _read_manifest()
    binary_path = get_pi_binary_path()
    installed = is_pi_installed()

    sha256_ok = False
    if installed:
        recorded_bin_hash = manifest.get("binary_sha256")
        if recorded_bin_hash:
            try:
                sha256_ok = _sha256_file(binary_path) == str(recorded_bin_hash).lower()
            except OSError:
                sha256_ok = False
        else:
            sha256_ok = False

    engine_active = False
    try:
        cfg = ai_config.load_ai_settings()
        engine_active = bool(installed and cfg.get("engine") == "pi")
    except Exception:
        engine_active = False

    progress = get_install_progress()
    error_msg: Optional[str] = manifest.get("error")
    if not error_msg and progress["status"] == "error" and progress["message"]:
        error_msg = progress["message"]

    return {
        "installed": installed,
        "version": manifest.get("version") if installed else None,
        "expected_version": asset.version,
        "binary_path": str(binary_path) if installed else None,
        "sha256_ok": sha256_ok,
        "running": _is_bridge_running(),
        "engine_active": engine_active,
        "last_verified_at": manifest.get("last_verified_at"),
        "error": error_msg,
    }


# ==================== Safe Archive Import (Offline .zip / .tar.gz) ====================


def _validate_archive_entry_path(raw_name: str, staging_root: Path) -> Path:
    """Validate an archive entry path against Zip/Tar Slip path traversal attacks."""
    if not raw_name or "\x00" in raw_name:
        raise PiPluginError(
            "Archive contains an invalid entry name",
            code="ZIP_SLIP_REJECTED",
            status_code=400,
        )

    # Reject POSIX absolute paths, Windows absolute/UNC paths, and drive letters.
    if raw_name.startswith(("/", "\\")):
        raise PiPluginError(
            f"Archive entry uses an absolute path: {raw_name}",
            code="ZIP_SLIP_REJECTED",
            status_code=400,
        )
    win_path = PureWindowsPath(raw_name)
    posix_path = PurePosixPath(raw_name.replace("\\", "/"))
    if win_path.is_absolute() or win_path.drive or posix_path.is_absolute():
        raise PiPluginError(
            f"Archive entry uses an absolute or drive-qualified path: {raw_name}",
            code="ZIP_SLIP_REJECTED",
            status_code=400,
        )
    if ".." in posix_path.parts or ".." in win_path.parts:
        raise PiPluginError(
            f"Archive entry contains path traversal sequence: {raw_name}",
            code="ZIP_SLIP_REJECTED",
            status_code=400,
        )

    clean_parts = [part for part in posix_path.parts if part not in ("", ".")]
    target = (staging_root / Path(*clean_parts)).resolve() if clean_parts else staging_root.resolve()
    root_resolved = staging_root.resolve()
    try:
        target.relative_to(root_resolved)
    except ValueError as exc:
        raise PiPluginError(
            f"Archive entry escapes target directory: {raw_name}",
            code="ZIP_SLIP_REJECTED",
            status_code=400,
        ) from exc
    return target


def _validate_zip_member(info: zipfile.ZipInfo, staging_root: Path) -> Path:
    """Validate a zip entry against Zip Slip path traversal and symlink attacks."""
    raw_name = info.filename
    target = _validate_archive_entry_path(raw_name, staging_root)

    # Reject symlinks embedded in zip metadata.
    mode = (info.external_attr >> 16) & 0o170000
    if mode == stat.S_IFLNK:
        raise PiPluginError(
            f"Archive entry is a symbolic link and is not allowed: {raw_name}",
            code="ZIP_SLIP_REJECTED",
            status_code=400,
        )
    return target


def _validate_tar_member(member: tarfile.TarInfo, staging_root: Path) -> Path:
    """Validate a tar entry against Tar Slip path traversal and symlink/device attacks."""
    raw_name = member.name
    target = _validate_archive_entry_path(raw_name, staging_root)
    if member.issym() or member.islnk():
        raise PiPluginError(
            f"Archive entry is a link and is not allowed: {raw_name}",
            code="ZIP_SLIP_REJECTED",
            status_code=400,
        )
    if not (member.isdir() or member.isfile()):
        raise PiPluginError(
            f"Archive entry uses an unsupported file type: {raw_name}",
            code="ZIP_SLIP_REJECTED",
            status_code=400,
        )
    return target


def _extract_zip_archive(archive_bytes: bytes, staging_root: Path) -> None:
    try:
        zf = zipfile.ZipFile(io.BytesIO(archive_bytes))
    except zipfile.BadZipFile as exc:
        raise PiPluginError(
            "Invalid zip archive file",
            code="INVALID_ARCHIVE",
            status_code=400,
        ) from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > _MAX_ARCHIVE_ENTRIES:
            raise PiPluginError(
                "Archive contains too many entries",
                code="INVALID_ARCHIVE",
                status_code=400,
            )

        total_uncompressed = 0
        for info in infos:
            target = _validate_zip_member(info, staging_root)
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            total_uncompressed += max(info.file_size, 0)
            if total_uncompressed > _MAX_UNCOMPRESSED_BYTES:
                raise PiPluginError(
                    "Archive uncompressed size exceeds safety limit",
                    code="INVALID_ARCHIVE",
                    status_code=400,
                )
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src_stream, target.open("wb") as dst_stream:
                shutil.copyfileobj(src_stream, dst_stream)


def _extract_tar_archive(archive_bytes: bytes, staging_root: Path) -> None:
    try:
        tf = tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:*")
    except (tarfile.TarError, OSError) as exc:
        raise PiPluginError(
            "Invalid tar.gz archive file",
            code="INVALID_ARCHIVE",
            status_code=400,
        ) from exc

    with tf:
        members = tf.getmembers()
        if len(members) > _MAX_ARCHIVE_ENTRIES:
            raise PiPluginError(
                "Archive contains too many entries",
                code="INVALID_ARCHIVE",
                status_code=400,
            )

        total_uncompressed = 0
        for member in members:
            target = _validate_tar_member(member, staging_root)
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            total_uncompressed += max(member.size, 0)
            if total_uncompressed > _MAX_UNCOMPRESSED_BYTES:
                raise PiPluginError(
                    "Archive uncompressed size exceeds safety limit",
                    code="INVALID_ARCHIVE",
                    status_code=400,
                )
            target.parent.mkdir(parents=True, exist_ok=True)
            extracted = tf.extractfile(member)
            if extracted is None:
                continue
            with extracted, target.open("wb") as dst_stream:
                shutil.copyfileobj(extracted, dst_stream)


def _extract_archive(archive_bytes: bytes, filename: str, staging_root: Path) -> None:
    """Extract either a .zip or .tar.gz/.tgz archive safely into staging_root."""
    lower_name = (filename or "").lower()
    is_zip_magic = archive_bytes[:4] in (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")
    is_gzip_magic = archive_bytes[:2] == b"\x1f\x8b"
    if is_zip_magic or (not is_gzip_magic and zipfile.is_zipfile(io.BytesIO(archive_bytes))):
        _extract_zip_archive(archive_bytes, staging_root)
        return
    if is_gzip_magic or lower_name.endswith((".tar.gz", ".tgz", ".tar")):
        _extract_tar_archive(archive_bytes, staging_root)
        return
    raise PiPluginError(
        "Unsupported or corrupted archive file (expected .zip or .tar.gz)",
        code="INVALID_ARCHIVE",
        status_code=400,
    )


def _probe_binary_version(binary_path: Path) -> Tuple[bool, Optional[str], str]:
    """Run ``pi --version --offline`` with ``PI_OFFLINE=1`` and return (ok, version, output)."""
    if not binary_path.is_file():
        return False, None, "Pi binary is not installed"
    env = {**os.environ, "PI_OFFLINE": "1"}
    try:
        proc = subprocess.run(
            [str(binary_path), "--version", "--offline"],
            capture_output=True,
            text=True,
            timeout=_VERIFY_BINARY_TIMEOUT_SECONDS,
            env=env,
            check=False,
        )
    except FileNotFoundError:
        return False, None, "Pi binary file not found"
    except PermissionError:
        return False, None, "Pi binary is not executable (permission denied)"
    except subprocess.TimeoutExpired:
        return False, None, "Pi binary version check timed out"
    except OSError as exc:
        return False, None, f"Failed to execute Pi binary: {exc}"

    combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
    if proc.returncode != 0:
        detail = combined[:300] or f"exit code {proc.returncode}"
        return False, None, f"Pi binary exited with code {proc.returncode}: {detail}"

    first_line = combined.splitlines()[0].strip() if combined else ""
    match = re.search(r"(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)", first_line)
    version = match.group(1) if match else (first_line or PI_EXPECTED_VERSION)
    return True, version, combined


def _find_extracted_binary(staging_root: Path, binary_name: str) -> Optional[Path]:
    """Find the Pi binary either at root or inside nested archive directories."""
    expected_lower = binary_name.lower()
    matches: List[Path] = []
    for path in staging_root.rglob("*"):
        if not path.is_file():
            continue
        if sys.platform.startswith("win"):
            if path.name.lower() == expected_lower:
                matches.append(path)
        else:
            if path.name == binary_name:
                matches.append(path)
    if not matches:
        return None
    # Prefer shallowest path (root binary over nested helpers).
    matches.sort(key=lambda p: (len(p.relative_to(staging_root).parts), str(p)))
    return matches[0]


def import_offline_archive(
    archive_bytes: bytes,
    filename: str = "pi-plugin.zip",
    expected_sha256: Optional[str] = None,
    source: str = "offline_import",
) -> Dict[str, Any]:
    """Validate and install a Pi offline ``.zip`` or ``.tar.gz`` archive into ``<UserData>/plugins/pi/``.

    Enforces Zip/Tar Slip protection, optional SHA-256 verification, executable
    permissions on POSIX, asset seeding, and atomic ``manifest.json`` update.
    """
    if not archive_bytes:
        raise PiPluginError(
            "Uploaded archive is empty",
            code="VALIDATION_ERROR",
            status_code=400,
        )
    if len(archive_bytes) > _MAX_ARCHIVE_BYTES:
        raise PiPluginError(
            "Uploaded archive exceeds maximum allowed size (512 MiB)",
            code="FILE_TOO_LARGE",
            status_code=400,
        )

    normalized_expected = _normalize_sha256(expected_sha256)
    archive_sha256 = _sha256_bytes(archive_bytes)
    if normalized_expected and archive_sha256 != normalized_expected:
        raise PiPluginError(
            f"SHA-256 mismatch: expected {normalized_expected}, got {archive_sha256}",
            code="SHA256_MISMATCH",
            status_code=400,
            details={"expected": normalized_expected, "actual": archive_sha256},
        )

    binary_name = get_pi_binary_name()
    with tempfile.TemporaryDirectory(prefix="pi_import_") as tmp_dir:
        staging_root = Path(tmp_dir)
        _extract_archive(archive_bytes, filename, staging_root)

        extracted_binary = _find_extracted_binary(staging_root, binary_name)
        if extracted_binary is None:
            raise PiPluginError(
                f"Archive does not contain expected Pi binary ({binary_name})",
                code="INVALID_ARCHIVE",
                status_code=400,
            )

        bin_dir = get_pi_bin_dir()
        bin_dir.mkdir(parents=True, exist_ok=True)
        dest_binary = get_pi_binary_path()
        tmp_binary = bin_dir / f".{binary_name}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            shutil.copy2(extracted_binary, tmp_binary)
            if not sys.platform.startswith("win"):
                os.chmod(tmp_binary, 0o755)
            os.replace(tmp_binary, dest_binary)
        except BaseException:
            try:
                tmp_binary.unlink(missing_ok=True)
            except OSError:
                pass
            raise

    binary_sha256 = _sha256_file(dest_binary)
    probe_ok, probed_version, _ = _probe_binary_version(dest_binary)
    now_iso = get_current_time_iso()

    manifest = {
        "version": probed_version or PI_EXPECTED_VERSION,
        "expected_version": get_platform_asset().version,
        "source": source,
        "filename": filename,
        "archive_sha256": archive_sha256,
        "binary_sha256": binary_sha256,
        "installed_at": now_iso,
        "last_verified_at": now_iso if probe_ok else None,
        "error": None,
    }
    _write_manifest(manifest)
    ensure_pi_assets_seeded()

    _set_install_progress(
        status="ready",
        progress_pct=100,
        bytes_done=len(archive_bytes),
        bytes_total=len(archive_bytes),
        message="Pi plugin installed successfully",
    )
    logger.info("Installed Pi plugin from %s (sha256=%s)", source, archive_sha256[:12])
    return get_status()


# ==================== Background HTTP(S) Download ====================


def _build_ssl_context() -> ssl.SSLContext:
    """Build an SSLContext using certifi CA bundle when available.

    Prevents ``CERTIFICATE_VERIFY_FAILED: unable to get local issuer certificate``
    on macOS Python installers and PyInstaller frozen desktop bundles where
    OpenSSL's default CA store path may be missing.
    """
    try:
        import certifi

        cafile = certifi.where()
        if cafile and Path(cafile).is_file():
            return ssl.create_default_context(cafile=cafile)
    except Exception:
        pass
    return ssl.create_default_context()


def _build_download_candidates(validated_url: str, is_custom_url: bool) -> List[str]:
    """Build ordered candidate download URLs with China mainland mirror fallback.

    For the default GitHub Release asset URL, China-accessible mirror proxies are
    tried first and then direct GitHub, with strict SHA-256 verification ensuring
    archive integrity regardless of mirror.
    """
    is_github_url = validated_url.startswith("https://github.com/")
    if not is_github_url:
        return [validated_url]

    mirror_urls = [f"{prefix}{validated_url}" for prefix in CHINA_GITHUB_MIRROR_PREFIXES]
    if is_custom_url:
        return [validated_url, *mirror_urls]
    return [*mirror_urls, validated_url]


def _download_single_candidate(
    client: httpx.Client,
    task_id: str,
    candidate_url: str,
    label: str,
) -> bytes:
    with client.stream(
        "GET",
        candidate_url,
        headers={"User-Agent": "DuckQuery-CPA-Workbench/1.0"},
    ) as resp:
        if resp.status_code >= 400:
            raise PiPluginError(
                f"HTTP {resp.status_code} from {label}",
                code="DOWNLOAD_FAILED",
                status_code=502,
            )

        content_length_raw = resp.headers.get("Content-Length")
        bytes_total = (
            int(content_length_raw)
            if (content_length_raw and content_length_raw.isdigit())
            else 0
        )
        if bytes_total > _MAX_ARCHIVE_BYTES:
            raise PiPluginError(
                "Remote archive exceeds maximum allowed size (512 MiB)",
                code="FILE_TOO_LARGE",
                status_code=400,
            )

        buffer = io.BytesIO()
        bytes_done = 0
        _set_install_progress(
            status="downloading",
            progress_pct=0,
            bytes_done=0,
            bytes_total=bytes_total,
            message=f"Downloading Pi plugin archive ({label})...",
            task_id=task_id,
        )

        for chunk in resp.iter_bytes(chunk_size=_DOWNLOAD_CHUNK_SIZE):
            if not chunk:
                continue
            bytes_done += len(chunk)
            if bytes_done > _MAX_ARCHIVE_BYTES:
                raise PiPluginError(
                    "Remote archive exceeds maximum allowed size (512 MiB)",
                    code="FILE_TOO_LARGE",
                    status_code=400,
                )
            buffer.write(chunk)
            pct = int(min(90, (bytes_done * 90) // bytes_total)) if bytes_total > 0 else 50
            _set_install_progress(
                status="downloading",
                progress_pct=pct,
                bytes_done=bytes_done,
                bytes_total=bytes_total,
                message=f"Downloading Pi plugin archive ({label})...",
                task_id=task_id,
            )
        return buffer.getvalue()


def _download_worker(
    task_id: str,
    candidate_urls: List[str],
    expected_sha256: Optional[str],
) -> None:
    errors: List[str] = []
    timeout = httpx.Timeout(
        connect=_DOWNLOAD_CONNECT_TIMEOUT_SECONDS,
        read=_DOWNLOAD_TIMEOUT_SECONDS,
        write=30.0,
        pool=_DOWNLOAD_CONNECT_TIMEOUT_SECONDS,
    )
    ssl_ctx = _build_ssl_context()

    with httpx.Client(
        follow_redirects=True,
        verify=ssl_ctx,
        timeout=timeout,
    ) as client:
        for idx, candidate_url in enumerate(candidate_urls):
            parsed = urllib.parse.urlparse(candidate_url)
            host_label = parsed.netloc or f"source #{idx + 1}"
            try:
                payload = _download_single_candidate(client, task_id, candidate_url, host_label)
                _set_install_progress(
                    status="verifying",
                    progress_pct=95,
                    bytes_done=len(payload),
                    bytes_total=len(payload),
                    message="Verifying archive integrity and extracting Pi binary...",
                    task_id=task_id,
                )
                archive_name = Path(parsed.path).name or "pi-plugin.zip"
                import_offline_archive(
                    payload,
                    filename=archive_name,
                    expected_sha256=expected_sha256,
                    source=candidate_url,
                )
                return
            except Exception as exc:
                logger.warning("Pi plugin download attempt failed (%s): %s", candidate_url, exc)
                errors.append(f"{host_label}: {exc}")

    summary = "; ".join(errors[-2:]) if errors else "No download mirror reachable"
    _set_install_progress(
        status="error",
        progress_pct=0,
        message=f"Install failed ({summary})",
        task_id=task_id,
    )


def start_install(
    source_url: Optional[str] = None,
    expected_sha256: Optional[str] = None,
) -> Dict[str, Any]:
    """Start an asynchronous background download & installation of the Pi plugin."""
    asset = get_platform_asset()
    resolved_url = source_url.strip() if isinstance(source_url, str) and source_url.strip() else None
    is_custom_url = bool(resolved_url)
    if not resolved_url:
        try:
            saved_url = ai_config.load_ai_settings().get("pi_plugin_source_url")
            if isinstance(saved_url, str) and saved_url.strip():
                resolved_url = saved_url.strip()
                is_custom_url = True
        except Exception:
            pass
    if not resolved_url:
        resolved_url = asset.default_url

    validated_url = _validate_download_url(resolved_url)
    candidate_urls = _build_download_candidates(validated_url, is_custom_url=is_custom_url)
    normalized_sha = _normalize_sha256(expected_sha256)
    if normalized_sha is None and not is_custom_url and asset.sha256:
        normalized_sha = asset.sha256.lower()

    with _progress_lock:
        if _install_progress["status"] in ("downloading", "verifying"):
            return {
                "task_id": _install_progress["task_id"] or uuid.uuid4().hex[:12],
                "status": _install_progress["status"],
            }
        task_id = f"pi-install-{uuid.uuid4().hex[:12]}"
        _install_progress.update(
            {
                "status": "downloading",
                "progress_pct": 0,
                "bytes_done": 0,
                "bytes_total": 0,
                "message": "Starting Pi plugin download...",
                "task_id": task_id,
            }
        )

    thread = threading.Thread(
        target=_download_worker,
        args=(task_id, candidate_urls, normalized_sha),
        daemon=True,
        name=f"pi-plugin-install-{task_id}",
    )
    thread.start()
    return {"task_id": task_id, "status": "downloading"}


# ==================== Verification (Binary + LLM Tool-Call Probe) ====================


def _probe_model_tool_call() -> Tuple[bool, int, str]:
    """Send a minimal tool_call probe to the active LLM provider."""
    cfg = ai_config.load_ai_settings()
    resolved = ai_config.resolve_feature(cfg, "data_qa")
    provider = resolved.get("provider")
    model = resolved.get("model")
    if not provider or not model:
        return False, 0, "No active AI provider or model configured"

    provider_type = str(provider.get("type") or "openai_compatible")
    base_url = provider.get("base_url")
    encrypted_key = provider.get("api_key") or ""
    api_key = ""
    if encrypted_key:
        try:
            api_key = crypto.decrypt_secret(encrypted_key)
        except Exception:
            return False, 0, "Configured provider API key could not be decrypted"

    if provider_type in ("anthropic", "anthropic_compatible"):
        base = (base_url or "https://api.anthropic.com").rstrip("/")
        if base.endswith("/v1"):
            base = base[: -len("/v1")]
        url = f"{base}/v1/messages"
        headers = {
            "x-api-key": api_key,
            "anthropic-version": _ANTHROPIC_VERSION,
            "Content-Type": "application/json",
        }
        body: Dict[str, Any] = {
            "model": model,
            "max_tokens": 128,
            "messages": [{"role": "user", "content": "Call the ping_probe tool with echo='ok'."}],
            "tools": [
                {
                    "name": "ping_probe",
                    "description": "Minimal connectivity probe tool.",
                    "input_schema": {
                        "type": "object",
                        "properties": {"echo": {"type": "string"}},
                        "required": ["echo"],
                    },
                }
            ],
            "tool_choice": {"type": "auto"},
        }
        is_anthropic = True
    else:
        if provider_type == "ollama":
            base = (base_url or "http://localhost:11434").rstrip("/")
            if not base.endswith("/v1"):
                base = f"{base}/v1"
        else:
            base = (base_url or "https://api.openai.com/v1").rstrip("/")
        url = f"{base}/chat/completions"
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        body = {
            "model": model,
            "max_tokens": 128,
            "messages": [{"role": "user", "content": "Call the ping_probe tool with echo='ok'."}],
            "tools": [
                {
                    "type": "function",
                    "function": {
                        "name": "ping_probe",
                        "description": "Minimal connectivity probe tool.",
                        "parameters": {
                            "type": "object",
                            "properties": {"echo": {"type": "string"}},
                            "required": ["echo"],
                        },
                    },
                }
            ],
            "tool_choice": "auto",
        }
        is_anthropic = False

    started = time.perf_counter()
    try:
        resp = httpx.post(url, json=body, headers=headers, timeout=_VERIFY_LLM_TIMEOUT_SECONDS)
    except httpx.HTTPError as exc:
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        return False, elapsed_ms, f"LLM probe request failed: {exc}"

    elapsed_ms = int((time.perf_counter() - started) * 1000)
    if resp.status_code >= 400:
        return (
            False,
            elapsed_ms,
            f"LLM provider rejected tool_call probe (HTTP {resp.status_code}): {resp.text[:200]}",
        )

    try:
        payload = resp.json()
    except ValueError:
        return False, elapsed_ms, "LLM provider returned non-JSON response during probe"

    if is_anthropic:
        blocks = payload.get("content") or []
        has_tool_use = any(
            isinstance(block, dict) and block.get("type") == "tool_use"
            for block in blocks
        )
        if has_tool_use:
            return True, elapsed_ms, f"Model '{model}' supports native tool calling"
        return (
            False,
            elapsed_ms,
            f"Model '{model}' responded without emitting a tool_use block; consider builtin engine",
        )

    choices = payload.get("choices") or []
    message = choices[0].get("message", {}) if choices and isinstance(choices[0], dict) else {}
    tool_calls = message.get("tool_calls") or []
    if tool_calls:
        return True, elapsed_ms, f"Model '{model}' supports native tool calling"
    return (
        False,
        elapsed_ms,
        f"Model '{model}' responded without emitting tool_calls; consider builtin engine",
    )


def verify_plugin() -> Dict[str, Any]:
    """Verify Pi binary offline execution and active LLM tool-calling support."""
    binary_ok, version, binary_diag = _probe_binary_version(get_pi_binary_path())
    model_ok, latency_ms, model_diag = _probe_model_tool_call()

    diagnostics: List[str] = []
    if binary_ok:
        diagnostics.append(f"Pi binary ready (version {version})")
    else:
        diagnostics.append(binary_diag)
    diagnostics.append(model_diag)

    if is_pi_installed():
        manifest = _read_manifest()
        manifest["last_verified_at"] = get_current_time_iso()
        if version:
            manifest["version"] = version
        manifest["error"] = None if binary_ok else binary_diag
        _write_manifest(manifest)

    return {
        "binary_ok": binary_ok,
        "version": version,
        "model_tool_call_ok": model_ok,
        "latency_ms": latency_ms,
        "diagnostic": "; ".join(diagnostics),
    }


# ==================== Uninstall ====================


def uninstall_plugin(keep_sessions: bool = True) -> Dict[str, Any]:
    """Stop any running PiBridge process and remove installed Pi binary and manifest."""
    _stop_bridge_if_running()

    bin_dir = get_pi_bin_dir()
    if bin_dir.exists():
        shutil.rmtree(bin_dir, ignore_errors=True)

    manifest_path = get_pi_manifest_path()
    if manifest_path.exists():
        try:
            manifest_path.unlink()
        except OSError as exc:
            logger.warning("Failed to remove Pi manifest.json: %s", exc)

    if not keep_sessions:
        sessions_dir = get_pi_sessions_dir()
        if sessions_dir.exists():
            shutil.rmtree(sessions_dir, ignore_errors=True)

    _reset_install_progress()
    logger.info("Uninstalled Pi plugin (keep_sessions=%s)", keep_sessions)
    return {"uninstalled": True, "keep_sessions": keep_sessions}


# ==================== Skills Discovery ====================


def _parse_skill_markdown(md_path: Path) -> Tuple[str, str]:
    """Extract (name, description) from YAML frontmatter or Markdown headings."""
    try:
        text = md_path.read_text(encoding="utf-8")
    except OSError:
        return md_path.stem, ""

    name = ""
    description = ""
    body = text

    if text.startswith("---"):
        lines = text.splitlines()
        end_idx = None
        for idx in range(1, len(lines)):
            if lines[idx].strip() == "---":
                end_idx = idx
                break
        if end_idx is not None:
            for fm_line in lines[1:end_idx]:
                if ":" not in fm_line:
                    continue
                key, _, val = fm_line.partition(":")
                key_clean = key.strip().lower()
                val_clean = val.strip().strip('"').strip("'")
                if key_clean == "name" and val_clean:
                    name = val_clean
                elif key_clean == "description" and val_clean:
                    description = val_clean
            body = "\n".join(lines[end_idx + 1 :])

    if not name:
        for line in body.splitlines():
            stripped = line.strip()
            if stripped.startswith("# "):
                name = stripped[2:].strip()
                break
    if not name:
        name = md_path.stem

    if not description:
        for line in body.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or stripped.startswith("```"):
                continue
            description = stripped[:200]
            break

    return name, description


def list_skills() -> List[Dict[str, Any]]:
    """List available built-in and custom CPA audit Markdown skills."""
    ensure_pi_assets_seeded()

    bundled_skills_dir = get_bundled_assets_dir() / "skills"
    builtin_filenames = (
        {p.name for p in bundled_skills_dir.glob("*.md") if p.is_file()}
        if bundled_skills_dir.is_dir()
        else set()
    )

    skills_dir = get_pi_skills_dir()
    items: List[Dict[str, Any]] = []
    if not skills_dir.is_dir():
        return items

    for md_path in sorted(skills_dir.glob("*.md")):
        if not md_path.is_file():
            continue
        name, description = _parse_skill_markdown(md_path)
        source = "builtin" if md_path.name in builtin_filenames else "custom"
        items.append(
            {
                "id": md_path.stem,
                "name": name,
                "description": description,
                "source": source,
                "path": str(md_path),
            }
        )
    return items
