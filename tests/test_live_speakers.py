"""live_speakers.SpeakerTracker：实时转写的在线说话人聚类 + 已登记声纹匹配（假嵌入，不加载模型）。"""
import threading
import unittest

import numpy as np

import live
import live_speakers
from tests.test_live import FakeVad, RecordingSink, fake_tr, loud, quiet


def unit(*values):
    vec = np.array(values, dtype=np.float64)
    return vec / np.linalg.norm(vec)


def audio(seconds=2.0):
    return np.zeros(int(16000 * seconds), dtype=np.float32)


class ScriptedEmbedder:
    """按调用顺序返回预设向量。"""

    def __init__(self, *vectors):
        self.vectors = list(vectors)
        self.calls = 0

    def __call__(self, samples):
        vec = self.vectors[min(self.calls, len(self.vectors) - 1)]
        self.calls += 1
        return list(vec)


A = unit(1, 0, 0)
A2 = unit(0.95, 0.1, 0)
B = unit(0, 1, 0)
C = unit(0, 0, 1)


class SpeakerTrackerTest(unittest.TestCase):
    def test_same_voice_keeps_label_and_new_voice_gets_next_letter(self):
        tracker = live_speakers.SpeakerTracker(ScriptedEmbedder(A, B, A2, C))
        first = tracker.identify(audio())
        second = tracker.identify(audio())
        third = tracker.identify(audio())
        fourth = tracker.identify(audio())
        self.assertEqual(first["speaker_label"], "发言人A")
        self.assertEqual(second["speaker_label"], "发言人B")
        self.assertEqual(third["speaker_id"], first["speaker_id"])
        self.assertEqual(third["speaker_label"], "发言人A")
        self.assertEqual(fourth["speaker_label"], "发言人C")
        self.assertFalse(first["speaker_suspect"])
        self.assertEqual(len({first["speaker_id"], second["speaker_id"], fourth["speaker_id"]}), 3)

    def test_registered_profile_name_replaces_letter(self):
        profiles = [("张三", A)]
        tracker = live_speakers.SpeakerTracker(
            ScriptedEmbedder(A2, B), profiles=profiles, high=0.5, low=0.35
        )
        named = tracker.identify(audio())
        other = tracker.identify(audio())
        self.assertEqual(named["speaker_label"], "张三")
        self.assertFalse(named["speaker_suspect"])
        self.assertEqual(other["speaker_label"], "发言人A")  # 未登记的人从 A 开始

    def test_between_thresholds_is_suspect(self):
        mid = unit(0.4, 0.9, 0)  # 与 A 的余弦约 0.41：低阈值与高阈值之间
        tracker = live_speakers.SpeakerTracker(
            ScriptedEmbedder(mid), profiles=[("李四", A)], high=0.5, low=0.35
        )
        who = tracker.identify(audio())
        self.assertEqual(who["speaker_label"], "李四")
        self.assertTrue(who["speaker_suspect"])

    def test_short_clip_inherits_previous_speaker_without_embedding(self):
        embedder = ScriptedEmbedder(A, B)
        tracker = live_speakers.SpeakerTracker(embedder)
        first = tracker.identify(audio(2.0))
        short = tracker.identify(audio(0.4))
        self.assertEqual(short["speaker_id"], first["speaker_id"])
        self.assertEqual(embedder.calls, 1)

    def test_embedding_failure_returns_none(self):
        def boom(samples):
            raise RuntimeError("model missing")

        tracker = live_speakers.SpeakerTracker(boom)
        self.assertIsNone(tracker.identify(audio()))

    def test_labels_run_past_z(self):
        self.assertEqual(live_speakers.letter_label(0), "发言人A")
        self.assertEqual(live_speakers.letter_label(25), "发言人Z")
        self.assertEqual(live_speakers.letter_label(26), "发言人27")


class LiveHookTest(unittest.TestCase):
    def test_transcriber_hands_audio_to_sink_that_wants_it(self):
        got = []
        done = threading.Event()

        class AudioSink(RecordingSink):
            def write_audio(self, start_s, text, samples):
                got.append((start_s, text, len(samples)))
                done.set()

        sink = AudioSink()
        tr = live.LiveTranscriber(fake_tr("你好"), sink)
        tr.submit(1.5, np.zeros(16000, dtype=np.float32))
        self.assertTrue(done.wait(3))
        tr.stop(3)
        self.assertEqual(got, [(1.5, "你好", 16000)])
        self.assertEqual(sink.lines, [])  # 走了 write_audio，不再重复 write

    def test_plain_sink_still_gets_write(self):
        sink = RecordingSink()
        tr = live.LiveTranscriber(fake_tr("你好"), sink)
        tr.submit(2.0, np.zeros(1600, dtype=np.float32))
        tr.stop(3)
        self.assertEqual(sink.lines, [(2.0, "你好")])


if __name__ == "__main__":
    unittest.main()
