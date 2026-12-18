// Pure grouping of recognizer segments into conversation turns.

import assert from "node:assert/strict";
import test from "node:test";

import { TURN_MAX_GAP_MS, groupTurns, segmentIndexForOffset } from "../../../web/cloud/workbench.mjs";

const seg = (start, end, speaker, text) => ({
  id: "s" + start,
  start_ms: start,
  end_ms: end,
  speaker_id: speaker,
  text,
});

test("consecutive segments of one speaker become one turn", () => {
  const turns = groupTurns([seg(0, 1000, "a", "你好"), seg(1200, 2500, "a", "我们开始"), seg(2600, 3000, "a", "吧")]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].start_ms, 0);
  assert.equal(turns[0].end_ms, 3000);
  assert.equal(turns[0].speaker_id, "a");
  assert.equal(turns[0].text, "你好我们开始吧");
  assert.equal(turns[0].segments.length, 3);
});

test("a different speaker in between splits the turns, in time order", () => {
  const turns = groupTurns([seg(2000, 3000, "b", "对"), seg(0, 1000, "a", "先看预算"), seg(1100, 1900, "a", "好吗")]);
  assert.deepEqual(
    turns.map((turn) => [turn.speaker_id, turn.start_ms, turn.end_ms, turn.text]),
    [
      ["a", 0, 1900, "先看预算好吗"],
      ["b", 2000, 3000, "对"],
    ],
  );
});

test("the same speaker after a long silence starts a new turn", () => {
  assert.equal(TURN_MAX_GAP_MS, 5000);
  const joined = groupTurns([seg(0, 1000, "a", "一"), seg(1000 + TURN_MAX_GAP_MS, 7000, "a", "二")]);
  assert.equal(joined.length, 1);
  const split = groupTurns([seg(0, 1000, "a", "一"), seg(1000 + TURN_MAX_GAP_MS + 1, 7000, "a", "二")]);
  assert.equal(split.length, 2);
});

test("overlapping segments of one speaker still merge and the turn end is the latest end", () => {
  const turns = groupTurns([seg(0, 3000, "a", "甲"), seg(1000, 2000, "a", "乙")]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].end_ms, 3000);
});

test("latin words are separated by a space, CJK text is not", () => {
  const turns = groupTurns([seg(0, 1000, "a", "先看 pull"), seg(1000, 2000, "a", "id 是唯一的"), seg(2000, 3000, "a", "对")]);
  assert.equal(turns[0].text, "先看 pull id 是唯一的对");
});

test("segments without a speaker group together and empty text is skipped", () => {
  const turns = groupTurns([seg(0, 500, null, "甲"), seg(500, 900, null, ""), seg(900, 1500, null, "乙")]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, "甲乙");
  assert.deepEqual(groupTurns([]), []);
  assert.deepEqual(groupTurns(null), []);
});

test("segmentIndexForOffset works on turns: inside, in a gap, before and after", () => {
  const turns = groupTurns([seg(1000, 2000, "a", "甲"), seg(9000, 10000, "b", "乙")]);
  assert.equal(segmentIndexForOffset(turns, 1500), 0);
  assert.equal(segmentIndexForOffset(turns, 5000), 0);
  assert.equal(segmentIndexForOffset(turns, 0), 0);
  assert.equal(segmentIndexForOffset(turns, 9500), 1);
  assert.equal(segmentIndexForOffset(turns, 99999), 1);
});

test("punctuate mode joins one speaker's sentences with punctuation and never merges unknown speakers", () => {
  const turns = groupTurns(
    [seg(0, 1000, "a", "测试一下"), seg(1000, 2000, "a", "有没有新的？"), seg(2000, 3000, "a", "好的"), seg(3000, 4000, "b", "对")],
    { punctuate: true },
  );
  assert.deepEqual(
    turns.map((turn) => [turn.speaker_id, turn.text]),
    [
      ["a", "测试一下，有没有新的？好的"],
      ["b", "对"],
    ],
  );
  const unknown = groupTurns([seg(0, 1000, null, "甲"), seg(1000, 2000, null, "乙")], { punctuate: true });
  assert.equal(unknown.length, 2);
});

test("a long speaker turn is not split at 10 seconds in punctuate mode", () => {
  const turns = groupTurns(
    [seg(0, 4000, "a", "一"), seg(4000, 8000, "a", "二"), seg(8000, 12000, "a", "三"), seg(12000, 16000, "a", "四")],
    { punctuate: true },
  );
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, "一，二，三，四");
});
