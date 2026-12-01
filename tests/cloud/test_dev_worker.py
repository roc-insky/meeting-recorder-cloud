"""开发用会后 worker 的声纹嵌入与元数据测试。"""

from __future__ import annotations

import unittest
from unittest.mock import patch

import numpy as np

import cloud_dev
import dev_worker
import voiceprint
from cloud.contracts import Embedding


class DevEmbedTests(unittest.TestCase):
    def setUp(self) -> None:
        self.extractor = object()
        self.vector = np.zeros(dev_worker.DevVoiceprintExtractor.DIMENSION, dtype=np.float32)
        self.vector[0] = 2.0
        self.vector[1] = 2.0

    def test_embed_uses_16k_pcm_and_enrollment_metadata(self) -> None:
        captured = {}

        def fake_enroll(pcm, *, extractor, chunk_s=3.0, min_seconds=10.0):
            captured["pcm"] = pcm
            captured["extractor"] = extractor
            captured["min_seconds"] = min_seconds
            return self.vector, 1, 1.0

        with patch.object(
            dev_worker.DevVoiceprintExtractor, "_extractor", self.extractor
        ), patch.object(
            dev_worker.DevVoiceprintExtractor, "_weights_sha256", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        ), patch.object(voiceprint, "enroll_vector", side_effect=fake_enroll):
            embedding = dev_worker.DevWhisperAdapter().embed([0.5, -0.5, 1.5, -1.5])

        self.assertIsInstance(embedding, Embedding)
        self.assertEqual(captured["extractor"], self.extractor)
        self.assertEqual(captured["min_seconds"], 0.0)
        self.assertEqual(captured["pcm"].dtype, np.int16)
        self.assertEqual(
            captured["pcm"].tolist(), [16384, -16384, 32767, -32768]
        )
        self.assertEqual(
            embedding.metadata,
            dev_worker.DevVoiceprintExtractor._metadata("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        )
        self.assertEqual(embedding.metadata.model_id, "3dspeaker-eres2net-large-sv-zh-cn-16k")
        self.assertEqual(embedding.metadata.normalization_version, "l2-mean")
        self.assertEqual(embedding.vector[0], 2.0)
        self.assertEqual(len(embedding.vector), dev_worker.DevVoiceprintExtractor.DIMENSION)

    def test_silent_segment_falls_back_to_whole_clip_embedding(self) -> None:
        with patch.object(
            dev_worker.DevVoiceprintExtractor, "_extractor", self.extractor
        ), patch.object(
            dev_worker.DevVoiceprintExtractor, "_weights_sha256", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        ), patch.object(
            voiceprint,
            "enroll_vector",
            side_effect=voiceprint.VoiceprintError("no speech"),
        ), patch.object(
            voiceprint, "embed", return_value=self.vector
        ) as fallback:
            embedding = dev_worker.DevWhisperAdapter().embed([0.0, 0.0])

        fallback.assert_called_once()
        self.assertEqual(len(embedding.vector), 512)

    def test_no_samples_fails_as_enhancement_error(self) -> None:
        from cloud.models import EnhancementError

        with patch.object(
            dev_worker.DevVoiceprintExtractor, "_extractor", self.extractor
        ), patch.object(
            dev_worker.DevVoiceprintExtractor, "_weights_sha256", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        ):
            with self.assertRaises(EnhancementError):
                dev_worker.DevWhisperAdapter().embed([])


class DevDefaultsTests(unittest.TestCase):
    def test_voiceprint_thresholds_are_enabled_for_dev(self) -> None:
        high = float(cloud_dev.DEFAULTS["CLOUD_VOICEPRINT_HIGH_THRESHOLD"])
        low = float(cloud_dev.DEFAULTS["CLOUD_VOICEPRINT_LOW_THRESHOLD"])
        self.assertEqual((high, low), (0.5, 0.35))
        self.assertLess(low, high)


if __name__ == "__main__":
    unittest.main()