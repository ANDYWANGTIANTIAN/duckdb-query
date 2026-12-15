"""Pi plugin lifecycle and CPA audit skills HTTP router.

Endpoints:
- GET    /api/ai/plugins/pi
- POST   /api/ai/plugins/pi/install
- POST   /api/ai/plugins/pi/import
- GET    /api/ai/plugins/pi/install-progress
- POST   /api/ai/plugins/pi/verify
- DELETE /api/ai/plugins/pi
- GET    /api/ai/skills
"""

from __future__ import annotations

import asyncio
import logging
from typing import Optional

from fastapi import APIRouter, Body, File, Form, Query, UploadFile
from pydantic import BaseModel

from core.services import pi_plugin_manager
from core.services.pi_plugin_manager import PiPluginError
from utils.response_helpers import (
    MessageCode,
    create_list_response,
    create_success_response,
    error_json_response,
)

logger = logging.getLogger(__name__)
router = APIRouter(tags=["AI Plugins"])


class PiInstallRequest(BaseModel):
    """Payload for starting a background Pi plugin download."""

    source_url: Optional[str] = None
    expected_sha256: Optional[str] = None


@router.get("/api/ai/plugins/pi")
async def get_pi_plugin_status():
    """Return current Pi plugin installation, verification, and runtime status."""
    try:
        status = await asyncio.to_thread(pi_plugin_manager.get_status)
        return create_success_response(
            data=status,
            message_code=MessageCode.OPERATION_SUCCESS,
        )
    except Exception as exc:
        logger.error("Failed to read Pi plugin status: %s", exc, exc_info=True)
        return error_json_response(
            status_code=500,
            code=MessageCode.INTERNAL_ERROR,
            message=f"Failed to read Pi plugin status: {exc}",
        )


@router.post("/api/ai/plugins/pi/install")
async def install_pi_plugin(payload: Optional[PiInstallRequest] = Body(default=None)):
    """Start an asynchronous HTTP(S) download and installation of the Pi plugin."""
    req = payload or PiInstallRequest()
    try:
        result = await asyncio.to_thread(
            pi_plugin_manager.start_install,
            req.source_url,
            req.expected_sha256,
        )
        return create_success_response(
            data=result,
            message_code=MessageCode.OPERATION_SUCCESS,
        )
    except PiPluginError as exc:
        return error_json_response(
            status_code=exc.status_code,
            code=exc.code,
            message=str(exc),
            details=exc.details,
        )
    except Exception as exc:
        logger.error("Failed to start Pi plugin install: %s", exc, exc_info=True)
        return error_json_response(
            status_code=500,
            code=MessageCode.INTERNAL_ERROR,
            message=f"Failed to start Pi plugin install: {exc}",
        )


@router.post("/api/ai/plugins/pi/import")
async def import_pi_plugin_archive(
    file: UploadFile = File(...),
    expected_sha256: Optional[str] = Form(default=None),
):
    """Import an offline Pi plugin .zip archive with Zip Slip and SHA-256 checks."""
    try:
        archive_bytes = await file.read()
        status = await asyncio.to_thread(
            pi_plugin_manager.import_offline_archive,
            archive_bytes,
            file.filename or "pi-plugin.zip",
            expected_sha256,
        )
        return create_success_response(
            data=status,
            message_code=MessageCode.OPERATION_SUCCESS,
        )
    except PiPluginError as exc:
        return error_json_response(
            status_code=exc.status_code,
            code=exc.code,
            message=str(exc),
            details=exc.details,
        )
    except Exception as exc:
        logger.error("Failed to import Pi plugin archive: %s", exc, exc_info=True)
        return error_json_response(
            status_code=500,
            code=MessageCode.INTERNAL_ERROR,
            message=f"Failed to import Pi plugin archive: {exc}",
        )


@router.get("/api/ai/plugins/pi/install-progress")
async def get_pi_plugin_install_progress():
    """Return current Pi plugin download and installation progress."""
    try:
        progress = pi_plugin_manager.get_install_progress()
        return create_success_response(
            data=progress,
            message_code=MessageCode.OPERATION_SUCCESS,
        )
    except Exception as exc:
        logger.error("Failed to read Pi install progress: %s", exc, exc_info=True)
        return error_json_response(
            status_code=500,
            code=MessageCode.INTERNAL_ERROR,
            message=f"Failed to read Pi install progress: {exc}",
        )


@router.post("/api/ai/plugins/pi/verify")
async def verify_pi_plugin():
    """Verify Pi binary offline execution and active LLM tool-calling support."""
    try:
        result = await asyncio.to_thread(pi_plugin_manager.verify_plugin)
        return create_success_response(
            data=result,
            message_code=MessageCode.OPERATION_SUCCESS,
        )
    except PiPluginError as exc:
        return error_json_response(
            status_code=exc.status_code,
            code=exc.code,
            message=str(exc),
            details=exc.details,
        )
    except Exception as exc:
        logger.error("Failed to verify Pi plugin: %s", exc, exc_info=True)
        return error_json_response(
            status_code=500,
            code=MessageCode.INTERNAL_ERROR,
            message=f"Failed to verify Pi plugin: {exc}",
        )


@router.delete("/api/ai/plugins/pi")
async def uninstall_pi_plugin(keep_sessions: bool = Query(default=True)):
    """Stop PiBridge if active and remove the installed Pi plugin binary."""
    try:
        result = await asyncio.to_thread(
            pi_plugin_manager.uninstall_plugin,
            keep_sessions,
        )
        return create_success_response(
            data=result,
            message_code=MessageCode.ITEM_DELETED,
        )
    except PiPluginError as exc:
        return error_json_response(
            status_code=exc.status_code,
            code=exc.code,
            message=str(exc),
            details=exc.details,
        )
    except Exception as exc:
        logger.error("Failed to uninstall Pi plugin: %s", exc, exc_info=True)
        return error_json_response(
            status_code=500,
            code=MessageCode.INTERNAL_ERROR,
            message=f"Failed to uninstall Pi plugin: {exc}",
        )


@router.get("/api/ai/skills")
async def list_ai_skills():
    """List built-in and custom CPA audit Markdown skills."""
    try:
        items = await asyncio.to_thread(pi_plugin_manager.list_skills)
        return create_list_response(
            items=items,
            total=len(items),
            message_code=MessageCode.ITEMS_RETRIEVED,
        )
    except Exception as exc:
        logger.error("Failed to list AI skills: %s", exc, exc_info=True)
        return error_json_response(
            status_code=500,
            code=MessageCode.INTERNAL_ERROR,
            message=f"Failed to list AI skills: {exc}",
        )
