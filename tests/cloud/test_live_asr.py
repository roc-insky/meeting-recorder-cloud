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
