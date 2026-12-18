// Pure folding of finalized live sentences into per-speaker lines (<= 10 s each).

import assert from "node:assert/strict";
import test from "node:test";

import { LIVE_LINE_MAX_MS, addLiveSentence, joinSentences } from "../../../web/cloud/live-lines.mjs";

const A = { speaker_key: "live-1", speaker_label: "发言人A", speaker_suspect: false };
const B = { speaker_key: "live-2", speaker_label: "发言人B", speaker_suspect: false };
const s = (start_ms, text, who) => ({ start_ms, text, ...(who || {}) });

test("a speaker change starts a new line", () => {
  const lines = [];
  addLiveSentence(lines, s(0, "你好", A));
  addLiveSentence(lines, s(1000, "好的", B));
  addLiveSentence(lines, s(2000, "再说", A));
  assert.deepEqual(
    lines.map((line) => [line.start_ms, line.speaker_label, line.text]),
    [
      [0, "发言人A", "你好"],
      [1000, "发言人B", "好的"],
      [2000, "发言人A", "再说"],
    ],
  );
});

test("the same speaker is folded into one line until it spans 10 seconds", () => {
  assert.equal(LIVE_LINE_MAX_MS, 10000);
  const lines = [];
  const r1 = addLiveSentence(lines, s(0, "第一句", A));
  const r2 = addLiveSentence(lines, s(4000, "第二句", A));
  const r3 = addLiveSentence(lines, s(9000, "第三句", A));
  const r4 = addLiveSentence(lines, s(10000, "第四句", A));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, "第一句，第二句，第三句");
  assert.equal(lines[1].start_ms, 10000);
  assert.deepEqual([r1.merged, r2.merged, r3.merged, r4.merged], [false, true, true, false]);
  assert.equal(r2.line, lines[0]);
});

test("sentences without speaker info never fold together", () => {
  const lines = [];
  addLiveSentence(lines, s(0, "一"));
  addLiveSentence(lines, s(1000, "二"));
  assert.equal(lines.length, 2);
});

test("a suspect flag sticks to the line", () => {
  const lines = [];
  addLiveSentence(lines, s(0, "一", { ...A, speaker_suspect: true }));
  addLiveSentence(lines, s(1000, "二", A));
  assert.equal(lines[0].speaker_suspect, true);
});

test("joinSentences keeps existing punctuation and spaces Latin runs", () => {
  assert.equal(joinSentences("你好。", "再见"), "你好。再见");
  assert.equal(joinSentences("怎么样？", "好"), "怎么样？好");
  assert.equal(joinSentences("你好", "再见"), "你好，再见");
  assert.equal(joinSentences("先看 pull id", "是唯一的"), "先看 pull id，是唯一的");
  assert.equal(joinSentences("see you.", "ok then"), "see you. ok then");
  assert.equal(joinSentences("hello", "world"), "hello, world");
  assert.equal(joinSentences("", "单句"), "单句");
});
