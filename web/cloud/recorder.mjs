// 浏览器录音面板：点击“开始录音”→ 浏览器请求麦克风授权 → getUserMedia 采集 →
// MediaRecorder 分片 → IndexedDB 缓冲 → 带租约上传到 /api/cloud/uploads。
// 勾选“实时转写”时，同一路麦克风音频另走 AudioWorklet → 16 kHz PCM → 部署声明的 live 路径。
//
// 所有动态文本都通过 textContent 写入 DOM；面板只汇报真实状态，不编造转写结果。

import { ChunkBuffer } from "./buffer.mjs";
import { RecordingSession } from "./recording.mjs";
import { UploadPump, createHttpTransport } from "./upload.mjs";
import { createCloudSession } from "./session.mjs";
import { addLiveSentence } from "./live-lines.mjs";

const LEASE_HEADER = "X-Capture-Lease";
const HEARTBEAT_MS = 40000;
const SNAPSHOT_MS = 1000;
const LIVE_RATE = 16000;
// 每 400ms 交一次音频：句末定稿后最多再等一拍就能拿到文字，比 1s 更跟手。
const LIVE_FLUSH_MS = 400;
const DEFAULT_LIVE_PATH = "/api/dev-live";
const CAPABILITIES_PATH = "/api/cloud/capabilities";

const ERROR_TEXT = Object.freeze({
  NotAllowedError: "浏览器没有授予麦克风权限。请在地址栏的站点设置里允许麦克风后重试。",
  SecurityError: "浏览器出于安全限制拒绝了麦克风（需要 https 或 127.0.0.1/localhost）。",
  NotFoundError: "没有找到可用的麦克风设备。",
  NotReadableError: "麦克风被其他程序占用或无法读取。",
  capture_in_progress: "该账号已有一场录音在进行（可能在另一个页面），请先结束它。",
  csrf_missing: "登录状态已失效，请刷新页面重新登录。",
});

function el(doc, tag, props = {}) {
  const node = doc.createElement(tag);
  if (props.className) node.className = props.className;
  if (props.text !== undefined) node.textContent = props.text;
  for (const [key, value] of Object.entries(props.attrs || {})) node.setAttribute(key, value);
  return node;
}

// 一条定稿：li 里放可点击的按钮（点击把时间写进右侧标注）。
// 注意按钮必须真正 append 到 li 里；el() 只认 className/text/attrs，不处理 children。
export function buildLiveItem(doc, text, startMs, speaker = null) {
  // 按钮是两列网格（时间 | 文本）：文字必须拆成两个子元素，
  // 否则整段文字成为唯一的网格项，被挤进 44px 的时间列里竖成一条细线。
  // 两个子元素之间保留一个空格文本节点（网格不渲染它），textContent 仍是 "[00:06] 句子"。
  const button = el(doc, "button", {
    className: "recorder-live-item",
    attrs: {
      type: "button",
      "data-testid": "recorder-live-item",
      "data-start-ms": String(startMs),
      "aria-pressed": "false",
      title: "点击把这句的会议时间填入右侧标注",
    },
  });
  const label = speaker && speaker.label ? speaker.label : "";
  button.append(
    el(doc, "span", { className: "recorder-live-time", text: "[" + clock(startMs / 1000) + "]" }),
    doc.createTextNode(" "),
  );
  const body = el(doc, "span", { className: "recorder-live-body" });
  if (label) {
    body.append(
      el(doc, "span", {
        className: "recorder-live-speaker",
        text: "[" + label + (speaker.suspect ? "·疑似" : "") + "]",
      }),
      doc.createTextNode(": "),
    );
  }
  body.append(el(doc, "span", { className: "recorder-live-text", text }));
  button.append(body);
  const li = el(doc, "li");
  li.append(button);
  return li;
}

function pad(value) {
  return String(value).padStart(2, "0");
}

function defaultTitle(now = new Date()) {
  return (
    "会议 " + now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate()) +
    " " + pad(now.getHours()) + ":" + pad(now.getMinutes())
  );
}

function clock(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  return (h ? pad(h) + ":" : "") + pad(m) + ":" + pad(s);
}

export function describeError(error) {
  if (!error) return "未知错误";
  const key = error.code || error.name;
  if (ERROR_TEXT[key]) return ERROR_TEXT[key];
  if (error.status && error.message) return "服务器拒绝了请求：" + error.message;
  return error.message || String(error);
}

