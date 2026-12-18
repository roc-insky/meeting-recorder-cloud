// Pure folding of finalized live sentences into display lines: one line per
// stretch of a single speaker, a line spans at most LIVE_LINE_MAX_MS.

export const LIVE_LINE_MAX_MS = 10000;

const TERMINAL = /[，。！？；：、,.!?;:…~”’）)\]」』】》]$/;
const LATIN_END = /[A-Za-z0-9]$/;
const LATIN_START = /^[A-Za-z0-9]/;

// Join two recognized sentences of one speaker, adding punctuation only where
// the recognizer left none: CJK gets "，", Latin gets ", " / a plain space.
export function joinSentences(left, right) {
  const a = typeof left === "string" ? left.trim() : "";
  const b = typeof right === "string" ? right.trim() : "";
  if (!a) return b;
  if (!b) return a;
  const latinBoth = /[A-Za-z0-9.!?;:,]$/.test(a) && LATIN_START.test(b);
  if (TERMINAL.test(a)) return latinBoth ? a + " " + b : a + b;
  return LATIN_END.test(a) && LATIN_START.test(b) ? a + ", " + b : a + "，" + b;
}

// Add one sentence ({start_ms, text, speaker_key?, speaker_label?, speaker_suspect?})
// to `lines` (mutated). Returns { line, merged }: the line it ended up in and
// whether it was folded into an existing one.
export function addLiveSentence(lines, sentence) {
  const key = sentence.speaker_key || null;
  const last = lines[lines.length - 1];
  if (
    last &&
    key !== null &&
    last.speaker_key === key &&
    sentence.start_ms - last.start_ms < LIVE_LINE_MAX_MS
  ) {
    last.text = joinSentences(last.text, sentence.text);
    if (sentence.speaker_suspect) last.speaker_suspect = true;
    return { line: last, merged: true };
  }
  const line = {
    start_ms: sentence.start_ms,
    text: sentence.text,
    speaker_key: key,
    speaker_label: sentence.speaker_label || null,
    speaker_suspect: Boolean(sentence.speaker_suspect),
  };
  lines.push(line);
  return { line, merged: false };
}
