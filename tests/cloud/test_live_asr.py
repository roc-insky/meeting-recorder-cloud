"""Unit tests for the optional faster-whisper adapter and its routes."""

from __future__ import annotations

import sys
import types
import unittest
from unittest import mock

from cloud.live_asr import FasterWhisperTranscriber, LiveService, build_router


class FasterWhisperTranscriberCase(unittest.TestCase):
    def test_transcribe_shapes_segments_and_converts_text(self) -> None:
        created: dict[str, object] = {}

        class FakeSegment:
            start = 0.25
            end = 1.5
            text = "  繁體字  "

        class FakeModel:
            def __init__(self, model_name, **kwargs):
                created["model_name"] = model_name
                created.update(kwargs)

            def transcribe(self, audio, **kwargs):
                created["transcribe"] = kwargs
                return iter([FakeSegment()]), None

        fake_whisper = types.SimpleNamespace(WhisperModel=FakeModel)
        fake_zhconv = types.SimpleNamespace(
            convert=lambda text, target: text.strip() + "(" + target + ")"
        )
        settings = types.SimpleNamespace(
            live_model="small",
            live_cpu_threads=2,
            model_cache_dir="/tmp/models",
        )

        with mock.patch.dict(
            sys.modules,
            {"faster_whisper": fake_whisper, "zhconv": fake_zhconv},
        ):
            result = FasterWhisperTranscriber(settings).transcribe([0.0, 0.1])

        self.assertEqual(created["model_name"], "small")
        self.assertEqual(created["device"], "cpu")
        self.assertEqual(created["compute_type"], "int8")
        self.assertEqual(created["cpu_threads"], 2)
        self.assertEqual(created["num_workers"], 1)
        self.assertEqual(created["download_root"], "/tmp/models")
        self.assertFalse(created["transcribe"]["vad_filter"])
        self.assertTrue(created["transcribe"]["without_timestamps"])
        self.assertEqual(
            result,
            [
                {
                    "start": 0.25,
                    "end": 1.5,
                    "text": "繁體字(zh-cn)",
                    "no_speech_prob": 0.0,
                }
            ],
        )

    def test_model_override_is_used_for_drafts(self) -> None:
        created: dict[str, object] = {}

        class FakeModel:
            def __init__(self, model_name, **kwargs):
                created["model_name"] = model_name

        fake_whisper = types.SimpleNamespace(WhisperModel=FakeModel)
        settings = types.SimpleNamespace(
            live_model="small",
            live_cpu_threads=2,
            model_cache_dir="/tmp/models",
        )
        with mock.patch.dict(sys.modules, {"faster_whisper": fake_whisper}):
            FasterWhisperTranscriber(settings, "base").load()

        self.assertEqual(created["model_name"], "base")


class LiveServiceCase(unittest.TestCase):
    def test_distinct_partial_model_builds_a_second_engine(self) -> None:
        settings = types.SimpleNamespace(live_model="small", live_partial_model="base")
        with mock.patch("cloud.live_asr.FasterWhisperTranscriber") as engine:
            LiveService(settings)
        self.assertEqual(engine.call_count, 2)
        self.assertEqual(engine.call_args_list[0].args, (settings,))
        self.assertEqual(engine.call_args_list[1].args, (settings, "base"))

    def test_empty_partial_model_reuses_the_final_engine(self) -> None:
        settings = types.SimpleNamespace(live_model="small", live_partial_model="")
        with mock.patch("cloud.live_asr.FasterWhisperTranscriber") as engine:
            service = LiveService(settings)
        self.assertEqual(engine.call_count, 1)
        self.assertIs(service._partial_engine, service._engine)


class LiveRouterCase(unittest.TestCase):
    def test_router_mounts_the_production_path(self) -> None:
        router = build_router(object())
        routes = {
            (route.path, tuple(sorted(route.methods or ())))
            for route in router.routes
        }

        self.assertEqual(
            routes,
            {
                ("/api/cloud/live", ("POST",)),
                ("/api/cloud/live/status", ("GET",)),
                ("/api/cloud/live/{live_id}/finish", ("POST",)),
                ("/api/cloud/live/{live_id}/pcm", ("POST",)),
            },
        )


