"""Tests for Pi isolated configuration sync (models.json & settings.json)."""

from __future__ import annotations

import json
from pathlib import Path

from core.common import crypto
from core.services import pi_config_sync


def test_sync_maps_all_five_provider_types_and_decrypts_keys(tmp_path: Path) -> None:
    cfg = {
        "enabled": True,
        "default_provider": "p_intranet",
        "features": {
            "data_qa": {"provider": "p_intranet", "model": "qwen2.5-72b"},
        },
        "providers": [
            {
                "id": "p_openai",
                "type": "openai",
                "api_key": crypto.encrypt_secret("sk-openai-secret"),
                "models": ["gpt-4o"],
                "enabled": True,
            },
            {
                "id": "p_intranet",
                "type": "openai_compatible",
                "base_url": "http://10.0.0.8:8000/v1/",
                "api_key": crypto.encrypt_secret("sk-intranet-key"),
                "models": ["qwen2.5-72b", "deepseek-r1"],
                "enabled": True,
            },
            {
                "id": "p_anthropic",
                "type": "anthropic",
                "api_key": crypto.encrypt_secret("sk-ant-secret"),
                "models": ["claude-3-7-sonnet"],
                "enabled": True,
            },
            {
                "id": "p_ant_compat",
                "type": "anthropic_compatible",
                "base_url": "https://api.deepseek.com/anthropic/v1",
                "api_key": crypto.encrypt_secret("sk-ds-ant"),
                "models": ["deepseek-chat"],
                "enabled": True,
            },
            {
                "id": "p_ollama",
                "type": "ollama",
                "base_url": "http://127.0.0.1:11434",
                "api_key": "",
                "models": ["qwen2.5:14b"],
                "enabled": True,
            },
            {
                "id": "p_disabled",
                "type": "openai",
                "api_key": crypto.encrypt_secret("sk-skip"),
                "models": ["gpt-4o-mini"],
                "enabled": False,
            },
        ],
    }

    summary = pi_config_sync.sync_pi_config(cfg=cfg, agent_home_dir=tmp_path)
    assert summary["provider_count"] == 5
    assert summary["default_provider"] == "p_intranet"
    assert summary["default_model"] == "qwen2.5-72b"

    models_data = json.loads((tmp_path / "models.json").read_text(encoding="utf-8"))
    providers = models_data["providers"]
    assert set(providers.keys()) == {
        "p_openai",
        "p_intranet",
        "p_anthropic",
        "p_ant_compat",
        "p_ollama",
    }

    assert providers["p_openai"]["api"] == "openai-completions"
    assert providers["p_openai"]["apiKey"] == "sk-openai-secret"

    assert providers["p_intranet"]["baseUrl"] == "http://10.0.0.8:8000/v1"
    assert providers["p_intranet"]["apiKey"] == "sk-intranet-key"
    assert providers["p_intranet"]["models"][0]["compat"]["supportsDeveloperRole"] is False

    assert providers["p_anthropic"]["api"] == "anthropic-messages"
    assert providers["p_anthropic"]["baseUrl"] == "https://api.anthropic.com"

    assert providers["p_ant_compat"]["api"] == "anthropic-messages"
    assert providers["p_ant_compat"]["baseUrl"] == "https://api.deepseek.com/anthropic"

    assert providers["p_ollama"]["api"] == "openai-completions"
    assert providers["p_ollama"]["baseUrl"] == "http://127.0.0.1:11434/v1"
    assert providers["p_ollama"]["apiKey"] == "ollama"

    settings_data = json.loads((tmp_path / "settings.json").read_text(encoding="utf-8"))
    assert settings_data["offline"] is True
    assert settings_data["telemetry"] is False
    assert settings_data["checkForUpdates"] is False
    assert settings_data["defaultProvider"] == "p_intranet"
    assert settings_data["defaultModel"] == "qwen2.5-72b"


def test_sync_handles_corrupted_api_key_gracefully(tmp_path: Path) -> None:
    cfg = {
        "enabled": True,
        "default_provider": "p1",
        "providers": [
            {
                "id": "p1",
                "type": "openai_compatible",
                "base_url": "http://127.0.0.1:9000/v1",
                "api_key": "not-a-valid-fernet-token",
                "models": ["local-model"],
                "enabled": True,
            }
        ],
    }
    summary = pi_config_sync.sync_pi_config(cfg=cfg, agent_home_dir=tmp_path)
    assert summary["provider_count"] == 1
    models_data = json.loads((tmp_path / "models.json").read_text(encoding="utf-8"))
    assert models_data["providers"]["p1"]["apiKey"] == ""
