"""Production in-process voiceprint enrolment: no full worker, same model as live."""

from __future__ import annotations

import types
import unittest
from unittest import mock

import numpy as np
from sqlalchemy import select

from cloud.contracts import ModelMetadata
from cloud.schema import ProcessingTask, VoiceprintEnrollment, VoiceprintProfile
from cloud.voiceprint_runner import EnrollmentExtractor, VoiceprintRunner
from tests.cloud.test_voiceprints import WAV_SAMPLE, VoiceprintsCase

METADATA = ModelMetadata(
    model_id="3dspeaker-eres2net-large-sv-zh-cn-16k",
    model_version="1",
    weights_sha256="a" * 64,
    dimension=4,
    sample_rate=16000,
    preprocess_version="dev-ffmpeg-16k-mono-vad-3s-chunks",
    normalization_version="l2-mean",
    calibration_version="none",
)


class FakeEngine:
    loaded = True
    metadata = METADATA

    def __init__(self) -> None:
        self.calls = 0

    def load(self) -> None:
        pass

    def embed(self, samples):  # noqa: ANN001
        self.calls += 1
        return [1.0, 0.0, 0.0, 0.0]


def loud(seconds: float) -> np.ndarray:
    return np.full(int(16000 * seconds), 8000, dtype=np.int16)


class EnrollmentExtractorTest(unittest.TestCase):
    def test_extract_builds_a_unit_embedding_with_engine_metadata(self) -> None:
        engine = FakeEngine()
        extractor = EnrollmentExtractor(engine, decode=lambda audio: loud(12))
        embedding = extractor.extract(b"audio")
        self.assertEqual(embedding.metadata, METADATA)
        self.assertEqual(len(embedding.vector), 4)
        self.assertAlmostEqual(sum(v * v for v in embedding.vector), 1.0, places=5)
        self.assertGreater(engine.calls, 0)

    def test_too_little_speech_fails(self) -> None:
        extractor = EnrollmentExtractor(FakeEngine(), decode=lambda audio: loud(2))
        with self.assertRaises(Exception):
            extractor.extract(b"audio")


class VoiceprintRunnerTest(VoiceprintsCase):
    def runner(self, decode=None, engine=None) -> VoiceprintRunner:
        return VoiceprintRunner(
            self.vp_settings(),
            self.session_factory,
            self.object_store,
            engine or FakeEngine(),
            decode=decode or (lambda audio: loud(12)),
            clock=self.clock.now,
        )

    def test_run_once_enrols_a_waiting_voiceprint(self) -> None:
        db = self.session()
        ctx = self.context(db)
        self.enroll(ctx)
        self.assertTrue(self.runner().run_once())
        db.expire_all()
        profile = db.execute(
            select(VoiceprintProfile).where(
                VoiceprintProfile.owner_user_id == self.a_user_id,
                VoiceprintProfile.revoked_at.is_(None),
            )
        ).scalar_one()
        self.assertEqual(profile.model_id, METADATA.model_id)
        self.assertEqual(profile.weights_sha256, METADATA.weights_sha256)

    def test_run_once_with_nothing_waiting_is_idle(self) -> None:
        self.assertFalse(self.runner().run_once())

    def test_decode_failure_marks_the_enrolment_failed(self) -> None:
        db = self.session()
        ctx = self.context(db)
        task = self.enroll(ctx)

        def boom(audio):  # noqa: ANN001
            raise RuntimeError("ffmpeg exploded")

        self.assertFalse(self.runner(decode=boom).run_once())
        db.expire_all()
        row = db.execute(
            select(ProcessingTask).where(ProcessingTask.id == task.id)
        ).scalar_one()
        self.assertEqual(row.status, "failed")
        self.assertEqual(row.error_code, "voiceprint_extraction_failed")

    def test_claim_task_only_leases_the_requested_kinds(self) -> None:
        from cloud.tasks import claim_task

        db = self.session()
        ctx = self.context(db)
        self.enroll(ctx)
        self.assertIsNone(
            claim_task(
                "w", self.clock.now(), db=db, settings=ctx.settings, kinds=("final",)
            )
        )
        claimed = claim_task(
            "w", self.clock.now(), db=db, settings=ctx.settings, kinds=("voiceprint",)
        )
        self.assertIsNotNone(claimed)
        self.assertEqual(claimed.kind, "voiceprint")


if __name__ == "__main__":
    unittest.main()
