"""Deployment capabilities the browser may rely on.

This surface is deliberately tiny and read-only. A capability is true only
when the running deployment wires the corresponding subsystem itself; the
browser must never infer one from a failed request or from an HTTP 404.

Keeping this explicit matters for the recorder: the development server mounts
'/api/dev-live' for local live transcription, while the production cloud app
mounts '/api/cloud/live' only when CLOUD_LIVE_TRANSCRIPTION is enabled and the
optional faster-whisper stack is importable. Advertising the path lets the
workbench use the mounted router instead of hard-coding a request that may be
guaranteed to fail.
"""

from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

router = APIRouter(prefix="/api/cloud", tags=["capabilities"])


@router.get("/capabilities")
def capabilities(request: Request) -> JSONResponse:
    """Return explicit, non-sensitive deployment features.

    The response is public because it contains no account or deployment
    detail beyond which optional UI feature is available. It is still marked
    'no-store' so a cached answer cannot outlive a deployment change.
    """

    live_transcription = bool(
        getattr(request.app.state, "live_transcription", False)
    )
    payload: dict[str, str | bool] = {
        "live_transcription": live_transcription
    }
    live_path = getattr(request.app.state, "live_path", None)
    if live_transcription and live_path:
        payload["live_path"] = str(live_path)
        service = getattr(request.app.state, "live_service", None)
        state = None
        if service is not None:
            try:
                state = service.status().get("state")
            except Exception:  # noqa: BLE001 - capability must stay public
                state = None
        else:
            state = getattr(request.app.state, "live_state", None)
        if state:
            payload["live_state"] = str(state)
    return JSONResponse(
        payload,
        headers={"Cache-Control": "no-store"},
    )
