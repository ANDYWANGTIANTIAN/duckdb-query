"""Sync DuckQuery AI settings into Pi's isolated agent-home configuration.

Reads ``ai_config.load_ai_settings()``, decrypts API keys server-side only,
and atomically writes ``models.json`` and ``settings.json`` under
``<UserData>/plugins/pi/agent-home/`` with offline/no-telemetry defaults.
"""

from __future__ import annotations

import json
import logging
import os
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional

from core.common import crypto
from core.common.paths import get_user_data_dir
from core.services import ai_config

logger = logging.getLogger(__name__)

_DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1"
_DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com"
_DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434"

_INTRANET_OPENAI_COMPAT: Dict[str, Any] = {
    "supportsDeveloperRole": False,
    "supportsReasoningEffort": False,
    "maxTokensField": "max_tokens",
}


def _default_agent_home_dir() -> Path:
    """Resolve Pi agent-home directory via pi_plugin_manager or fallback path."""
    try:
        from core.services import (  # pylint: disable=import-outside-toplevel
            pi_plugin_manager,
        )

        return pi_plugin_manager.get_pi_agent_home_dir()
    except Exception:  # noqa: BLE001  # pylint: disable=broad-except
        return get_user_data_dir() / "plugins" / "pi" / "agent-home"


def _decrypt_api_key(token: Optional[str]) -> str:
    """Decrypt stored Fernet secret; return empty string on missing/invalid token."""
    if not token:
        return ""
    try:
        return crypto.decrypt_secret(token)
    except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
        logger.warning("Failed to decrypt provider api_key during Pi config sync: %s", exc)
        return ""


def _normalize_base_url(provider_type: str, raw_base_url: Optional[str]) -> str:
    """Normalize provider base URL to match Pi provider API expectations."""
    raw = (raw_base_url or "").strip().rstrip("/")
    if provider_type in ("anthropic", "anthropic_compatible"):
        base = raw or _DEFAULT_ANTHROPIC_BASE_URL
        if base.endswith("/v1"):
            base = base[: -len("/v1")]
        return base
    if provider_type == "ollama":
        base = raw or _DEFAULT_OLLAMA_BASE_URL
        if not base.endswith("/v1"):
            base = f"{base}/v1"
        return base
    return raw or _DEFAULT_OPENAI_BASE_URL


def _build_model_entry(model_id: str, compat: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Construct one Pi model descriptor entry."""
    entry: Dict[str, Any] = {
        "id": model_id,
        "name": model_id,
        "reasoning": False,
        "input": ["text"],
        "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
        "contextWindow": 128000,
        "maxTokens": 8192,
    }
    if compat:
        entry["compat"] = dict(compat)
    return entry


def build_pi_models_config(cfg: Dict[str, Any]) -> Dict[str, Any]:
    """Convert DuckQuery AI settings into Pi ``models.json`` payload.

    Supports all 5 provider types:
    ``openai``, ``openai_compatible``, ``anthropic``, ``anthropic_compatible``, ``ollama``.
    """
    providers_out: Dict[str, Any] = {}
    for provider in cfg.get("providers") or []:
        if not isinstance(provider, dict):
            continue
        if not provider.get("enabled", True):
            continue
        provider_id = str(provider.get("id") or "").strip()
        if not provider_id:
            continue
        provider_type = str(provider.get("type") or "openai_compatible").strip().lower()
        models_raw: List[str] = [
            str(m).strip() for m in (provider.get("models") or []) if str(m).strip()
        ]
        if not models_raw:
            continue

        api_key = _decrypt_api_key(provider.get("api_key"))
        base_url = _normalize_base_url(provider_type, provider.get("base_url"))

        if provider_type in ("anthropic", "anthropic_compatible"):
            pi_api = "anthropic-messages"
            compat = None
        elif provider_type == "ollama":
            pi_api = "openai-completions"
            api_key = api_key or "ollama"
            compat = _INTRANET_OPENAI_COMPAT
        elif provider_type == "openai":
            pi_api = "openai-completions"
            compat = None
        else:
            # openai_compatible and any custom OpenAI-style intranet gateway
            pi_api = "openai-completions"
            compat = _INTRANET_OPENAI_COMPAT

        provider_entry: Dict[str, Any] = {
            "baseUrl": base_url,
            "api": pi_api,
            "apiKey": api_key,
            "models": [_build_model_entry(mid, compat=compat) for mid in models_raw],
        }
        providers_out[provider_id] = provider_entry

    return {"providers": providers_out}


def build_pi_settings_config(cfg: Dict[str, Any]) -> Dict[str, Any]:
    """Build Pi ``settings.json`` with strict offline/no-telemetry defaults."""
    resolved = ai_config.resolve_feature(cfg, "data_qa")
    provider = resolved.get("provider") or {}
    default_provider = str(provider.get("id") or cfg.get("default_provider") or "").strip() or None
    default_model = str(resolved.get("model") or "").strip() or None
    return {
        "defaultProvider": default_provider,
        "defaultModel": default_model,
        "offline": True,
        "telemetry": False,
        "checkForUpdates": False,
        "autoCompact": True,
    }


def _atomic_write_json_restricted(target: Path, payload: Dict[str, Any]) -> None:
    """Atomically write JSON file with owner-only permissions on POSIX."""
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(
        dir=str(target.parent),
        prefix=f".{target.name}.",
        suffix=".tmp",
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        if os.name != "nt":
            try:
                os.chmod(tmp_path, 0o600)
            except OSError:
                pass
        os.replace(tmp_path, target)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def sync_pi_config(
    cfg: Optional[Dict[str, Any]] = None,
    agent_home_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """Sync DuckQuery AI settings into Pi's isolated ``models.json`` and ``settings.json``."""
    active_cfg = cfg if cfg is not None else ai_config.load_ai_settings()
    home_dir = agent_home_dir if agent_home_dir is not None else _default_agent_home_dir()

    models_payload = build_pi_models_config(active_cfg)
    settings_payload = build_pi_settings_config(active_cfg)

    models_path = home_dir / "models.json"
    settings_path = home_dir / "settings.json"

    _atomic_write_json_restricted(models_path, models_payload)
    _atomic_write_json_restricted(settings_path, settings_payload)

    return {
        "agent_home_dir": str(home_dir),
        "models_path": str(models_path),
        "settings_path": str(settings_path),
        "provider_count": len(models_payload["providers"]),
        "default_provider": settings_payload["defaultProvider"],
        "default_model": settings_payload["defaultModel"],
    }


def sync_pi_config_best_effort(cfg: Optional[Dict[str, Any]] = None) -> None:
    """Sync Pi config without raising, suitable for AI settings save hooks."""
    try:
        sync_pi_config(cfg=cfg)
    except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
        logger.warning("Best-effort Pi config sync failed: %s", exc)
