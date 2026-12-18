"""Server-side live transcription for browser recordings.

The browser sends 16 kHz mono Int16 PCM to this router. A Silero VAD
(live.Segmenter) cuts the stream into utterances and a background thread
transcribes each utterance with faster-whisper on CPU (CTranslate2 int8).
Text is returned to the page and never written to the meeting transcript.

The optional wheels are deliberately imported lazily and only when the
deployment enables the feature. A missing wheel or model must leave the rest
of the API fully usable; it only turns the capability off.
"""

from __future__ import annotations

import importlib.util
import io
import logging
import threading
import time
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request

from cloud.auth import AuthContext, require_csrf

ROUTER_PREFIX = "/api/cloud/live"
MAX_BODY_BYTES = 1 << 20  # one MiB of Int16 PCM is about 32 seconds
MAX_SESSIONS_PER_USER = 2
FINISH_TIMEOUT_S = 120.0
SAMPLE_RATE = 16000

#: Imported only when the feature is enabled. transcribe/live also pull in
#: numpy, so every name here is required for the route to work.
REQUIRED_MODULES = ("numpy", "sherpa_onnx", "faster_whisper", "zhconv")

_LOG = logging.getLogger(__name__)


def missing_dependencies() -> list[str]:
    """Return the optional modules that are not importable, without importing."""

    missing: list[str] = []
    for name in REQUIRED_MODULES:
        try:
            found = importlib.util.find_spec(name) is not None
        except (ImportError, ValueError):
            found = False
        if not found:
            missing.append(name)
    return missing


class FasterWhisperTranscriber:
    """Lazy faster-whisper engine with one serialized CPU inference at a time."""

    def __init__(self, settings: Any, model_name: str | None = None) -> None:
        self._settings = settings
        self._model_name = model_name or settings.live_model
        self._model: Any = None
        self._load_lock = threading.Lock()
        self._infer_lock = threading.Lock()

    def load(self) -> Any:
        with self._load_lock:
            if self._model is not None:
                return self._model
            from faster_whisper import WhisperModel

            self._model = WhisperModel(
                self._model_name,
                device="cpu",
                compute_type="int8",
                cpu_threads=self._settings.live_cpu_threads,
                num_workers=1,
                download_root=self._settings.model_cache_dir or None,
            )
            return self._model

    def transcribe(self, audio: Any) -> list[dict[str, Any]]:
        """Return a transcribe.transcribe_samples-shaped segment list.

        live.LiveTranscriber feeds the return value straight into
        transcribe.filter_segments, which expects the list, not the outer
        {"segments": ...} dict that faster-whisper's helper uses.
        """

        import zhconv

        model = self.load()
        with self._infer_lock:
            segments, _info = model.transcribe(
                audio,
                language="zh",
                task="transcribe",
                beam_size=1,
                best_of=1,
                temperature=0.0,
                condition_on_previous_text=False,
                vad_filter=False,
                without_timestamps=True,
                word_timestamps=False,
            )
            out: list[dict[str, Any]] = []
            for segment in segments:
                text = zhconv.convert((segment.text or "").strip(), "zh-cn")
                if not text:
                    continue
                out.append(
                    {
                        "start": float(getattr(segment, "start", 0.0) or 0.0),
                        "end": float(getattr(segment, "end", 0.0) or 0.0),
                        "text": text,
                        # The VAD already removed silence; keep the generic
                        # filter from dropping a quiet but valid utterance.
                        "no_speech_prob": 0.0,
                    }
                )
        return out


