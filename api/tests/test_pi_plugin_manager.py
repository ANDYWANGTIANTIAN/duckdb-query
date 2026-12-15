"""Unit and router tests for Pi plugin manager and CPA audit skills."""

from __future__ import annotations

import hashlib
import io
import os
import stat
import sys
import tarfile
import time
import zipfile
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.services import pi_plugin_manager
from core.services.pi_plugin_manager import PiPluginError
from routers.ai_plugin import router as ai_plugin_router


def _make_fake_binary_bytes() -> bytes:
    if sys.platform.startswith("win"):
        return b"MZ-fake-pi-binary"
    return b"#!/bin/sh\necho 'pi 1.10.0'\n"


def _build_zip(entries: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return buf.getvalue()


def _build_tar_gz(entries: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name, data in entries.items():
            info = tarfile.TarInfo(name=name)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


@pytest.fixture(autouse=True)
def isolated_user_data(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Redirect APP_ROOT to a temp directory and reset install progress per test."""
    monkeypatch.setenv("APP_ROOT", str(tmp_path))
    monkeypatch.setenv("CONFIG_DIR", str(tmp_path / "config"))
    pi_plugin_manager._reset_install_progress()
    yield tmp_path
    pi_plugin_manager._reset_install_progress()


def _create_test_client() -> TestClient:
    app = FastAPI()
    app.include_router(ai_plugin_router)
    return TestClient(app)


# ==================== Zip Slip & Archive Validation ====================


def test_import_rejects_zip_slip_parent_traversal():
    archive = _build_zip({"../escape.txt": b"evil", pi_plugin_manager.get_pi_binary_name(): b"x"})
    with pytest.raises(PiPluginError) as exc_info:
        pi_plugin_manager.import_offline_archive(archive)
    assert exc_info.value.code == "ZIP_SLIP_REJECTED"


def test_import_rejects_zip_slip_absolute_and_drive_paths():
    for bad_path in ("/etc/passwd", "\\Windows\\evil.dll", "C:\\evil\\pi.exe"):
        archive = _build_zip({bad_path: b"evil"})
        with pytest.raises(PiPluginError) as exc_info:
            pi_plugin_manager.import_offline_archive(archive)
        assert exc_info.value.code == "ZIP_SLIP_REJECTED"


def test_import_rejects_symlink_in_zip():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        info = zipfile.ZipInfo("pi")
        info.create_system = 3
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        zf.writestr(info, "/bin/sh")
    with pytest.raises(PiPluginError) as exc_info:
        pi_plugin_manager.import_offline_archive(buf.getvalue())
    assert exc_info.value.code == "ZIP_SLIP_REJECTED"


def test_import_rejects_missing_binary():
    archive = _build_zip({"README.txt": b"hello"})
    with pytest.raises(PiPluginError) as exc_info:
        pi_plugin_manager.import_offline_archive(archive)
    assert exc_info.value.code == "INVALID_ARCHIVE"


# ==================== SHA-256 & Nested Archive ====================


def test_import_sha256_match_and_mismatch():
    binary_name = pi_plugin_manager.get_pi_binary_name()
    archive = _build_zip({binary_name: _make_fake_binary_bytes()})
    good_sha = hashlib.sha256(archive).hexdigest()

    # Mismatch rejected
    with pytest.raises(PiPluginError) as exc_info:
        pi_plugin_manager.import_offline_archive(archive, expected_sha256="0" * 64)
    assert exc_info.value.code == "SHA256_MISMATCH"

    # Invalid format rejected
    with pytest.raises(PiPluginError) as exc_info:
        pi_plugin_manager.import_offline_archive(archive, expected_sha256="not-a-hash")
    assert exc_info.value.code == "VALIDATION_ERROR"

    # Matching hash succeeds
    status = pi_plugin_manager.import_offline_archive(archive, expected_sha256=good_sha.upper())
    assert status["installed"] is True
    assert status["sha256_ok"] is True
    assert pi_plugin_manager.is_pi_installed() is True
    if not sys.platform.startswith("win"):
        mode = pi_plugin_manager.get_pi_binary_path().stat().st_mode
        assert bool(mode & stat.S_IXUSR)

    # Tampering binary on disk invalidates sha256_ok
    pi_plugin_manager.get_pi_binary_path().write_bytes(b"tampered")
    tampered_status = pi_plugin_manager.get_status()
    assert tampered_status["sha256_ok"] is False


def test_import_nested_directory_archive():
    binary_name = pi_plugin_manager.get_pi_binary_name()
    archive = _build_zip({f"pi-release-0.55.0/bin/{binary_name}": _make_fake_binary_bytes()})
    status = pi_plugin_manager.import_offline_archive(archive)
    assert status["installed"] is True
    assert status["sha256_ok"] is True
    assert Path(status["binary_path"]).is_file()


# ==================== Asset Seeding & Skills ====================


def test_seed_preserves_custom_skills_and_lists_builtin():
    custom_dir = pi_plugin_manager.get_pi_skills_dir()
    custom_dir.mkdir(parents=True, exist_ok=True)
    custom_file = custom_dir / "firm-custom-check.md"
    custom_content = "---\nname: Firm Custom Check\ndescription: Custom CPA checklist\n---\n\n# Body\n"
    custom_file.write_text(custom_content, encoding="utf-8")

    result = pi_plugin_manager.ensure_pi_assets_seeded()
    assert len(result["seeded_skills"]) == 5
    assert custom_file.read_text(encoding="utf-8") == custom_content

    # Re-seeding is idempotent and preserves custom skill
    second = pi_plugin_manager.ensure_pi_assets_seeded()
    assert second["seeded_skills"] == []
    assert custom_file.read_text(encoding="utf-8") == custom_content

    skills = pi_plugin_manager.list_skills()
    by_id = {s["id"]: s for s in skills}
    expected_builtins = {
        "financial-sql-rules",
        "trial-balance-reconcile",
        "journal-entry-testing",
        "ar-ap-aging",
        "revenue-cutoff",
    }
    assert expected_builtins.issubset(by_id.keys())
    for sid in expected_builtins:
        assert by_id[sid]["source"] == "builtin"
        assert by_id[sid]["name"]
        assert by_id[sid]["description"]

    assert by_id["firm-custom-check"]["source"] == "custom"
    assert by_id["firm-custom-check"]["name"] == "Firm Custom Check"
    assert by_id["firm-custom-check"]["description"] == "Custom CPA checklist"


# ==================== URL Validation, Background Install, Verify, Uninstall ====================


def test_start_install_validates_url_scheme():
    for bad_url in ("file:///etc/passwd", "ftp://internal/pi.zip", "javascript:alert(1)"):
        with pytest.raises(PiPluginError) as exc_info:
            pi_plugin_manager.start_install(source_url=bad_url)
        assert exc_info.value.code == "VALIDATION_ERROR"


def test_import_tar_gz_and_rejects_tar_slip():
    binary_name = pi_plugin_manager.get_pi_binary_name()
    evil_tar = _build_tar_gz({"../escape.txt": b"evil", binary_name: b"x"})
    with pytest.raises(PiPluginError) as exc_info:
        pi_plugin_manager.import_offline_archive(evil_tar, filename="evil.tar.gz")
    assert exc_info.value.code == "ZIP_SLIP_REJECTED"

    good_tar = _build_tar_gz({f"pi-v1.10.0/{binary_name}": _make_fake_binary_bytes()})
    good_sha = hashlib.sha256(good_tar).hexdigest()
    status = pi_plugin_manager.import_offline_archive(
        good_tar,
        filename="pi-darwin-arm64.tar.gz",
        expected_sha256=good_sha,
    )
    assert status["installed"] is True
    assert status["sha256_ok"] is True


def test_build_download_candidates_uses_china_mirrors_first():
    github_url = "https://github.com/earendil-works/pi/releases/download/v1.10.0/pi-windows-x64.zip"
    default_candidates = pi_plugin_manager._build_download_candidates(github_url, is_custom_url=False)
    assert default_candidates[-1] == github_url
    assert len(default_candidates) == len(pi_plugin_manager.CHINA_GITHUB_MIRROR_PREFIXES) + 1
    assert default_candidates[0].startswith(pi_plugin_manager.CHINA_GITHUB_MIRROR_PREFIXES[0])

    custom_intranet = "https://intranet.local/pi/pi-windows-x64.zip"
    assert pi_plugin_manager._build_download_candidates(custom_intranet, is_custom_url=True) == [
        custom_intranet
    ]


def test_start_install_background_download_completes_with_mirror_fallback():
    binary_name = pi_plugin_manager.get_pi_binary_name()
    archive = _build_tar_gz({binary_name: _make_fake_binary_bytes()})
    expected_sha = hashlib.sha256(archive).hexdigest()
    seen_urls: list[str] = []

    class _FakeStreamResp:
        def __init__(self, status_code: int, payload: bytes) -> None:
            self.status_code = status_code
            self._payload = payload
            self.headers = {"Content-Length": str(len(payload))}

        def iter_bytes(self, chunk_size: int = 65536):
            for idx in range(0, len(self._payload), chunk_size):
                yield self._payload[idx : idx + chunk_size]

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    class _FakeClient:
        def __init__(self, **kwargs) -> None:
            self.kwargs = kwargs

        def stream(self, _method: str, url: str, **_kwargs):
            seen_urls.append(url)
            # Simulate first mirror returning 502 and second mirror succeeding
            if len(seen_urls) == 1:
                return _FakeStreamResp(502, b"bad gateway")
            return _FakeStreamResp(200, archive)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    with patch("core.services.pi_plugin_manager.httpx.Client", _FakeClient):
        started = pi_plugin_manager.start_install(
            source_url="https://github.com/earendil-works/pi/releases/download/v1.10.0/pi-linux-x64.tar.gz",
            expected_sha256=expected_sha,
        )
        assert started["status"] == "downloading"
        assert started["task_id"]

        deadline = time.time() + 5.0
        while time.time() < deadline:
            progress = pi_plugin_manager.get_install_progress()
            if progress["status"] in ("ready", "error"):
                break
            time.sleep(0.05)

    final_progress = pi_plugin_manager.get_install_progress()
    assert final_progress["status"] == "ready"
    assert final_progress["progress_pct"] == 100
    assert len(seen_urls) == 2
    assert pi_plugin_manager.is_pi_installed() is True


def test_verify_plugin_checks_binary_and_llm_tool_call():
    binary_name = pi_plugin_manager.get_pi_binary_name()
    archive = _build_zip({binary_name: _make_fake_binary_bytes()})
    pi_plugin_manager.import_offline_archive(archive)

    fake_proc = MagicMock(returncode=0, stdout="pi 0.55.0\n", stderr="")
    fake_http_resp = MagicMock(status_code=200)
    fake_http_resp.json.return_value = {
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "tool_calls": [
                        {
                            "id": "call_1",
                            "type": "function",
                            "function": {"name": "ping_probe", "arguments": '{"echo":"ok"}'},
                        }
                    ],
                }
            }
        ]
    }
    fake_cfg = {
        "enabled": True,
        "default_provider": "p1",
        "providers": [
            {
                "id": "p1",
                "type": "openai_compatible",
                "base_url": "http://127.0.0.1:8000/v1",
                "api_key": "",
                "models": ["qwen-32b"],
                "enabled": True,
            }
        ],
        "features": {},
    }

    with (
        patch("subprocess.run", return_value=fake_proc) as mock_run,
        patch("core.services.ai_config.load_ai_settings", return_value=fake_cfg),
        patch("httpx.post", return_value=fake_http_resp),
    ):
        result = pi_plugin_manager.verify_plugin()

    assert result["binary_ok"] is True
    assert result["version"] == "0.55.0"
    assert result["model_tool_call_ok"] is True
    assert isinstance(result["latency_ms"], int)
    assert "supports native tool calling" in result["diagnostic"]
    # Verify --offline and PI_OFFLINE=1 were passed to subprocess
    call_args, call_kwargs = mock_run.call_args
    assert "--version" in call_args[0]
    assert "--offline" in call_args[0]
    assert call_kwargs["env"]["PI_OFFLINE"] == "1"


def test_uninstall_stops_bridge_and_respects_keep_sessions():
    binary_name = pi_plugin_manager.get_pi_binary_name()
    archive = _build_zip({binary_name: _make_fake_binary_bytes()})
    pi_plugin_manager.import_offline_archive(archive)

    session_file = pi_plugin_manager.get_pi_sessions_dir() / "s1.jsonl"
    session_file.write_text('{"id":"1"}\n', encoding="utf-8")

    with patch.object(pi_plugin_manager, "_stop_bridge_if_running") as mock_stop:
        res = pi_plugin_manager.uninstall_plugin(keep_sessions=True)
    mock_stop.assert_called_once()
    assert res["uninstalled"] is True
    assert res["keep_sessions"] is True
    assert pi_plugin_manager.is_pi_installed() is False
    assert not pi_plugin_manager.get_pi_manifest_path().exists()
    assert session_file.exists()

    # Uninstall with keep_sessions=False removes sessions dir
    pi_plugin_manager.uninstall_plugin(keep_sessions=False)
    assert not pi_plugin_manager.get_pi_sessions_dir().exists()


# ==================== HTTP Router Tests ====================


def test_router_endpoints_end_to_end():
    client = _create_test_client()

    # Initial status: not installed
    resp = client.get("/api/ai/plugins/pi")
    assert resp.status_code == 200
    body = resp.json()
    assert body["success"] is True
    assert body["data"]["installed"] is False

    # Invalid URL rejected on /install
    resp = client.post("/api/ai/plugins/pi/install", json={"source_url": "file:///tmp/pi.zip"})
    assert resp.status_code == 400
    assert resp.json()["success"] is False
    assert resp.json()["error"]["code"] == "VALIDATION_ERROR"

    # Zip Slip rejected on /import
    evil_zip = _build_zip({"../../evil": b"bad"})
    resp = client.post(
        "/api/ai/plugins/pi/import",
        files={"file": ("evil.zip", evil_zip, "application/zip")},
    )
    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "ZIP_SLIP_REJECTED"

    # Valid offline zip import
    binary_name = pi_plugin_manager.get_pi_binary_name()
    good_zip = _build_zip({binary_name: _make_fake_binary_bytes()})
    good_sha = hashlib.sha256(good_zip).hexdigest()
    resp = client.post(
        "/api/ai/plugins/pi/import",
        files={"file": ("pi.zip", good_zip, "application/zip")},
        data={"expected_sha256": good_sha},
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["installed"] is True
    assert resp.json()["data"]["sha256_ok"] is True

    # Progress endpoint
    resp = client.get("/api/ai/plugins/pi/install-progress")
    assert resp.status_code == 200
    assert resp.json()["data"]["status"] == "ready"

    # Skills endpoint
    resp = client.get("/api/ai/skills")
    assert resp.status_code == 200
    skills_data = resp.json()["data"]
    assert skills_data["total"] >= 5
    assert len(skills_data["items"]) >= 5

    # Verify endpoint (mocked)
    with patch.object(
        pi_plugin_manager,
        "verify_plugin",
        return_value={
            "binary_ok": True,
            "version": "0.55.0",
            "model_tool_call_ok": True,
            "latency_ms": 42,
            "diagnostic": "OK",
        },
    ):
        resp = client.post("/api/ai/plugins/pi/verify")
    assert resp.status_code == 200
    assert resp.json()["data"]["binary_ok"] is True
    assert resp.json()["data"]["model_tool_call_ok"] is True

    # Uninstall endpoint
    resp = client.delete("/api/ai/plugins/pi?keep_sessions=true")
    assert resp.status_code == 200
    assert resp.json()["data"]["uninstalled"] is True
    assert pi_plugin_manager.is_pi_installed() is False
