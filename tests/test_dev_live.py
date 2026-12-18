"""dev_live 的说话人接线：定稿句子带上 speaker_*，草稿与失败时保持原样。"""
import unittest

import numpy as np

import dev_live
import live_speakers


def _embedder(table):
    def embed(samples):
        return table[int(round(float(samples[0]) * 10))]

    return embed


class CollectorSpeakerTest(unittest.TestCase):
    def audio(self, tag, seconds=2.0):
        return np.full(int(16000 * seconds), tag / 10, dtype=np.float32)

    def test_final_items_carry_speaker_fields(self):
        tracker = live_speakers.SpeakerTracker(_embedder({1: [1, 0], 2: [0, 1]}))
        collector = dev_live._Collector(tracker)
        collector.write_audio(0.0, "你好", self.audio(1))
        collector.write_audio(3.0, "好的", self.audio(2))
        collector.write_audio(6.0, "再说", self.audio(1))
        items = collector.drain()
        self.assertEqual([i["speaker_label"] for i in items], ["发言人A", "发言人B", "发言人A"])
        self.assertEqual(items[0]["speaker_id"], items[2]["speaker_id"])
        self.assertFalse(items[0]["partial"])
        self.assertFalse(items[0]["speaker_suspect"])

    def test_partial_items_have_no_speaker(self):
        collector = dev_live._Collector(live_speakers.SpeakerTracker(_embedder({1: [1, 0]})))
        collector.write_partial(0.0, "半句")
        self.assertNotIn("speaker_id", collector.drain()[0])

    def test_without_tracker_or_on_failure_items_stay_plain(self):
        plain = dev_live._Collector()
        plain.write_audio(0.0, "你好", self.audio(1))
        item = plain.drain()[0]
        self.assertEqual(item, {"start_s": 0.0, "text": "你好", "partial": False})

        def boom(_):
            raise RuntimeError("no model")

        broken = dev_live._Collector(live_speakers.SpeakerTracker(boom))
        broken.write_audio(0.0, "你好", self.audio(1))
        self.assertNotIn("speaker_id", broken.drain()[0])


if __name__ == "__main__":
    unittest.main()
