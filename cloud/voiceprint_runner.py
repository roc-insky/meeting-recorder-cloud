"""In-process voiceprint enrolment for the production API.

The background worker is not enabled on the VPS (no approved Linux ASR engine),
so an enrolment task would sit in ``waiting`` and then be failed. Voiceprints
need only the speaker-embedding model the live transcription already loads, so
this small runner leases *voiceprint tasks only* (never a transcript task) and
publishes the profile through the same ``process_voiceprint_task`` path the
worker uses. Profile metadata is the live engine's metadata, which is what makes
a registered voiceprint comparable with a live sentence.
"""

from __future__ import annotations

import logging
import subprocess
import threading
from datetime import datetime, timezone
from typing import Any, Callable

import numpy as np

from cloud.contracts import AuthContext, Embedding
from cloud.voiceprints import process_voiceprint_task
from cloud.worker import WorkItem, process_once

_LOG = logging.getLogger(__name__)

POLL_SECONDS = 2.0
FAILURE_BACKOFF_SECONDS = 30.0
DECODE_TIMEOUT_S = 60
WORKER_ID = "api-voiceprint-runner"


class _Clock:
    """Adapts a ``() -> datetime`` callable to the ``.now()`` AuthContext wants."""

    def __init__(self, now: Callable[[], datetime]) -> None:
        self.now = now


def ffmpeg_decode(audio: bytes) -> np.ndarray:
    """Any container ffmpeg understands -> 16 kHz mono int16 samples."""

    proc = subprocess.run(
        [
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
            "-i", "pipe:0", "-vn", "-ac", "1", "-ar", "16000",
            "-f", "s16le", "pipe:1",
        ],
        input=audio,
        capture_output=True,
        timeout=DECODE_TIMEOUT_S,
        check=True,
    )
    return np.frombuffer(proc.stdout, dtype=np.int16)


class EnrollmentExtractor:
    """``extract(audio_bytes) -> Embedding`` backed by the live speaker engine.

    Same recipe as the development worker: drop silence, embed 3 s chunks,
    average and L2-normalise. Needs at least 10 s of speech; any failure is
    raised and folded by ``process_voiceprint_task`` into a fixed error code.
    """

    def __init__(
        self,
        engine: Any,
        decode: Callable[[bytes], np.ndarray] | None = None,
    ) -> None:
        self._engine = engine
        self._decode = decode or ffmpeg_decode

    def extract(self, audio: bytes) -> Embedding:
        import voiceprint

        if not getattr(self._engine, "loaded", False):
            raise RuntimeError("speaker model not loaded")
        samples = self._decode(audio)

        def embed(chunk: Any) -> Any:
            return np.asarray(self._engine.embed(chunk), dtype=np.float32)

        vector, _chunks, _seconds = voiceprint.enroll_vector(samples, extractor=embed)
        return Embedding(
            vector=[float(value) for value in vector],
            metadata=self._engine.metadata,
        )


class VoiceprintRunner:
    """Polls for waiting voiceprint tasks and enrols them one at a time."""

    def __init__(
        self,
        settings: Any,
        session_factory: Any,
        objects: Any,
        engine: Any,
        *,
        decode: Callable[[bytes], np.ndarray] | None = None,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self._settings = settings
        self._factory = session_factory
        self._objects = objects
        self._engine = engine
        self._extractor = EnrollmentExtractor(engine, decode)
        self._now = clock or (lambda: datetime.now(timezone.utc))
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def _process(self, item: WorkItem) -> bool:
        db = self._factory()
        try:
            ctx = AuthContext(
                user_id=item.owner_user_id,
                session_id="",
                db=db,
                clock=_Clock(self._now),
                settings=self._settings,
                objects=self._objects,
            )
            return process_voiceprint_task(ctx, item, extractor=self._extractor)
        finally:
            db.close()

    @staticmethod
    def _no_transcripts(item: Any, *args: Any) -> Any:  # pragma: no cover
        raise RuntimeError("voiceprint runner does not process transcripts")

    def run_once(self) -> bool:
        """Enrol at most one waiting voiceprint; True when a profile was published."""

        if not getattr(self._engine, "loaded", False):
            self._engine.load()
        db = self._factory()
        try:
            return process_once(
                self._no_transcripts,
                worker_id=WORKER_ID,
                now=self._now(),
                db=db,
                settings=self._settings,
                voiceprint_processor=self._process,
                kinds=("voiceprint",),
            )
        finally:
            db.close()

    # -- thread ----------------------------------------------------------
    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(
            target=self._loop, name="cloud-voiceprint-runner", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                worked = self.run_once()
            except Exception:  # noqa: BLE001 - never take the API down
                _LOG.exception("voiceprint runner iteration failed")
                self._stop.wait(FAILURE_BACKOFF_SECONDS)
                continue
            if not worked:
                self._stop.wait(POLL_SECONDS)