class SherpaSpeakerEmbedder:
    """Lazy 3D-Speaker ERes2Net voiceprint engine (sherpa-onnx, CPU).

    Same model and 512-d output as the worker-side voiceprint enrolment, so a
    registered voiceprint can be compared with a live sentence. Nothing is
    imported, downloaded or loaded until :meth:`load`; a missing wheel or model
    only turns speaker labels off, never the live text.
    """

    MODEL_ID = "3dspeaker-eres2net-large-sv-zh-cn-16k"
    DIMENSION = 512

    def __init__(self, settings: Any) -> None:
        self._settings = settings
        self._lock = threading.Lock()
        self._extractor: Any = None
        self._weights_sha256: str | None = None

    @property
    def loaded(self) -> bool:
        return self._extractor is not None

    @property
    def metadata(self) -> Any:
        """Model identity, field for field what the enrolment side records."""

        from cloud.contracts import ModelMetadata

        if self._weights_sha256 is None:
            raise RuntimeError("speaker model not loaded")
        return ModelMetadata(
            model_id=self.MODEL_ID,
            model_version="1",
            weights_sha256=self._weights_sha256,
            dimension=self.DIMENSION,
            sample_rate=SAMPLE_RATE,
            preprocess_version="dev-ffmpeg-16k-mono-vad-3s-chunks",
            normalization_version="l2-mean",
            calibration_version="none",
        )

    def load(self) -> None:
        with self._lock:
            if self._extractor is not None:
                return
            import hashlib

            import diarize
            import sherpa_onnx

            cache = (
                Path(self._settings.model_cache_dir)
                if getattr(self._settings, "model_cache_dir", None)
                else diarize.MODEL_DIR
            )
            path = cache / diarize.EMBEDDING_FILE
            if not path.exists() or path.stat().st_size == 0:
                cache.mkdir(parents=True, exist_ok=True)
                diarize._fetch_embedding(path, diarize._default_download)
            digest = hashlib.sha256()
            with open(path, "rb") as handle:
                for block in iter(lambda: handle.read(1 << 20), b""):
                    digest.update(block)
            config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                model=str(path), num_threads=1
            )
            if not config.validate():
                raise RuntimeError("speaker embedding model is unusable")
            self._weights_sha256 = digest.hexdigest()
            self._extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)

    def embed(self, samples: Any) -> list[float]:
        """Voiceprint of one float32 [-1, 1] sentence, as a plain list."""

        import numpy as np

        if self._extractor is None:
            raise RuntimeError("speaker model not loaded")
        audio = np.asarray(samples, dtype=np.float32)
        with self._lock:
            stream = self._extractor.create_stream()
            stream.accept_waveform(SAMPLE_RATE, audio)
            stream.input_finished()
            if not self._extractor.is_ready(stream):
                raise ValueError("audio too short for a voiceprint")
            return [float(v) for v in self._extractor.compute(stream)]


class _Collector:
    """Per-session text queue; only the newest partial draft is kept.

    With a speaker tracker, finalized sentences also carry ``speaker_id``,
    ``speaker_label`` and ``speaker_suspect``; any failure leaves plain text.
    """

    def __init__(self, tracker: Any = None) -> None:
        self._lock = threading.Lock()
        self._items: list[dict[str, Any]] = []
        self._tracker = tracker

    def write(self, start_s: float, text: str) -> None:
        self._append(start_s, text, partial=False)

    def write_audio(self, start_s: float, text: str, samples: Any) -> None:
        speaker = None
        if self._tracker is not None:
            try:
                speaker = self._tracker.identify(samples)
            except Exception:  # noqa: BLE001 - a voiceprint fault must not lose text
                speaker = None
        self._append(start_s, text, partial=False, speaker=speaker)

    def write_partial(self, start_s: float, text: str) -> None:
        self._append(start_s, text, partial=True)

    def _append(
        self,
        start_s: float,
        text: str,
        *,
        partial: bool,
        speaker: dict[str, Any] | None = None,
    ) -> None:
        item: dict[str, Any] = {
            "start_s": round(float(start_s), 2),
            "text": text,
            "partial": partial,
        }
        if speaker:
            item.update(speaker)
        with self._lock:
            if partial:
                self._items = [old for old in self._items if not old.get("partial")]
            self._items.append(item)

    def drain(self) -> list[dict[str, Any]]:
        with self._lock:
            items, self._items = self._items, []
        return items


class _LiveSession:
    """One browser recording's VAD, segment transcription and draft threads."""

    def __init__(
        self,
        owner: str,
        vad_factory: Any,
        transcribe_fn: Any,
        partial_transcribe_fn: Any | None = None,
        tracker: Any = None,
    ) -> None:
        import live

        self.owner = owner
        self.collector = _Collector(tracker)
        self.lock = threading.Lock()
        self.finished = False
        self.created = time.time()
        stderr = io.StringIO()
        self.segmenter = live.Segmenter(vad_factory, sample_rate=SAMPLE_RATE)
        self.transcriber = live.LiveTranscriber(
            transcribe_fn, self.collector, stderr=stderr
        )
        self.partial = live.PartialTranscriber(
            partial_transcribe_fn or transcribe_fn,
            self.collector,
            self.segmenter,
            stderr=stderr,
        )
        self.session = live.LiveSession(self.segmenter, self.transcriber)


