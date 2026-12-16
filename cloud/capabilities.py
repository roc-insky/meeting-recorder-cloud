"""Deployment capabilities the browser may rely on.

This surface is deliberately tiny and read-only. A capability is true only
when the running deployment wires the corresponding subsystem itself; the
browser must never infer one from a failed request or from an HTTP 404.

Keeping this explicit matters for the recorder: the development server mounts
'/api/dev-live' for local live transcription, while the production cloud app
deliberately does not ship that MLX-only stack. Advertising the difference
lets the workbench hide the control instead of sending a request that is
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
    return JSONResponse(
        {"live_transcription": live_transcription},
        headers={"Cache-Control": "no-store"},
    )