if __name__ == "__main__":
    unittest.main()


class LiveSpeakerCase(unittest.TestCase):
    """Production live sessions label who is speaking, when a voiceprint engine exists."""

    def _service(self, **extra):
        settings = types.SimpleNamespace(
            live_model="small",
            live_partial_model="",
            live_speakers=extra.pop("live_speakers", True),
            voiceprint_high_threshold=None,
            voiceprint_low_threshold=None,
        )
        with mock.patch("cloud.live_asr.FasterWhisperTranscriber"):
            return LiveService(settings, **extra)

    def test_collector_adds_speaker_to_final_items_only(self) -> None:
        import numpy as np

        from cloud.live_asr import _Collector
        from live_speakers import SpeakerTracker

        table = {1.0: [1.0, 0.0], 2.0: [0.0, 1.0]}
        tracker = SpeakerTracker(lambda s: table[float(s[0])])
        collector = _Collector(tracker)
        collector.write_audio(0.0, "你好", np.full(32000, 1.0, dtype=np.float32))
        collector.write_audio(3.0, "好的", np.full(32000, 2.0, dtype=np.float32))
        collector.write_partial(5.0, "半句")
        items = collector.drain()
        self.assertEqual(
            [i.get("speaker_label") for i in items], ["发言人A", "发言人B", None]
        )
        self.assertEqual(items[0]["speaker_id"], "live-1")
        self.assertFalse(items[0]["speaker_suspect"])

    def test_collector_without_tracker_stays_plain(self) -> None:
        import numpy as np

        from cloud.live_asr import _Collector

        collector = _Collector()
        collector.write_audio(0.0, "你好", np.zeros(16000, dtype=np.float32))
        self.assertEqual(
            collector.drain(), [{"start_s": 0.0, "text": "你好", "partial": False}]
        )

    def test_sherpa_embedder_is_lazy_and_reports_metadata(self) -> None:
        from cloud.live_asr import SherpaSpeakerEmbedder

        embedder = SherpaSpeakerEmbedder(
            types.SimpleNamespace(model_cache_dir="/nonexistent")
        )
        # Nothing is imported or downloaded until load().
        self.assertFalse(embedder.loaded)

    def test_service_builds_a_tracker_per_session_from_the_engine(self) -> None:
        engine = mock.Mock()
        engine.embed.return_value = [1.0, 0.0]
        engine.loaded = True
        service = self._service(speaker_engine=engine)
        tracker = service.new_tracker(profiles=[("张三", [1.0, 0.0])])
        self.assertIsNotNone(tracker)
        import numpy as np

        got = tracker.identify(np.zeros(32000, dtype=np.float32))
        self.assertEqual(got["speaker_label"], "张三")

    def test_no_tracker_when_disabled_or_engine_unavailable(self) -> None:
        self.assertIsNone(self._service(live_speakers=False).new_tracker())
        engine = mock.Mock()
        engine.loaded = False
        self.assertIsNone(self._service(speaker_engine=engine).new_tracker())


class VoiceprintRunnerWiringCase(unittest.TestCase):
    def _service(self, **settings):
        base = dict(
            live_model="small",
            live_partial_model="",
            live_speakers=True,
            voiceprint_key="k",
            voiceprint_high_threshold=None,
            voiceprint_low_threshold=None,
        )
        base.update(settings)
        with mock.patch("cloud.live_asr.FasterWhisperTranscriber"):
            return LiveService(types.SimpleNamespace(**base), speaker_engine=mock.Mock())

    def test_runner_is_built_when_speakers_and_key_are_configured(self) -> None:
        runner = self._service().make_voiceprint_runner(object(), object())
        self.assertIsNotNone(runner)

    def test_no_runner_without_a_voiceprint_key_or_with_speakers_off(self) -> None:
        self.assertIsNone(
            self._service(voiceprint_key=None).make_voiceprint_runner(object(), object())
        )
        self.assertIsNone(
            self._service(live_speakers=False).make_voiceprint_runner(object(), object())
        )