// 把 Float32（任意采样率）线性累积下采样为 16 kHz Int16。
export class Downsampler {
  constructor(inputRate, outputRate = LIVE_RATE) {
    this.ratio = inputRate / outputRate;
    this.carry = new Float32Array(0);
    this.position = 0;
  }

  push(input) {
    const merged = new Float32Array(this.carry.length + input.length);
    merged.set(this.carry, 0);
    merged.set(input, this.carry.length);
    const out = [];
    let pos = this.position;
    while (pos + this.ratio <= merged.length) {
      const from = Math.floor(pos);
      const to = Math.max(from + 1, Math.floor(pos + this.ratio));
      let sum = 0;
      for (let i = from; i < to; i += 1) sum += merged[i];
      const mean = sum / (to - from);
      out.push(Math.max(-1, Math.min(1, mean)));
      pos += this.ratio;
    }
    const keepFrom = Math.floor(pos);
    this.carry = merged.slice(keepFrom);
    this.position = pos - keepFrom;
    const pcm = new Int16Array(out.length);
    for (let i = 0; i < out.length; i += 1) {
      pcm[i] = out[i] < 0 ? Math.round(out[i] * 32768) : Math.round(out[i] * 32767);
    }
    return pcm;
  }
}

export function mountRecorder(root, options = {}) {
  if (!root) throw new TypeError("root element is required");
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const client = options.client || createCloudSession();
  const onMeeting = options.onMeeting || (() => {});
  const onFinished = options.onFinished || (() => {});
  const onSessionExpired = options.onSessionExpired || (() => {});

  // -- DOM ------------------------------------------------------------------
  root.replaceChildren();
  const heading = el(doc, "h2", { className: "recorder-heading", text: "浏览器录音", attrs: { id: "recorder-heading" } });
  const titleInput = el(doc, "input", {
    className: "recorder-title",
    attrs: { type: "text", maxlength: "200", "aria-label": "会议标题", "data-testid": "recorder-title" },
  });
  titleInput.value = defaultTitle();
  const toggle = el(doc, "button", {
    className: "recorder-button",
    text: "开始录音",
    attrs: { type: "button", "data-testid": "recorder-toggle" },
  });
  const liveLabel = el(doc, "label", { className: "recorder-live" });
  // The control stays out of sight until the deployment says it can serve
  // live transcription; a disabled checkbox that looks available is worse
  // than no checkbox at all.
  liveLabel.hidden = true;
  const liveBox = el(doc, "input", {
    attrs: { type: "checkbox", "data-testid": "recorder-live", disabled: "" },
  });
  liveLabel.append(liveBox, el(doc, "span", { text: "实时转写" }));
  const controls = el(doc, "div", { className: "recorder-controls" });
  controls.append(titleInput, liveLabel, toggle);
  const liveHint = el(doc, "p", {
    className: "recorder-note recorder-live-unavailable",
    attrs: { "data-testid": "recorder-live-unavailable" },
  });
  liveHint.hidden = true;
  const status = el(doc, "p", {
    className: "recorder-status",
    text: "点击“开始录音”后，浏览器会请求麦克风授权。",
    attrs: { role: "status", "aria-live": "polite", "data-testid": "recorder-status" },
  });
  const note = el(doc, "p", { className: "recorder-note", attrs: { "data-testid": "recorder-live-note" } });
  const liveList = el(doc, "ol", { className: "recorder-live-list", attrs: { "data-testid": "recorder-live-list", "aria-label": "实时转写" } });
  // 录音控件留在左栏；实时文本单独成卡，由工作台放进中栏（文字稿上方）。
  const section = el(doc, "section", {
    className: "recorder-panel",
    attrs: { "aria-labelledby": "recorder-heading", "data-testid": "recorder-panel" },
  });
  section.append(heading, controls, liveHint, status);
  const liveCard = el(doc, "section", {
    className: "recorder-live-card",
    attrs: { "data-testid": "recorder-live-card", "aria-labelledby": "recorder-live-heading" },
  });
  liveCard.hidden = true;
  liveCard.append(
    el(doc, "h2", {
      className: "recorder-live-heading",
      text: "本次实时转写",
      attrs: { id: "recorder-live-heading" },
    }),
    note,
    liveList,
  );
  root.append(section, liveCard);

  // -- runtime state --------------------------------------------------------
  let current = null; // 进行中的录音上下文
  let busy = false;
  let liveSupported = false;
  let liveFailed = false;
  let livePath = DEFAULT_LIVE_PATH;
  const sleep = (ms) => new Promise((resolve) => win.setTimeout(resolve, ms));

  function setStatus(text, tone = "") {
    status.textContent = text;
    status.dataset.tone = tone;
  }

  function setRunning(running) {
    toggle.textContent = running ? "结束录音" : "开始录音";
    toggle.classList.toggle("is-recording", running);
    titleInput.disabled = running;
    liveBox.disabled = running || !liveSupported;
  }

  // 边说边出的临时文本：始终只保留一条，随识别结果原地更新；整句定稿时自动消失。
  let livePartialLi = null;
  let liveFinalStartMs = -1; // 最近一条定稿的起点：更早的迟到草稿直接丢弃
  let liveFinals = []; // 本场已定稿的句子 {start_ms, text}：结束录音后随会议一起保存
  let liveLines = []; // 中栏卡片里显示的行：同一个人连续说话合并成一行，单行最长 10 秒
  let liveLastLi = null; // 最后一行对应的 li：同一个人接着说时原地更新
  let liveSavedCount = 0; // 已经成功存到云端的句子数；后面又多出句子才需要再存一次
  let liveSaveFailure = ""; // 保存失败的说明：收尾阶段改写说明行时不能把它盖掉

  function setLivePartial(text, startMs, speaker) {
    if (!livePartialLi) {
      livePartialLi = el(doc, "li", { className: "recorder-live-pending" });
      liveList.append(livePartialLi);
    }
    livePartialLi.textContent = "… " + text;
    livePartialLi.dataset.startMs = String(startMs);
    livePartialLi.scrollIntoView?.({ block: "nearest" });
  }

  function clearLivePartial() {
    if (livePartialLi) livePartialLi.remove();
    livePartialLi = null;
  }

  function addLiveText(items) {
    let added = false;
    for (const item of items || []) {
      if (!item || typeof item.text !== "string" || !item.text) continue;
      const seconds = Number(item.start_s);
      const startMs = Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : 0;
      if (item.partial) {
        // 定稿先到时，草稿线程还可能把它已经转完的那句补回来：不能再盖住定稿。
        if (startMs <= liveFinalStartMs) continue;
        setLivePartial(item.text, startMs);
        continue;
      }
      clearLivePartial();
      liveFinalStartMs = Math.max(liveFinalStartMs, startMs);
      const sentence = { start_ms: startMs, text: item.text };
      if (typeof item.speaker_id === "string" && item.speaker_id && typeof item.speaker_label === "string" && item.speaker_label) {
        // 声纹给出的说话人：保存时随句子一起上传，会后稿/历史记录里按人展示。
        sentence.speaker_key = item.speaker_id.slice(0, 64);
        sentence.speaker_label = item.speaker_label.slice(0, 200);
        if (item.speaker_suspect === true) sentence.speaker_suspect = true;
      }
      liveFinals.push(sentence);
      const { line, merged } = addLiveSentence(liveLines, sentence);
      const li = buildLiveItem(doc, line.text, line.start_ms, line.speaker_label ? { label: line.speaker_label, suspect: line.speaker_suspect } : null);
      if (merged && liveLastLi) liveLastLi.replaceWith(li);
      else liveList.append(li);
      liveLastLi = li;
      added = true;
    }
    if (added) liveList.lastElementChild?.scrollIntoView?.({ block: "nearest" });
  }

  function emitSnapshot(ctx) {
    ctx.rec
      .snapshot()
      .then((snapshot) => {
        win.dispatchEvent(
          new win.CustomEvent("workbench:recording", {
            detail: { ...snapshot, activeMeetingId: ctx.meetingId },
          }),
        );
      })
      .catch(() => {});
  }

  // -- live transcription ---------------------------------------------------
  async function startLive(stream) {
    const created = await client.request(livePath, { method: "POST" });
    const live = {
      id: created.id,
      pending: [],
      pendingSamples: 0,
      inflight: null,
      timer: null,
      closed: false,
      context: null,
      node: null,
      source: null,
      sink: null,
      modelState: created.model_state,
    };
    const AudioContextCtor = win.AudioContext || win.webkitAudioContext;
    let context;
    try {
      context = new AudioContextCtor({ sampleRate: LIVE_RATE });
    } catch {
      context = new AudioContextCtor();
    }
    await context.audioWorklet.addModule(new URL("./pcm-worklet.js", import.meta.url).toString());
    if (context.state === "suspended") await context.resume();
    const resampler = new Downsampler(context.sampleRate, LIVE_RATE);
    const source = context.createMediaStreamSource(stream);
    const node = new win.AudioWorkletNode(context, "pcm-tap", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
    const sink = context.createGain();
    sink.gain.value = 0;
    node.port.onmessage = (event) => {
      if (live.closed) return;
      const pcm = resampler.push(event.data);
      if (pcm.length) {
        live.pending.push(pcm);
        live.pendingSamples += pcm.length;
      }
    };
    source.connect(node);
    node.connect(sink);
    sink.connect(context.destination);
    Object.assign(live, { context, node, source, sink });

    live.send = async () => {
      if (live.inflight) return live.inflight;
      if (live.pendingSamples === 0 && !live.poll) return null;
      const merged = new Int16Array(live.pendingSamples);
      let at = 0;
      for (const part of live.pending) {
        merged.set(part, at);
        at += part.length;
      }
      live.pending = [];
      live.pendingSamples = 0;
      live.inflight = client
        .request(livePath + "/" + live.id + "/pcm", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: merged })
        .then((result) => {
          live.modelState = result.model_state;
          // 这一拍有文字就继续追着取，别等下一块音频才把刚识别好的句子带回来。
          live.poll = Boolean(result.texts && result.texts.length);
          addLiveText(result.texts);
          updateLiveNote(live);
        })
        .catch((error) => {
          live.poll = false;
          live.error = error;
          note.textContent = "实时转写出错，录音不受影响：" + describeError(error);
        })
        .finally(() => {
          live.inflight = null;
        });
      return live.inflight;
    };
    live.timer = win.setInterval(() => {
      void live.send();
    }, LIVE_FLUSH_MS);
    updateLiveNote(live);
    return live;
  }

  function updateLiveNote(live) {
    if (live.error) return;
    if (live.modelState === "failed") {
      note.textContent = "实时转写模型加载失败，录音仍会完整保存。";
      return;
    }
    note.textContent =
      live.modelState === "ready"
        ? "实时转写已就绪（结束录音后，文字会随会议保存到云端）。"
        : "实时转写模型加载中，首次约需 1 分钟，期间说的话会在加载完成后依次转写。";
  }

  async function finishLive(live) {
    if (!live) return;
    live.closed = true;
    win.clearInterval(live.timer);
    try {
      live.node.port.onmessage = null;
      live.source.disconnect();
      live.node.disconnect();
      await live.context.close();
    } catch {
      // 音频图已关闭。
    }
    try {
      if (live.inflight) await live.inflight;
      const merged = new Int16Array(live.pendingSamples);
      let at = 0;
      for (const part of live.pending) {
        merged.set(part, at);
        at += part.length;
      }
      if (merged.length) {
        const sent = await client.request(livePath + "/" + live.id + "/pcm", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: merged });
        addLiveText(sent.texts);
      }
      note.textContent = "正在完成最后几句的转写…";
      const done = await client.request(livePath + "/" + live.id + "/finish", { method: "POST" });
      addLiveText(done.texts);
      clearLivePartial();
      note.textContent =
        liveSaveFailure || "实时转写已结束（文字将随会议保存，之后在历史记录里可查看）。";
    } catch (error) {
      note.textContent = "实时转写收尾失败：" + describeError(error);
    }
  }

  // -- start / stop ---------------------------------------------------------
  // 登录过期：先把已切好的分片封存，再把页面交回登录门（不丢已录内容）。
  async function expireSession() {
    const ctx = current;
    if (!ctx) {
      onSessionExpired();
      return;
    }
    current = null;
    toggle.disabled = true;
    setStatus("登录已过期，正在保存已录制的音频…", "warning");
    try {
      await ctx.rec.stop();
    } catch {
      // 已尽量让上传队列把已切分片交出去。
    }
    await cleanup(ctx, { release: true });
    await finishLive(ctx.live);
    setRunning(false);
    toggle.disabled = false;
    setStatus("登录已过期，音频已尽量保存；请重新登录后继续。", "warning");
    onSessionExpired();
  }

  async function start() {
    const title = titleInput.value.trim();
    if (!title) {
      setStatus("请先填写会议标题。", "error");
      titleInput.focus();
      return;
    }
    // 先确认登录：未登录不得弹麦克风授权、不得创建会议或租约。
    setStatus("正在检查登录状态…", "info");
    let session;
    try {
      session = await client.request("/api/cloud/auth/session");
    } catch (error) {
      if (error && error.status === 401) {
        await expireSession();
        return;
      }
      setStatus("无法开始录音：" + describeError(error), "error");
      return;
    }
    if (!session || !session.user_id) {
      await expireSession();
      return;
    }
    setStatus("正在请求麦克风授权…请在浏览器弹窗中选择“允许”。", "info");
    const mediaDevices = win.navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
      setStatus(ERROR_TEXT.SecurityError, "error");
      return;
    }
    // 先弹出授权：没有麦克风就不创建会议、不占用租约。
    let stream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true, video: false });
    } catch (error) {
      setStatus(describeError(error), "error");
      return;
    }
    const ctx = { stream, meetingId: null, leaseToken: null, uploadId: null, rec: null, live: null, heartbeat: null, snapshotTimer: null, startedAt: Date.now() };
    liveList.replaceChildren();
    clearLivePartial();
    liveFinalStartMs = -1;
    liveFinals = [];
    liveLines = [];
    liveLastLi = null;
    liveSavedCount = 0;
    liveSaveFailure = "";
    note.textContent = "";
    liveCard.hidden = !liveBox.checked;
    try {
      const userId = session.user_id;
      const meeting = await client.request("/api/cloud/meetings", { method: "POST", body: { title, mode: "mic" } });
      ctx.meetingId = meeting.id;
      const lease = await client.request("/api/cloud/capture-lease", { method: "POST", body: { meeting_id: meeting.id } });
      ctx.leaseToken = lease.lease_token;
      const leased = {
        ...client,
        request(path, init = {}) {
          if (typeof path === "string" && path.includes("/api/cloud/uploads")) {
            const headers = new Headers(init.headers || {});
            headers.set(LEASE_HEADER, ctx.leaseToken);
            return client.request(path, { ...init, headers });
          }
          return client.request(path, init);
        },
      };
      const upload = await leased.request("/api/cloud/uploads", { method: "POST", body: { meeting_id: meeting.id } });
      ctx.uploadId = upload.id;
      ctx.leased = leased;

      const buffer = await ChunkBuffer.open();
      const pump = new UploadPump({ buffer, transport: createHttpTransport({ session: leased }) });
      const epochId = (win.crypto && win.crypto.randomUUID ? win.crypto.randomUUID() : "epoch-" + Date.now());
      const anchorMs = win.performance.now();
      const startedAt = new Date().toISOString();
      let wrapped = false;
      const mediaProxy = {
        getUserMedia: async (constraints) => {
          if (!wrapped) {
            wrapped = true;
            return stream;
          }
          return mediaDevices.getUserMedia(constraints);
        },
      };
      const rec = new RecordingSession({
        userId,
        uploadId: upload.id,
        mode: "mic",
        epoch: { id: epochId, offsetMs: 0, anchorMs },
        mediaDevices: mediaProxy,
        buffer,
        pump,
        onState: () => emitSnapshot(ctx),
      });
      ctx.rec = rec;
      await rec.start();
      const specs = rec.handle.specs();
      const trackSettings = stream.getAudioTracks()[0]?.getSettings?.() || {};
      await leased.request("/api/cloud/uploads/" + encodeURIComponent(upload.id) + "/epochs", {
        method: "POST",
        body: {
          id: epochId,
          offset_ms: 0,
          uncertainty_ms: 50,
          started_at: startedAt,
          tracks: specs.map((spec) => ({
            id: spec.id,
            source: spec.source,
            codec: spec.codec,
            sample_rate: spec.sample_rate || trackSettings.sampleRate || 48000,
          })),
        },
      });
      ctx.heartbeat = win.setInterval(() => {
        client
          .request("/api/cloud/capture-lease/heartbeat", { method: "POST", body: { lease_token: ctx.leaseToken } })
          .catch((error) => {
            if (error && error.status === 401) void expireSession();
          });
      }, HEARTBEAT_MS);
      if (liveBox.checked && liveSupported) {
        try {
          ctx.live = await startLive(stream);
        } catch (error) {
          note.textContent = "实时转写不可用，只录音：" + describeError(error);
        }
      }
    } catch (error) {
      await cleanup(ctx, { release: true });
      setStatus("无法开始录音：" + describeError(error), "error");
      return;
    }
    current = ctx;
    setRunning(true);
    ctx.snapshotTimer = win.setInterval(() => {
      emitSnapshot(ctx);
      setStatus("正在录音 " + clock((Date.now() - ctx.startedAt) / 1000) + " · 音频由浏览器采集并分片上传", "recording");
    }, SNAPSHOT_MS);
    setStatus("正在录音 00:00 · 音频由浏览器采集并分片上传", "recording");
    emitSnapshot(ctx);
    onMeeting(ctx.meetingId);
  }

  async function cleanup(ctx, { release }) {
    win.clearInterval(ctx.heartbeat);
    win.clearInterval(ctx.snapshotTimer);
    for (const track of ctx.stream?.getTracks?.() || []) {
      try {
        track.stop();
      } catch {
        // 已结束。
      }
    }
    if (release && ctx.leaseToken) {
      try {
        await client.request("/api/cloud/capture-lease/release", { method: "POST", body: { lease_token: ctx.leaseToken } });
      } catch {
        // 封存时服务器已释放租约。
      }
    }
  }

  // 录音时的实时转写定稿句：存成这场会议的一份文字稿，历史记录里点开仍能看到。
  // 封存后先存一次已听到的句子（不等实时转写收尾，收尾可能很慢甚至被刷新页面打断），
  // 收尾又多出句子时再存一次；服务端对同一份录音的实时稿是原地覆盖。
  // 保存失败不影响音频与会后转写，只在说明行里如实提示（收尾时不会被盖掉）。
  async function saveLiveTranscript(meetingId, inputVersion, finals) {
    if (!finals.length || finals.length === liveSavedCount) return false;
    const base = "/api/cloud/meetings/" + encodeURIComponent(meetingId);
    try {
      await client.request(base + "/transcripts/live", {
        method: "POST",
        body: { input_version: inputVersion, segments: finals },
      });
    } catch (error) {
      if (error && error.status === 401) return false;
      // 409：这份录音已经有文字稿（例如会后转写先到），不必再存。
      if (!error || error.status !== 409) {
        liveSaveFailure = "音频已保存，但实时转写文字没有保存：" + describeError(error);
        note.textContent = liveSaveFailure;
      }
      return false;
    }
    liveSavedCount = finals.length;
    liveSaveFailure = "";
    win.dispatchEvent(new win.CustomEvent("workbench:refresh"));
    return true;
  }

  // 停止后：把收尾阶段多出的句子补存，再入队会后转写并轮询；出稿就刷新中栏。
  async function finishAfterSeal(meetingId, inputVersion, finals) {
    await saveLiveTranscript(meetingId, inputVersion, finals);
    await watchTranscript(meetingId, inputVersion);
  }

  // 停止后：入队一次会后转写，然后轮询文字稿；出稿就刷新中栏。
  async function watchTranscript(meetingId, inputVersion) {
    const base = "/api/cloud/meetings/" + encodeURIComponent(meetingId);
    try {
      await client.request(base + "/tasks/final", {
        method: "POST",
        body: { input_version: inputVersion, force: false },
      });
    } catch (error) {
      if (error && error.status === 401) return;
      if (!error || error.status !== 409) {
        setStatus("音频已保存，但排队转写失败：" + describeError(error), "warning");
        return;
      }
    }
    setStatus("音频已保存，正在转写…", "info");
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      await sleep(3000);
      let versions;
      try {
        versions = await client.request(base + "/transcripts");
      } catch (error) {
        if (error && error.status === 401) return;
        continue;
      }
      // 实时转写草稿（warnings 含 live_transcript）不算会后文字稿，继续等真正的稿。
      const ready = Array.isArray(versions)
        ? versions.find(
            (version) =>
              version &&
              Array.isArray(version.segments) &&
              version.segments.length &&
              !(Array.isArray(version.warnings) && version.warnings.includes("live_transcript")),
          )
        : null;
      if (ready) {
        setStatus("会后文字稿已生成，已显示在中间一栏。", "success");
        win.dispatchEvent(new win.CustomEvent("workbench:refresh"));
        return;
      }
    }
    setStatus("音频已保存；转写尚未完成，稍后刷新页面查看。", "warning");
  }

  async function stop() {
    const ctx = current;
    if (!ctx) return;
    current = null;
    setStatus("正在结束录音并上传最后的分片…", "info");
    toggle.disabled = true;
    let result = null;
    let failure = null;
    try {
      result = await ctx.rec.stop();
    } catch (error) {
      failure = error;
    }
    // 封存成功时服务器已释放租约；仅在没封存成功时才主动释放，避免多余的 409。
    await cleanup(ctx, { release: !(result && result.seal) });
    const sealed = result && result.seal;
    // 先把已经听到的句子存下来，再等实时转写收尾：收尾最长可能要等一两分钟，
    // 期间页面若被刷新，只存在内存里的句子就永远丢了。
    if (sealed && sealed.status === "complete" && Number.isInteger(sealed.input_version)) {
      await saveLiveTranscript(ctx.meetingId, sealed.input_version, liveFinals.slice());
    }
    await finishLive(ctx.live);
    emitSnapshot(ctx);
    if (failure) {
      setStatus("结束录音时出错：" + describeError(failure), "error");
    } else if (sealed) {
      setStatus(
        sealed.status === "complete"
          ? "录音已结束，音频已完整保存到云端。"
          : "录音已结束，但音频有缺口（已如实标注）。",
        sealed.status === "complete" ? "success" : "warning",
      );
      if (sealed.status === "complete" && Number.isInteger(sealed.input_version)) {
        void finishAfterSeal(ctx.meetingId, sealed.input_version, liveFinals.slice());
      }
    } else {
      setStatus("录音已结束，但封存失败；已缓存的音频会在重新登录后继续上传。", "warning");
    }
    setRunning(false);
    toggle.disabled = false;
    onFinished(ctx.meetingId);
  }

  toggle.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    try {
      if (current) await stop();
      else await start();
    } finally {
      busy = false;
    }
  });

  // 左栏录音状态条自带的"停止录音"按钮会走 workbench 的确认对话框，确认后派发该事件；
  // 之前生产页面没有任何监听者，按钮点了等于没反应。
  win.addEventListener("workbench:stop-recording", () => {
    if (busy || !current) return;
    busy = true;
    void (async () => {
      try {
        await stop();
      } finally {
        busy = false;
      }
    })();
  });

  win.addEventListener("beforeunload", (event) => {
    // busy 覆盖整个开始/结束过程：结束录音后还在收尾转写、保存文字的这段时间离开页面也会丢内容。
    if (!current && !busy) return undefined;
    event.preventDefault();
    event.returnValue = "";
    return "";
  });

  async function loadCapabilities() {
    try {
      const capabilities = await client.request(CAPABILITIES_PATH);
      const candidate = capabilities && capabilities.live_path;
      if (
        typeof candidate === "string" &&
        candidate.startsWith("/api/") &&
        !candidate.includes("..")
      ) {
        livePath = candidate;
      }
      liveFailed = Boolean(capabilities && capabilities.live_state === "failed");
      liveSupported = Boolean(
        capabilities && capabilities.live_transcription === true,
      );
    } catch {
      liveSupported = false;
      liveFailed = false;
    }
    if (liveFailed) liveSupported = false;
    liveBox.disabled = Boolean(current) || !liveSupported;
    liveLabel.hidden = !liveSupported;
    if (liveSupported) {
      liveHint.textContent = "";
      liveHint.hidden = true;
    } else {
      liveBox.checked = false;
      liveHint.textContent = liveFailed
        ? "实时转写模型未能加载，录音仍会完整保存。"
        : "当前部署未启用实时转写，录音仍会完整保存。";
      liveHint.hidden = false;
    }
  }

  void loadCapabilities();

  return { panel: section, liveCard, isRecording: () => Boolean(current) };
}