class LiveService:
    """State shared by the live routes and the capabilities endpoint."""

    path = ROUTER_PREFIX

    def __init__(self, settings: Any, *, speaker_engine: Any = None) -> None:
        self.settings = settings
        self._speakers_enabled = bool(getattr(settings, "live_speakers", True))
        self._speaker_engine = (
            speaker_engine
            if speaker_engine is not None or not self._speakers_enabled
            else SherpaSpeakerEmbedder(settings)
        )
        self._state = "idle"
        self._error: str | None = None
        self._warm_lock = threading.Lock()
        self._vad_lock = threading.Lock()
        self._vad_factory: Any = None
        self._sessions: dict[str, _LiveSession] = {}
        self._sessions_lock = threading.Lock()
        self._engine = FasterWhisperTranscriber(settings)
        partial_model = (
            getattr(settings, "live_partial_model", "") or settings.live_model
        )
        self._partial_engine = (
            self._engine
            if partial_model == settings.live_model
            else FasterWhisperTranscriber(settings, partial_model)
        )
        self._router: APIRouter | None = None

    # -- lifecycle -------------------------------------------------------
    def status(self) -> dict[str, Any]:
        return {"state": self._state, "error": self._error}

    def warm_up_async(self) -> None:
        """Load the VAD and ASR model in a daemon thread; never raise."""

        with self._warm_lock:
            if self._state != "idle":
                return
            self._state = "warming"

        def run() -> None:
            try:
                self._ensure_vad_factory()
                self._engine.load()
                if self._partial_engine is not self._engine:
                    self._partial_engine.load()
                self._warm_speakers()
            except Exception:  # noqa: BLE001 - feature must not break the API
                _LOG.exception("live transcription warm-up failed")
                self._state = "failed"
                self._error = "model_unavailable"
                return
            self._state = "ready"
            self._error = None

        threading.Thread(
            target=run, name="cloud-live-warmup", daemon=True
        ).start()

    def _warm_speakers(self) -> None:
        """Load the voiceprint model; failing only costs the speaker labels."""

        engine = self._speaker_engine
        if engine is None or not self._speakers_enabled:
            return
        try:
            engine.load()
        except Exception:  # noqa: BLE001 - live text works without speakers
            _LOG.exception("live speaker model unavailable; speakers disabled")

    def make_voiceprint_runner(
        self, session_factory: Any, objects: Any
    ) -> Any:
        """In-process voiceprint enrolment sharing this service's speaker model.

        None when speaker labels are off or no voiceprint key is configured
        (enrolment could not encrypt the sample anyway).
        """

        if (
            self._speaker_engine is None
            or not self._speakers_enabled
            or not getattr(self.settings, "voiceprint_key", None)
        ):
            return None
        from cloud.voiceprint_runner import VoiceprintRunner

        return VoiceprintRunner(
            self.settings, session_factory, objects, self._speaker_engine
        )

    def load_profiles(self, ctx: Any) -> list[tuple[str, list[float]]]:
        """The caller's registered voiceprints that this engine can compare."""

        engine = self._speaker_engine
        if engine is None or not getattr(engine, "loaded", False):
            return []
        try:
            from cloud import voiceprints

            return [
                (item.name, list(item.embedding.vector))
                for item in voiceprints.load_compatible_profiles(ctx, engine.metadata)
            ]
        except Exception:  # noqa: BLE001 - no profiles just means letter labels
            _LOG.exception("could not load voiceprint profiles for live speakers")
            return []

    def new_tracker(
        self, profiles: Any = ()
    ) -> Any:
        """A per-session speaker tracker, or None when speakers are unavailable."""

        engine = self._speaker_engine
        if engine is None or not self._speakers_enabled:
            return None
        if not getattr(engine, "loaded", False):
            return None
        from live_speakers import SpeakerTracker

        high = getattr(self.settings, "voiceprint_high_threshold", None)
        low = getattr(self.settings, "voiceprint_low_threshold", None)
        return SpeakerTracker(
            engine.embed,
            profiles=list(profiles),
            high=0.5 if high is None else float(high),
            low=0.35 if low is None else float(low),
        )

    def _ensure_vad_factory(self) -> Any:
        with self._vad_lock:
            if self._vad_factory is not None:
                return self._vad_factory
            import live

            cache = (
                Path(self.settings.model_cache_dir)
                if self.settings.model_cache_dir
                else None
            )
            path = live.ensure_vad_model(cache) if cache else live.ensure_vad_model()
            self._vad_factory = live._sherpa_vad_factory(path)
            return self._vad_factory

    # -- sessions --------------------------------------------------------
    def create(self, owner: str, ctx: Any = None) -> dict[str, Any]:
        self.warm_up_async()
        with self._sessions_lock:
            active = [
                item
                for item in self._sessions.values()
                if item.owner == owner and not item.finished
            ]
            if len(active) >= MAX_SESSIONS_PER_USER:
                raise HTTPException(status_code=409, detail="live_session_limit")
        try:
            tracker = self.new_tracker(
                self.load_profiles(ctx) if ctx is not None else ()
            )
            item = _LiveSession(
                owner,
                self._ensure_vad_factory(),
                self._engine.transcribe,
                self._partial_engine.transcribe,
                tracker,
            )
        except Exception:  # noqa: BLE001 - VAD/model missing: only this feature
            _LOG.exception("live transcription session could not start")
            raise HTTPException(status_code=503, detail="live_unavailable") from None
        live_id = uuid4().hex
        with self._sessions_lock:
            self._sessions[live_id] = item
        return {
            "id": live_id,
            "sample_rate": SAMPLE_RATE,
            "model_state": self._state,
        }

    def _find(self, owner: str, live_id: str) -> _LiveSession:
        with self._sessions_lock:
            item = self._sessions.get(live_id)
        if item is None or item.owner != owner:
            raise HTTPException(status_code=404, detail="live_session_not_found")
        return item

    async def feed(self, owner: str, live_id: str, body: bytes) -> dict[str, Any]:
        item = self._find(owner, live_id)
        if len(body) > MAX_BODY_BYTES or len(body) % 2:
            raise HTTPException(status_code=422, detail="bad_pcm")
        if item.finished:
            raise HTTPException(status_code=409, detail="live_session_finished")
        if body:
            import numpy as np

            samples = np.frombuffer(body, dtype="<i2")
            if samples.size:
                with item.lock:
                    item.session.feed(samples)
        return {"texts": item.collector.drain(), "model_state": self._state}

    def finish(self, owner: str, live_id: str) -> dict[str, Any]:
        item = self._find(owner, live_id)
        texts: list[dict[str, Any]] = []
        try:
            with item.lock:
                if not item.finished:
                    item.finished = True
                    item.partial.stop()
                    item.session.finish(timeout=FINISH_TIMEOUT_S)
                texts = item.collector.drain()
        finally:
            with self._sessions_lock:
                self._sessions.pop(live_id, None)
        return {"texts": texts}

    # -- FastAPI ---------------------------------------------------------
    @property
    def router(self) -> APIRouter:
        if self._router is None:
            self._router = build_router(self)
        return self._router


def build_router(service: LiveService) -> APIRouter:
    router = APIRouter(prefix=ROUTER_PREFIX, tags=["live"])

    @router.get("/status")
    def status() -> dict[str, Any]:
        return service.status()

    @router.post("", status_code=201)
    def create(ctx: AuthContext = Depends(require_csrf)) -> dict[str, Any]:
        return service.create(ctx.user_id, ctx)

    @router.post("/{live_id}/pcm")
    async def feed_pcm(
        live_id: str, request: Request, ctx: AuthContext = Depends(require_csrf)
    ) -> dict[str, Any]:
        return await service.feed(ctx.user_id, live_id, await request.body())

    @router.post("/{live_id}/finish")
    def finish(
        live_id: str, ctx: AuthContext = Depends(require_csrf)
    ) -> dict[str, Any]:
        return service.finish(ctx.user_id, live_id)

    return router
