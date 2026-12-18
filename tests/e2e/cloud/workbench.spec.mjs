// Task 12B: cloud transcript + annotation workbench, in a real browser.
//
// Every network call is mocked at the browser network boundary (page.route).
// No demo data lives in web/cloud/index.html, and no real microphone, audio
// device, model, or backend is involved. The audio payload is a generated
// silent WAV buffer; it is not a real recording.
//
// Screenshots go to test-results only (testInfo.outputPath).

import { expect, test } from "@playwright/test";

const ORIGIN = "http://127.0.0.1:" + (process.env.CLOUD_TEST_PORT ?? "43119");
const CSRF_TOKEN = "test-csrf-token";
const WORKBENCH = "/web/cloud/index.html?meeting=m1";

function makeMeeting(overrides = {}) {
  return {
    id: "m1",
    title: "产品评审",
    mode: "dual",
    generation: 3,
    current_transcript_id: "t2",
    deleted_at: null,
    ...overrides,
  };
}

function makeTranscript(overrides = {}) {
  return {
    id: "t2",
    meeting_id: "m1",
    status: "complete",
    empty: false,
    warnings: [],
    speakers: [
      { id: "spk1", label: "主持人", suspect: false },
      { id: "spk2", label: "发言人 2", suspect: true },
    ],
    segments: [
      {
        id: "s1",
        start_ms: 0,
        end_ms: 1200,
        text: "大家好，我们开始。",
        speaker_id: "spk1",
        track_id: "mic",
      },
      {
        id: "s2",
        start_ms: 1000,
        end_ms: 2400,
        text: "先看预算。",
        speaker_id: "spk2",
        track_id: "system",
      },
    ],
    ...overrides,
  };
}

// 5 seconds of silence, 16 kHz mono 16-bit PCM. Generated locally.
function silentWav(seconds = 5) {
  const sampleRate = 16000;
  const samples = sampleRate * seconds;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  return wav;
}

function meetingFromPath(path) {
  const prefix = "/api/cloud/meetings/";
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length);
  const slash = rest.indexOf("/");
  return slash === -1 ? decodeURIComponent(rest) : decodeURIComponent(rest.slice(0, slash));
}

async function mockApi(page, options = {}) {
  const meetings = options.meetings ?? [makeMeeting(), makeMeeting({ id: "m2", title: "周会复盘", mode: "mic" })];
  const transcripts = options.transcripts ?? {
    m1: [makeTranscript(), makeTranscript({ id: "t1", status: "completed_with_warnings", segments: [makeTranscript().segments[0]] })],
    m2: [makeTranscript({ id: "t3", meeting_id: "m2", segments: [makeTranscript().segments[0]] })],
  };
  const state = {
    sessionStatus: options.sessionStatus ?? 200,
    sessionDelayMs: options.sessionDelayMs ?? 0,
    authMethod: options.authMethod ?? { provider: "fake_test", email_required: true },
    capabilities: options.capabilities ?? { live_transcription: false },
    liveRequests: 0,
    passwordStatus: options.passwordStatus ?? 401,
    passwordRequests: [],
    meetingsStatus: options.meetingsStatus ?? 200,
    meetings: meetings.map((meeting) => ({ ...meeting })),
    transcripts,
    annotations: (options.annotations ?? [
      { id: "a1", meeting_id: "m1", offset_ms: 5000, kind: "highlight", text: "重点：预算" },
    ]).map((annotation) => ({ ...annotation })),
    annotationRequests: [],
    annotationStatus: options.annotationStatus ?? 201,
    failMeetingId: options.failMeetingId ?? null,
    audioRequests: 0,
    listRequests: 0,
    sessionRequests: 0,
    renameRequests: [],
    deleteRequests: [],
    nextAnnotationId: 1,
  };

  const json = (route, body, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  // The live endpoint lives outside /api/cloud. Count every attempt so a
  // regression that re-enables the development-only call fails loudly.
  await page.route(/\/api\/dev-live(?:\/.*)?$/, async (route) => {
    state.liveRequests += 1;
    await route.fulfill({ status: 404, contentType: "application/json", body: '{"code":"not_found"}' });
  });

  await page.route("**/api/cloud/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();

    if (path === "/api/cloud/auth/method") {
      await json(route, state.authMethod);
      return;
    }

    if (path === "/api/cloud/capabilities") {
      await json(route, state.capabilities);
      return;
    }

    if (path === "/api/cloud/auth/password" && method === "POST") {
      state.passwordRequests.push(JSON.parse(request.postData() ?? "{}"));
      if (state.passwordStatus === 200) {
        await json(route, {
          user_id: "user-1234567890",
          csrf_token: CSRF_TOKEN,
          expires_at: "2030-01-01T00:00:00Z",
          username: "alice",
          display_name: "Alice",
          role: "member",
          next: "/web/cloud/index.html",
        });
        return;
      }
      await json(
        route,
        { code: state.passwordStatus === 429 ? "rate_limited" : "login_failed" },
        state.passwordStatus,
      );
      return;
    }

    if (path === "/api/cloud/auth/session") {
      state.sessionRequests += 1;
      if (state.sessionDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.sessionDelayMs));
      }
      if (state.sessionStatus !== 200) {
        await json(route, { code: "session_expired" }, state.sessionStatus);
        return;
      }
      await json(route, {
        user_id: "user-1234567890",
        csrf_token: CSRF_TOKEN,
        expires_at: "2030-01-01T00:00:00Z",
      });
      return;
    }

    if (path === "/api/cloud/meetings") {
      state.listRequests += 1;
      if (state.meetingsStatus !== 200) {
        await json(route, { code: "internal_error" }, state.meetingsStatus);
        return;
      }
      await json(route, { items: state.meetings, next_cursor: null });
      return;
    }

    const meetingId = meetingFromPath(path);
    if (!meetingId) {
      await json(route, { code: "not_found" }, 404);
      return;
    }
    const meeting = state.meetings.find((item) => item.id === meetingId);
    if (!meeting) {
      await json(route, { code: "not_found" }, 404);
      return;
    }

    const meetingPath = "/api/cloud/meetings/" + encodeURIComponent(meetingId);
    if (method === "PATCH" && path === meetingPath) {
      if (request.headers()["x-csrf-token"] !== CSRF_TOKEN) {
        await json(route, { code: "csrf_failed" }, 403);
        return;
      }
      const payload = JSON.parse(request.postData() ?? "{}");
      const title = String(payload.title ?? "").trim();
      if (title.length < 1 || title.length > 200) {
        await json(route, { code: "invalid_title" }, 400);
        return;
      }
      meeting.title = title;
      state.renameRequests.push({ id: meetingId, title });
      await json(route, meeting);
      return;
    }

    if (method === "DELETE" && path === meetingPath) {
      if (request.headers()["x-csrf-token"] !== CSRF_TOKEN) {
        await json(route, { code: "csrf_failed" }, 403);
        return;
      }
      state.deleteRequests.push(meetingId);
      state.meetings = state.meetings.filter((item) => item.id !== meetingId);
      delete state.transcripts[meetingId];
      state.annotations = state.annotations.filter((annotation) => annotation.meeting_id !== meetingId);
      await route.fulfill({ status: 204, body: "" });
      return;
    }

    if (path.endsWith("/audio") && method === "GET") {
      state.audioRequests += 1;
      const wav = silentWav(5);
      const total = wav.length;
      const range = request.headers()["range"];
      if (range && range.startsWith("bytes=")) {
        const parts = range.slice(6).split("-");
        const start = Number(parts[0] || 0);
        const end = parts[1] ? Math.min(Number(parts[1]), total - 1) : total - 1;
        const chunk = wav.subarray(start, end + 1);
        await route.fulfill({
          status: 206,
          contentType: "audio/wav",
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Range": "bytes " + start + "-" + end + "/" + total,
            "Content-Length": String(chunk.length),
          },
          body: chunk,
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "audio/wav",
        headers: { "Accept-Ranges": "bytes", "Content-Length": String(total) },
        body: wav,
      });
      return;
    }

    if (path.endsWith("/annotations")) {
      if (method === "POST") {
        if (request.headers()["x-csrf-token"] !== CSRF_TOKEN) {
          await json(route, { code: "csrf_failed" }, 403);
          return;
        }
        const payload = JSON.parse(request.postData() ?? "{}");
        state.annotationRequests.push(payload);
        if (state.annotationStatus !== 201) {
          await json(route, { code: "invalid_annotation" }, state.annotationStatus);
          return;
        }
        const created = {
          id: "a-new-" + state.nextAnnotationId,
          meeting_id: meetingId,
          kind: payload.kind,
          offset_ms: payload.offset_ms,
          text: payload.text,
        };
        state.nextAnnotationId += 1;
        state.annotations.push(created);
        await json(route, created, 201);
        return;
      }
      await json(route, state.annotations.filter((annotation) => annotation.meeting_id === meetingId));
      return;
    }

    if (path.endsWith("/transcripts") && method === "GET") {
      await json(route, state.transcripts[meetingId] ?? []);
      return;
    }

    if (method === "GET") {
      if (meetingId === state.failMeetingId) {
        await json(route, { code: "internal_error" }, 500);
        return;
      }
      await json(route, meeting);
      return;
    }

    await json(route, { code: "not_found" }, 404);
  });

  return state;
}

test.beforeEach(async ({ context }) => {
  await context.addCookies([{ name: "cloud_csrf", value: CSRF_TOKEN, url: ORIGIN }]);
});

async function openWorkbench(page) {
  await page.goto(WORKBENCH);
  await expect(page.getByTestId("workbench")).toBeVisible();
}

test("renders the three-column workbench with versioned transcript", async ({ page }) => {
  await mockApi(page);
  await openWorkbench(page);

  await expect(page.getByTestId("transcript-panel")).toBeVisible();
  await expect(page.getByTestId("annotations-panel")).toBeVisible();
  await expect(page.getByTestId("history-panel")).toBeVisible();
  await expect(page.getByTestId("transcript-version")).toHaveText("t2");
  await expect(page.getByTestId("transcript-status")).toHaveText("最终稿");
  await expect(page.getByTestId("transcript-segment")).toHaveCount(2);
  await expect(page.getByTestId("annotation-item")).toHaveCount(1);
  await expect(page.getByTestId("history-item")).toHaveCount(2);
  await expect(page.getByTestId("history-item").first()).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("audio-player")).toHaveAttribute("src", "/api/cloud/meetings/m1/audio");
});

test("fits a 320px viewport without horizontal overflow", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await mockApi(page);
  await openWorkbench(page);
  await expect(page.getByTestId("transcript-segment")).toHaveCount(2);

  const metrics = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const offenders = [];
    for (const node of document.querySelectorAll("body *")) {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && (rect.right > width + 1 || rect.left < -1)) {
        offenders.push(
          (node.getAttribute("data-testid") || node.tagName) + ":" + Math.round(rect.left) + "-" + Math.round(rect.right),
        );
      }
    }
    const timestamp = document.querySelector('[data-testid="segment-seek"]');
    return {
      width,
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      offenders: offenders.slice(0, 10),
      timestamp: timestamp
        ? { clientWidth: timestamp.clientWidth, scrollWidth: timestamp.scrollWidth }
        : null,
    };
  });

  expect(metrics.width).toBe(320);
  expect(metrics.scrollWidth).toBeLessThanOrEqual(321);
  expect(metrics.bodyScrollWidth).toBeLessThanOrEqual(321);
  expect(metrics.offenders).toEqual([]);
  expect(metrics.timestamp).not.toBeNull();
  expect(metrics.timestamp.scrollWidth).toBeLessThanOrEqual(metrics.timestamp.clientWidth + 1);

  await page.getByTestId("history-panel").scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("workbench-320.png"), fullPage: true });
});

test("fits the 375, 390, 768, 1280 and 1440 breakpoints", async ({ page }, testInfo) => {
  await mockApi(page);
  await openWorkbench(page);

  for (const width of [375, 390, 768, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByTestId("transcript-segment")).toHaveCount(2);
    const metrics = await page.evaluate(() => {
      const width = document.documentElement.clientWidth;
      const offenders = [];
      for (const node of document.querySelectorAll("body *")) {
        const rect = node.getBoundingClientRect();
        if (rect.width > 0 && (rect.right > width + 1 || rect.left < -1)) {
          offenders.push(node.getAttribute("data-testid") || node.tagName);
        }
      }
      return { width, scrollWidth: document.documentElement.scrollWidth, offenders };
    });
    expect(metrics.width).toBe(width);
    expect(metrics.scrollWidth).toBeLessThanOrEqual(width + 1);
    expect(metrics.offenders).toEqual([]);
    await expect(page.getByTestId("recording-strip")).toBeVisible();
    await expect(page.getByTestId("transcript-panel")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("workbench-" + width + ".png"), fullPage: true });
  }
});

test("renders untrusted transcript and annotation text as inert text", async ({ page }) => {
  const payload = "<img src=x onerror=window.__xss=1><script>window.__xss=2<\/script>";
  await mockApi(page, {
    meetings: [makeMeeting()],
    transcripts: {
      m1: [
        makeTranscript({
          segments: [
            {
              id: "s1",
              start_ms: 0,
              end_ms: 1200,
              text: payload,
              speaker_id: "spk1",
              track_id: "mic",
            },
          ],
        }),
      ],
    },
    annotations: [{ id: "a1", meeting_id: "m1", offset_ms: 0, kind: "note", text: payload }],
  });
  await openWorkbench(page);

  await expect(page.getByTestId("transcript-segment")).toHaveCount(1);
  const text = await page.getByTestId("transcript-segment").locator(".segment-text").textContent();
  expect(text).toBe(payload);
  await expect(page.getByTestId("annotation-item").locator(".annotation-text")).toHaveText(payload);

  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  expect(await page.locator("img").count()).toBe(0);
  // 两段静态脚本：head 里的主题防闪脚本 + 页面 module；注入内容不得新增。
  expect(await page.locator("script").count()).toBe(2);
});

test("history selection changes the viewed transcript but not the active recording", async ({ page }) => {
  const state = await mockApi(page);
  await openWorkbench(page);

  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("workbench:recording", {
        detail: {
          userId: "u1",
          uploadId: "up1",
          mode: "dual",
          captureRunning: true,
          activeMeetingId: "m1",
          capture: { state: "recording", startedAt: 1 },
          upload: {
            state: "uploading",
            pendingBytes: 4096,
            ackedChunks: 3,
            lastAck: { contiguousMs: 12000 },
          },
          processing: { state: "running" },
          tracks: [
            { id: "mic", source: "mic", readyState: "live" },
            { id: "system", source: "system", readyState: "live" },
          ],
        },
      }),
    );
  });

  await expect(page.getByTestId("capture-state")).toContainText("正在录音");
  await expect(page.getByTestId("capture-state")).toContainText("产品评审");
  await expect(page.getByTestId("saved-position")).toHaveText("已连续保存到 00:12.000");
  await expect(page.getByTestId("source-mic")).toHaveAttribute("data-source-state", "录音中");
  await expect(page.getByTestId("source-system")).toHaveAttribute("data-source-state", "录音中");
  await expect(page.getByTestId("playback-blocked")).toBeVisible();
  await expect(page.getByTestId("audio-player")).toHaveAttribute("aria-disabled", "true");

  await page.getByTestId("history-item").nth(1).click();

  await expect(page.getByTestId("transcript-panel").getByRole("heading", { level: 2 })).toHaveText("周会复盘");
  await expect(page.getByTestId("history-banner")).toContainText("产品评审");
  await expect(page.getByTestId("history-banner")).toContainText("不是实时稿");
  await expect(page.getByTestId("playback-caution")).toBeVisible();
  await expect(page.getByTestId("audio-player")).toHaveAttribute("src", "/api/cloud/meetings/m2/audio");

  await expect(page.getByTestId("capture-state")).toContainText("正在录音");
  await expect(page.getByTestId("stop-recording")).toBeVisible();

  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("workbench:recording", {
        detail: {
          captureRunning: true,
          activeMeetingId: "m1",
          capture: { state: "recording" },
          upload: { state: "uploading", lastAck: { contiguousMs: 12000 } },
          tracks: [
            { id: "mic", source: "mic", readyState: "live" },
            { id: "system", source: "system", readyState: "ended" },
          ],
        },
      }),
    );
  });
  await expect(page.getByTestId("source-mic")).toHaveAttribute("data-source-state", "录音中");
  await expect(page.getByTestId("source-system")).toHaveAttribute("data-source-state", "已停止");
  expect(state.meetings.length).toBe(2);
});

test("history actions appear on hover and focus, and edit saves the new title", async ({ page }) => {
  const state = await mockApi(page);
  await openWorkbench(page);

  const row = page.getByTestId("history-row").first();
  const actions = row.getByTestId("history-actions");
  await expect(actions).toHaveCSS("opacity", "0");

  await row.getByTestId("history-item").focus();
  await expect(actions).toHaveCSS("opacity", "1");

  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await expect(actions).toHaveCSS("opacity", "0");
  await row.hover();
  await expect(actions).toHaveCSS("opacity", "1");

  page.once("dialog", async (dialog) => {
    expect(dialog.type()).toBe("prompt");
    expect(dialog.message()).toBe("修改会议标题");
    await dialog.accept("预算复盘");
  });
  await row.getByTestId("history-edit").click();

  await expect(row.locator(".history-title")).toHaveText("预算复盘");
  await expect(page.getByTestId("transcript-panel").getByRole("heading", { level: 2 })).toHaveText("预算复盘");
  await expect(page.getByTestId("history-item").first()).toHaveAttribute("aria-current", "true");
  expect(state.renameRequests).toEqual([{ id: "m1", title: "预算复盘" }]);
});

test("history actions float over the title instead of reserving width", async ({ page }, testInfo) => {
  const longTitle = "第三季度预算复盘与下一年度资源规划评审会议";
  await mockApi(page, { meetings: [makeMeeting({ title: longTitle }), makeMeeting({ id: "m2", title: "周会复盘", mode: "mic" })] });
  await openWorkbench(page);

  const row = page.getByTestId("history-row").first();
  const title = row.locator(".history-title");
  const actions = row.getByTestId("history-actions");
  await row.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  await expect(title).toHaveCSS("padding-right", "0px");

  const titleBox = await title.boundingBox();
  const itemBox = await row.getByTestId("history-item").boundingBox();
  const actionsBox = await actions.boundingBox();
  // 标题几乎占满条目内容宽度（不再为按钮预留 ~92px）。
  expect(titleBox.width).toBeGreaterThan(itemBox.width - 24);
  // 按钮悬浮在标题右端之上，而不是把标题挤窄。
  expect(actionsBox.x).toBeLessThan(titleBox.x + titleBox.width);

  await page.getByTestId("workbench-rail").screenshot({ path: testInfo.outputPath("history-hover.png") });
});

test("deleting the current meeting confirms, switches to the next one, and updates the URL", async ({ page }) => {
  const state = await mockApi(page);
  await openWorkbench(page);

  const row = page.getByTestId("history-row").first();
  await row.hover();
  page.once("dialog", async (dialog) => {
    expect(dialog.type()).toBe("confirm");
    expect(dialog.message()).toContain("产品评审");
    await dialog.accept();
  });
  await row.getByTestId("history-delete").click();

  await expect(page.getByTestId("history-item")).toHaveCount(1);
  await expect(page.getByTestId("transcript-panel").getByRole("heading", { level: 2 })).toHaveText("周会复盘");
  await expect(page.getByTestId("audio-player")).toHaveAttribute("src", "/api/cloud/meetings/m2/audio");
  await expect(page).toHaveURL(/[?&]meeting=m2(?:&|$)/);
  expect(state.deleteRequests).toEqual(["m1"]);
});

test("deleting the only meeting returns to the empty state and drops the URL meeting", async ({ page }) => {
  const state = await mockApi(page, {
    meetings: [makeMeeting()],
    transcripts: { m1: [makeTranscript()] },
  });
  await openWorkbench(page);

  const row = page.getByTestId("history-row").first();
  await row.hover();
  page.once("dialog", (dialog) => dialog.accept());
  await row.getByTestId("history-delete").click();

  await expect(page.getByTestId("empty-state")).toBeVisible();
  await expect(page.getByTestId("history-item")).toHaveCount(0);
  await expect(page.getByTestId("transcript-panel")).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]meeting=/);
  expect(state.deleteRequests).toEqual(["m1"]);
});

test("the delete action is disabled for the meeting that is recording", async ({ page }) => {
  await mockApi(page);
  await openWorkbench(page);
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("workbench:recording", {
        detail: {
          captureRunning: true,
          activeMeetingId: "m1",
          capture: { state: "recording" },
          tracks: [{ id: "mic", source: "mic", readyState: "live" }],
        },
      }),
    );
  });

  const row = page.getByTestId("history-row").first();
  await expect(row.getByTestId("history-delete")).toBeDisabled();
  await expect(row.getByTestId("history-delete")).toHaveAttribute("title", "录音进行中，不能删除");
  await expect(page.getByTestId("history-row").nth(1).getByTestId("history-delete")).toBeEnabled();
});

test("live transcription stays out of sight when the deployment cannot serve it", async ({ page }) => {
  const state = await mockApi(page);
  await openWorkbench(page);

  await expect(page.getByTestId("recorder-live")).toBeHidden();
  await expect(page.getByTestId("recorder-live-unavailable")).toBeVisible();
  await expect(page.getByTestId("recorder-live-unavailable")).toHaveText(
    "当前部署未启用实时转写，录音仍会完整保存。",
  );
  expect(state.liveRequests).toBe(0);
});

test("live transcription appears only when the deployment advertises it", async ({ page }) => {
  const state = await mockApi(page, { capabilities: { live_transcription: true } });
  await openWorkbench(page);

  await expect(page.getByTestId("recorder-live")).toBeVisible();
  await expect(page.getByTestId("recorder-live")).toBeEnabled();
  await expect(page.getByTestId("recorder-live-unavailable")).toBeHidden();
  expect(state.liveRequests).toBe(0);
});

test("a failed live model is reported without breaking recording", async ({ page }) => {
  await mockApi(page, {
    capabilities: {
      live_transcription: true,
      live_path: "/api/cloud/live",
      live_state: "failed",
    },
  });
  await openWorkbench(page);

  await expect(page.getByTestId("recorder-live")).toBeHidden();
  await expect(page.getByTestId("recorder-live-unavailable")).toBeVisible();
  await expect(page.getByTestId("recorder-live-unavailable")).toHaveText(
    "实时转写模型未能加载，录音仍会完整保存。",
  );
});

test("a finalized live line keeps its text inside the clickable button", async ({ page }) => {
  await page.goto("/tests/browser/cloud/fixture.html");
  const built = await page.evaluate(async () => {
    const mod = await import("/web/cloud/recorder.mjs");
    const li = mod.buildLiveItem(document, "实时句子", 6500);
    return { html: li.outerHTML, button: li.querySelector("button")?.textContent ?? null };
  });
  // 曾经把 { children: [button] } 传给 el()，li 建出来是空的：定稿整句都不显示。
  expect(built.button).toBe("[00:06] 实时句子");
  expect(built.html).toContain('data-testid="recorder-live-item"');
  expect(built.html).toContain('data-start-ms="6500"');
});

test("a finalized live line lays out time and text side by side, not as a one-column strip", async ({ page }) => {
  await mockApi(page, { transcripts: { m1: [makeTranscript({ id: "t2", status: "complete", warnings: ["live_transcript"], speakers: [] })], m2: [] } });
  await openWorkbench(page);
  const long = "在书里我也给出了找到自己的安全区的可行建议，怎么找到AI时代的经贷完怎么搞副业怎么";
  const box = await page.evaluate(async (text) => {
    const mod = await import("/web/cloud/recorder.mjs");
    const card = document.querySelector('[data-testid="recorder-live-card"]');
    const list = document.querySelector('[data-testid="recorder-live-list"]');
    card.hidden = false;
    list.replaceChildren(mod.buildLiveItem(document, text, 11000));
    const button = list.querySelector("button");
    const time = button.querySelector(".recorder-live-time").getBoundingClientRect();
    const body = button.querySelector(".recorder-live-text").getBoundingClientRect();
    return { button: button.getBoundingClientRect().width, time: time.width, body: body.width, bodyHeight: body.height };
  }, long);
  expect(box.body).toBeGreaterThan(box.time * 3);
  expect(box.bodyHeight).toBeLessThan(120);
});

test("the live transcript card is gone once the post-meeting transcript exists, but stays for a live draft", async ({ page }) => {
  await mockApi(page);
  await openWorkbench(page);
  await expect(page.getByTestId("transcript-segment").first()).toBeVisible();
  await expect(page.getByTestId("recorder-live-card")).toHaveCount(0);
  // 校正稿就在音频下方：音频条之后紧跟文字稿区域。
  const order = await page.evaluate(() => {
    const audio = document.querySelector('[data-testid="audio-player"]');
    const scroll = document.querySelector('[data-testid="transcript-scroll"]');
    return Boolean(audio.compareDocumentPosition(scroll) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
  expect(order).toBe(true);
});

test("a live draft keeps the live transcript card on top of the middle column", async ({ page }) => {
  await mockApi(page, { transcripts: { m1: [makeTranscript({ id: "t2", status: "complete", warnings: ["live_transcript"], speakers: [] })], m2: [] } });
  await openWorkbench(page);
  await expect(page.getByTestId("recorder-live-card")).toHaveCount(1);
});

test("clicking a live transcript line fills the annotation offset without seeking audio", async ({ page }) => {
  await mockApi(page, { transcripts: { m1: [makeTranscript({ id: "t2", status: "complete", warnings: ["live_transcript"], speakers: [] })], m2: [] } });
  await openWorkbench(page);
  await expect(page.getByTestId("annotation-offset")).toBeVisible();

  await page.evaluate(() => {
    const card = document.querySelector('[data-testid="recorder-live-card"]');
    const list = document.querySelector('[data-testid="recorder-live-list"]');
    card.hidden = false;
    list.replaceChildren();
    for (const startMs of [6500, 7200]) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "recorder-live-item";
      item.dataset.testid = "recorder-live-item";
      item.dataset.startMs = String(startMs);
      item.setAttribute("aria-pressed", "false");
      item.textContent = "[" + Math.floor(startMs / 1000) + "s] 实时句子";
      const row = document.createElement("li");
      row.append(item);
      list.append(row);
    }
  });

  const items = page.getByTestId("recorder-live-item");
  await items.first().click();

  await expect(page.getByTestId("annotation-offset")).toHaveValue("6500");
  await expect(items.first()).toHaveAttribute("aria-pressed", "true");
  await expect(items.first()).toHaveClass(/is-selected/);
  await expect(items.nth(1)).toHaveAttribute("aria-pressed", "false");
  expect(await page.evaluate(() => document.querySelector('[data-testid="audio-player"]').currentTime)).toBe(0);

  await items.nth(1).click();
  await expect(page.getByTestId("annotation-offset")).toHaveValue("7200");
  await expect(items.first()).toHaveAttribute("aria-pressed", "false");
  await expect(items.first()).not.toHaveClass(/is-selected/);
  await expect(items.nth(1)).toHaveAttribute("aria-pressed", "true");
});

test("manual scroll does not follow the tail until asked", async ({ page }) => {
  const segments = Array.from({ length: 40 }, (_, index) => ({
    id: "s" + index,
    start_ms: index * 2000,
    end_ms: index * 2000 + 1800,
    text: "第 " + (index + 1) + " 段：这一段足够长，用来撑出可滚动的文字稿区域。",
    speaker_id: index % 2 === 0 ? "spk1" : "spk2",
    track_id: "mic",
  }));
  await page.setViewportSize({ width: 375, height: 600 });
  await mockApi(page, {
    transcripts: {
      m1: [makeTranscript({ segments })],
      m2: [makeTranscript({ id: "t3", meeting_id: "m2", segments: [segments[0]] })],
    },
  });
  await openWorkbench(page);

  const scroller = page.getByTestId("transcript-scroll");
  const geometry = await scroller.evaluate((node) => {
    node.scrollTop = 200;
    node.dispatchEvent(new Event("scroll"));
    return { height: node.scrollHeight, clientHeight: node.clientHeight, top: node.scrollTop };
  });
  expect(geometry.height).toBeGreaterThan(geometry.clientHeight);
  await expect(page.getByTestId("back-to-latest")).toBeVisible();

  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("workbench:recording", {
        detail: {
          captureRunning: true,
          activeMeetingId: "m1",
          capture: { state: "recording" },
          upload: { state: "uploading", lastAck: { contiguousMs: 12000 } },
          tracks: [{ id: "mic", source: "mic", readyState: "live" }],
        },
      }),
    );
  });
  await expect(page.getByTestId("source-mic")).toHaveAttribute("data-source-state", "录音中");
  const topAfter = await page.getByTestId("transcript-scroll").evaluate((node) => node.scrollTop);
  expect(Math.abs(topAfter - geometry.top)).toBeLessThanOrEqual(2);

  await page.getByTestId("back-to-latest").click();
  await expect(page.getByTestId("back-to-latest")).toBeHidden();
  const atTail = await page.getByTestId("transcript-scroll").evaluate((node) => {
    const remaining = node.scrollHeight - node.scrollTop - node.clientHeight;
    return remaining;
  });
  expect(atTail).toBeLessThanOrEqual(24);
});

test("a failed history switch shows an error instead of stale transcript", async ({ page }) => {
  await mockApi(page, { failMeetingId: "m2" });
  await openWorkbench(page);

  await expect(page.getByTestId("transcript-version")).toHaveText("t2");
  await page.getByTestId("history-item").nth(1).click();

  await expect(page.getByTestId("error-state")).toBeVisible();
  await expect(page.getByTestId("error-state")).toContainText("无法加载工作台");
  await expect(page.getByTestId("transcript-panel")).toHaveCount(0);
  await expect(page.getByTestId("history-banner")).toHaveCount(0);
});

test("seeking from a transcript segment sets audio time and annotation offset", async ({ page }) => {
  await mockApi(page);
  await openWorkbench(page);

  await page.getByTestId("segment-seek").nth(1).click();
  await expect(page.getByTestId("audio-player")).toHaveAttribute("data-requested-offset-ms", "1000");
  await expect.poll(async () =>
    page.evaluate(() => {
      const audio = document.querySelector('[data-testid="audio-player"]');
      return audio ? audio.currentTime : -1;
    }),
  ).toBeGreaterThan(0.85);
  await expect(page.getByTestId("annotation-offset")).toHaveValue("1000");
});

test("annotation POST carries CSRF and body, appears once, no optimistic insert", async ({ page }) => {
  const state = await mockApi(page);
  await openWorkbench(page);

  await expect(page.getByTestId("annotation-item")).toHaveCount(1);
  await expect(page.getByTestId("annotations-version")).toContainText("t2");

  await page.getByTestId("annotation-kind").selectOption("comment");
  await page.getByTestId("annotation-offset").fill("2500");
  await page.getByTestId("annotation-text").fill("补充：排期再确认");
  await expect(page.getByTestId("annotation-item")).toHaveCount(1);

  await page.getByTestId("annotation-save").click();

  await expect(page.getByTestId("annotation-status")).toHaveText("标注已保存");
  await expect(page.getByTestId("annotation-item")).toHaveCount(2);
  await expect(page.getByTestId("annotation-list").getByTestId("annotation-item").first()).toContainText("补充：排期再确认");
  await expect(page.getByTestId("annotation-item").first()).toHaveAttribute("data-offset-ms", "2500");
  await expect(page.getByTestId("annotation-text")).toHaveValue("");

  expect(state.annotationRequests).toEqual([
    { kind: "comment", offset_ms: 2500, text: "补充：排期再确认" },
  ]);

  const headers = await page.evaluate(async () => {
    const response = await fetch("/api/cloud/meetings/m1/annotations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "note", offset_ms: 1, text: "header probe" }),
    });
    return response.status;
  });
  // The probe above lacks the CSRF header on purpose: the mock must reject it.
  expect(headers).toBe(403);
});

test("annotation form rejects invalid input without a network call", async ({ page }) => {
  const state = await mockApi(page);
  await openWorkbench(page);

  await page.getByTestId("annotation-offset").fill("-5");
  await page.getByTestId("annotation-text").fill("时间非法");
  await page.getByTestId("annotation-save").click();
  await expect(page.getByTestId("annotation-error")).toContainText("不小于 0");

  await page.getByTestId("annotation-offset").fill("10");
  await page.getByTestId("annotation-text").fill("   ");
  await page.getByTestId("annotation-save").click();
  await expect(page.getByTestId("annotation-error")).toContainText("1–2000");

  expect(state.annotationRequests).toEqual([]);
});

test("saved annotations sit below the annotation form", async ({ page }) => {
  await mockApi(page);
  await openWorkbench(page);
  await expect(page.getByTestId("annotations-panel")).toBeVisible();

  const order = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="annotations-panel"]');
    const form = panel.querySelector('[data-testid="annotation-form"]');
    const list = panel.querySelector('[data-testid="annotation-list"]');
    return {
      items: document.querySelectorAll('[data-testid="annotation-item"]').length,
      formBeforeList: Boolean(
        form && list && (form.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      ),
    };
  });
  expect(order.items).toBe(1);
  expect(order.formBeforeList).toBe(true);
});

test("the empty annotation hint also sits below the annotation form", async ({ page }) => {
  await mockApi(page, { annotations: [] });
  await openWorkbench(page);
  await expect(page.getByTestId("annotations-panel")).toBeVisible();

  const order = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="annotations-panel"]');
    const form = panel.querySelector('[data-testid="annotation-form"]');
    const empty = panel.querySelector('[data-testid="annotations-empty"]');
    return Boolean(
      form && empty && (form.compareDocumentPosition(empty) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    );
  });
  expect(order).toBe(true);
});

test("clicking an annotation scrolls the transcript to its segment without seeking audio", async ({ page }) => {
  const segments = Array.from({ length: 14 }, (_, index) => ({
    id: "s" + index,
    start_ms: index * 2000,
    end_ms: (index + 1) * 2000,
    text: "第 " + (index + 1) + " 段内容：这是一段足够长的文字，用来把文字稿撑高并验证滚动定位。",
    speaker_id: index % 2 === 0 ? "spk1" : "spk2",
    track_id: "mic",
  }));
  await mockApi(page, {
    transcripts: { m1: [makeTranscript({ segments })] },
    annotations: [{ id: "a1", meeting_id: "m1", offset_ms: 9000, kind: "highlight", text: "重点：预算" }],
  });
  await openWorkbench(page);

  const offsetBefore = await page.getByTestId("annotation-offset").inputValue();
  const audioBefore = await page.evaluate(() => {
    const audio = document.querySelector('[data-testid="audio-player"]');
    return { requested: audio.getAttribute("data-requested-offset-ms"), current: audio.currentTime };
  });

  await page.getByTestId("annotation-item").click();

  const located = page.locator('[data-testid="transcript-segment"][data-start-ms="8000"]');
  await expect(located).toHaveClass(/is-located/);
  await expect(page.getByTestId("back-to-latest")).toBeVisible();

  const scroller = await page.getByTestId("transcript-scroll").boundingBox();
  const segment = await located.boundingBox();
  expect(segment.y).toBeGreaterThanOrEqual(scroller.y - 1);
  expect(segment.y + 24).toBeLessThanOrEqual(scroller.y + scroller.height + 1);

  const audioAfter = await page.evaluate(() => {
    const audio = document.querySelector('[data-testid="audio-player"]');
    return { requested: audio.getAttribute("data-requested-offset-ms"), current: audio.currentTime };
  });
  expect(audioAfter.requested).toBe(audioBefore.requested);
  expect(audioAfter.current).toBe(audioBefore.current);
  await expect(page.getByTestId("annotation-offset")).toHaveValue(offsetBefore);
});

test("a just-saved annotation also locates its transcript segment on click", async ({ page }) => {
  const segments = Array.from({ length: 14 }, (_, index) => ({
    id: "s" + index,
    start_ms: index * 2000,
    end_ms: (index + 1) * 2000,
    text: "第 " + (index + 1) + " 段内容：这是一段足够长的文字，用来把文字稿撑高并验证滚动定位。",
    speaker_id: index % 2 === 0 ? "spk1" : "spk2",
    track_id: "mic",
  }));
  await mockApi(page, { transcripts: { m1: [makeTranscript({ segments })] } });
  await openWorkbench(page);

  await page.getByTestId("annotation-kind").selectOption("note");
  await page.getByTestId("annotation-offset").fill("21000");
  await page.getByTestId("annotation-text").fill("刚保存的标注");
  await page.getByTestId("annotation-save").click();
  await expect(page.getByTestId("annotation-status")).toHaveText("标注已保存");

  await page.getByTestId("annotation-item").filter({ hasText: "刚保存的标注" }).click();
  await expect(page.locator('[data-testid="transcript-segment"][data-start-ms="20000"]')).toHaveClass(/is-located/);

  // The jump button inside the fresh item must seek the audio as well.
  await page.getByTestId("annotation-item").filter({ hasText: "刚保存的标注" }).getByTestId("annotation-seek").click();
  await expect(page.getByTestId("audio-player")).toHaveAttribute("data-requested-offset-ms", "21000");
});

test("switching meetings clears the located highlight and returns to latest", async ({ page }) => {
  const segments = Array.from({ length: 14 }, (_, index) => ({
    id: "s" + index,
    start_ms: index * 2000,
    end_ms: (index + 1) * 2000,
    text: "第 " + (index + 1) + " 段内容：这是一段足够长的文字，用来把文字稿撑高并验证滚动定位。",
    speaker_id: index % 2 === 0 ? "spk1" : "spk2",
    track_id: "mic",
  }));
  await mockApi(page, {
    meetings: [
      makeMeeting(),
      makeMeeting({ id: "m2", title: "周会复盘", mode: "mic", current_transcript_id: "t3" }),
    ],
    transcripts: {
      m1: [makeTranscript({ segments })],
      m2: [makeTranscript({ id: "t3", meeting_id: "m2", segments: [makeTranscript().segments[0]] })],
    },
    annotations: [{ id: "a1", meeting_id: "m1", offset_ms: 9000, kind: "highlight", text: "重点：预算" }],
  });
  await openWorkbench(page);

  await page.getByTestId("annotation-item").click();
  await expect(page.locator('[data-testid="transcript-segment"][data-start-ms="8000"]')).toHaveClass(/is-located/);
  await expect(page.getByTestId("back-to-latest")).toBeVisible();

  await page.getByTestId("history-item").nth(1).click();
  await expect(page.getByTestId("history-item").nth(1)).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("transcript-segment")).toHaveCount(1);
  await expect(page.locator('[data-testid="transcript-segment"].is-located')).toHaveCount(0);
  await expect(page.getByTestId("back-to-latest")).toBeHidden();
});

test("annotated transcript segments show a per-kind icon top-right and a per-kind tint", async ({ page }) => {
  await mockApi(page, {
    annotations: [
      { id: "n1", meeting_id: "m1", offset_ms: 500, kind: "note", text: "笔记A" },
      { id: "h1", meeting_id: "m1", offset_ms: 1500, kind: "highlight", text: "重点B" },
      { id: "c1", meeting_id: "m1", offset_ms: 1700, kind: "comment", text: "注释C" },
    ],
  });
  await openWorkbench(page);

  const first = page.locator('[data-testid="transcript-segment"][data-start-ms="0"]');
  const second = page.locator('[data-testid="transcript-segment"][data-start-ms="1000"]');
  await expect(first.getByTestId("segment-mark")).toHaveCount(1);
  await expect(first.getByTestId("segment-mark")).toHaveAttribute("data-kind", "note");
  await expect(second.getByTestId("segment-mark")).toHaveCount(2);
  await expect(second.getByTestId("segment-mark").nth(0)).toHaveAttribute("data-kind", "highlight");
  await expect(second.getByTestId("segment-mark").nth(1)).toHaveAttribute("data-kind", "comment");

  // Icons are inline SVG and differ per kind.
  const icons = await page.evaluate(() => {
    const out = {};
    for (const node of document.querySelectorAll('[data-testid="segment-mark"]')) {
      const svg = node.querySelector("svg");
      out[node.dataset.kind] = svg ? svg.innerHTML : null;
    }
    return out;
  });
  expect(icons.note).toBeTruthy();
  expect(new Set(Object.values(icons)).size).toBe(3);

  // Mark sits in the row's top-right corner.
  const rowBox = await second.boundingBox();
  const markBox = await second.getByTestId("segment-mark").last().boundingBox();
  expect(markBox.x + markBox.width).toBeGreaterThan(rowBox.x + rowBox.width - 16);
  expect(markBox.x + markBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
  expect(markBox.y).toBeLessThan(rowBox.y + 12);

  // Rows get kind-specific backgrounds; highlight wins over comment on a shared row.
  const bg = async (locator) => locator.evaluate((node) => getComputedStyle(node).backgroundColor);
  const noteBg = await bg(first);
  const highlightBg = await bg(second);
  expect(noteBg).not.toBe(highlightBg);
  await expect(second).toHaveAttribute("data-mark", "highlight");
  await expect(first).toHaveAttribute("data-mark", "note");
});

test("a segment without annotations has no marks and the plain background", async ({ page }) => {
  await mockApi(page, {
    annotations: [{ id: "n1", meeting_id: "m1", offset_ms: 500, kind: "note", text: "笔记A" }],
  });
  await openWorkbench(page);
  const second = page.locator('[data-testid="transcript-segment"][data-start-ms="1000"]');
  await expect(second.getByTestId("segment-mark")).toHaveCount(0);
  await expect(second).not.toHaveAttribute("data-mark", /.+/);
});

test("clicking a transcript mark focuses the matching annotation on the right", async ({ page }) => {
  await mockApi(page, {
    annotations: [
      { id: "n1", meeting_id: "m1", offset_ms: 500, kind: "note", text: "笔记A" },
      { id: "h1", meeting_id: "m1", offset_ms: 1500, kind: "highlight", text: "重点B" },
      { id: "c1", meeting_id: "m1", offset_ms: 1700, kind: "comment", text: "注释C" },
    ],
  });
  await openWorkbench(page);

  const second = page.locator('[data-testid="transcript-segment"][data-start-ms="1000"]');
  await second.locator('[data-testid="segment-mark"][data-kind="comment"]').click();
  const focusedAnnotation = page.locator('[data-testid="annotation-item"][data-annotation-id="c1"]');
  await expect(focusedAnnotation).toHaveClass(/is-focused/);
  await expect(page.locator('[data-testid="annotation-item"].is-focused')).toHaveCount(1);
  await expect(focusedAnnotation).toBeInViewport();
  await expect(focusedAnnotation).toHaveCSS("outline-width", "2px");
  await expect(focusedAnnotation).toHaveCSS("outline-style", "solid");
  const accentColor = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--accent)";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(focusedAnnotation).toHaveCSS("outline-color", accentColor);

  await second.locator('[data-testid="segment-mark"][data-kind="highlight"]').click();
  await expect(page.locator('[data-testid="annotation-item"][data-annotation-id="h1"]')).toHaveClass(/is-focused/);
  await expect(page.locator('[data-testid="annotation-item"].is-focused')).toHaveCount(1);
});

test("one speaker's consecutive segments render as a single conversation turn with marks", async ({ page }) => {
  const piece = (id, start, end, speaker, text) => ({
    id, start_ms: start, end_ms: end, text, speaker_id: speaker, track_id: "mic",
  });
  await mockApi(page, {
    transcripts: {
      m1: [
        makeTranscript({
          segments: [
            piece("a1", 0, 1500, "spk1", "大家好，"),
            piece("a2", 1600, 3000, "spk1", "我们先看预算，"),
            piece("a3", 3200, 4800, "spk1", "再看排期。"),
            piece("b1", 5000, 6000, "spk2", "同意。"),
            piece("a4", 6200, 7000, "spk1", "那就这样。"),
          ],
        }),
      ],
    },
    annotations: [{ id: "h1", meeting_id: "m1", offset_ms: 3500, kind: "highlight", text: "重点：排期" }],
  });
  await openWorkbench(page);

  const turns = page.getByTestId("transcript-segment");
  await expect(turns).toHaveCount(3);
  await expect(turns.nth(0).locator(".segment-text")).toHaveText("大家好，我们先看预算，再看排期。");
  await expect(turns.nth(0).locator(".speaker")).toHaveText("主持人");
  await expect(turns.nth(0).getByTestId("segment-seek")).toHaveText("00:00.000");
  await expect(turns.nth(0)).toHaveAttribute("data-segment-count", "3");
  await expect(turns.nth(1).locator(".speaker")).toHaveText("发言人 2");
  await expect(turns.nth(2).locator(".segment-text")).toHaveText("那就这样。");

  // The annotation sits inside the third piece of the first turn, so that turn carries it.
  await expect(turns.nth(0).getByTestId("segment-mark")).toHaveCount(1);
  await expect(turns.nth(0)).toHaveAttribute("data-mark", "highlight");
  await expect(turns.nth(1).getByTestId("segment-mark")).toHaveCount(0);

  // Both directions still work on a merged turn.
  await page.getByTestId("annotation-item").click();
  await expect(turns.nth(0)).toHaveClass(/is-located/);
  await turns.nth(0).getByTestId("segment-mark").click();
  await expect(page.locator('[data-testid="annotation-item"][data-annotation-id="h1"]')).toHaveClass(/is-focused/);
});

test("stop dialog closes on Escape and returns focus", async ({ page }) => {
  await mockApi(page);
  await openWorkbench(page);

  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("workbench:recording", {
        detail: { captureRunning: true, capture: { state: "recording" }, tracks: [] },
      }),
    );
  });

  const stop = page.getByTestId("stop-recording");
  await expect(stop).toBeVisible();
  await stop.click();

  const dialog = page.locator("#stop-dialog");
  await expect(dialog).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(stop).toBeFocused();
});

test("confirming stop dispatches the host stop event once", async ({ page }) => {
  await mockApi(page);
  await openWorkbench(page);
  await page.evaluate(() => {
    window.__stops = 0;
    window.addEventListener("workbench:stop-recording", () => {
      window.__stops += 1;
    });
    window.dispatchEvent(
      new CustomEvent("workbench:recording", {
        detail: { captureRunning: true, capture: { state: "recording" }, tracks: [] },
      }),
    );
  });

  await page.getByTestId("stop-recording").click();
  await page.getByTestId("stop-confirm").click();

  await expect(page.locator("#stop-dialog")).toBeHidden();
  expect(await page.evaluate(() => window.__stops)).toBe(1);
});

test("keyboard focus shows a visible focus ring", async ({ page }) => {
  await mockApi(page);
  await openWorkbench(page);
  // Wait for the loaded workbench so Tab walks the real focus order instead of
  // the pre-load shell and its repeated body wrap-around.
  await expect(page.getByTestId("transcript-segment")).toHaveCount(2);
  await expect(page.getByTestId("annotation-item")).toHaveCount(1);

  let reached = false;
  for (let index = 0; index < 160; index += 1) {
    await page.keyboard.press("Tab");
    reached = await page.evaluate(
      () => document.activeElement?.getAttribute("data-testid") === "segment-seek",
    );
    if (reached) break;
  }
  expect(reached).toBe(true);

  const ring = await page.evaluate(() => {
    const style = getComputedStyle(document.activeElement);
    return {
      style: style.outlineStyle,
      width: Number.parseFloat(style.outlineWidth),
      offset: Number.parseFloat(style.outlineOffset),
    };
  });
  expect(ring.style).toBe("solid");
  expect(ring.width).toBeGreaterThanOrEqual(2);
  expect(ring.offset).toBeGreaterThanOrEqual(2);
});

test("dark scheme and reduced motion are honoured", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await mockApi(page);
  await openWorkbench(page);
  await expect(page.getByTestId("transcript-segment")).toHaveCount(2);

  expect(
    await page.evaluate(() => window.matchMedia("(prefers-color-scheme: dark)").matches),
  ).toBe(true);
  expect(
    await page.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches),
  ).toBe(true);

  const colors = await page.evaluate(() => {
    const body = getComputedStyle(document.body);
    const button = getComputedStyle(document.querySelector(".btn--primary"));
    return {
      background: body.backgroundColor,
      text: body.color,
      transition: Number.parseFloat(button.transitionDuration),
    };
  });
  expect(colors.background).toBe("rgb(14, 20, 22)");
  expect(colors.text).toBe("rgb(232, 237, 234)");
  expect(colors.transition).toBeLessThan(0.05);

  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("workbench:recording", {
        detail: {
          captureRunning: true,
          activeMeetingId: "m1",
          capture: { state: "recording" },
          tracks: [],
        },
      }),
    );
  });
  await expect(page.getByTestId("stop-recording")).toBeVisible();
  const dangerContrast = await page.evaluate(() => {
    const button = document.querySelector('[data-testid="stop-recording"]');
    const style = getComputedStyle(button);
    const luminance = (value) => {
      const channels = value.match(/\d+/g).slice(0, 3).map(Number);
      const linear = (channel) => {
        const c = channel / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * linear(channels[0]) + 0.7152 * linear(channels[1]) + 0.0722 * linear(channels[2]);
    };
    const foreground = luminance(style.color);
    const background = luminance(style.backgroundColor);
    const lighter = Math.max(foreground, background);
    const darker = Math.min(foreground, background);
    return (lighter + 0.05) / (darker + 0.05);
  });
  expect(dangerContrast).toBeGreaterThanOrEqual(4.5);
});

test("expired session shows the login gate and no meeting content", async ({ page }) => {
  const state = await mockApi(page, { sessionStatus: 401 });
  await page.goto(WORKBENCH);

  await expect(page.getByTestId("login-gate")).toBeVisible();
  await expect(page.getByTestId("login-link")).toHaveAttribute("href", ORIGIN + "/api/cloud/auth/login");
  await expect(page.getByTestId("transcript-panel")).toHaveCount(0);
  await expect(page.getByTestId("audio-player")).toHaveCount(0);
  expect(state.listRequests).toBe(0);
  expect(state.audioRequests).toBe(0);
});

test("proxy deployment hides the email field on the login gate", async ({ page }) => {
  await mockApi(page, {
    sessionStatus: 401,
    authMethod: { provider: "proxy", email_required: false },
  });
  await page.goto(WORKBENCH);

  await expect(page.getByTestId("login-gate")).toBeVisible();
  await expect(page.getByTestId("login-email")).toBeHidden();
  await expect(page.getByTestId("login-gate")).toContainText("服务器访问口令");
  await expect(page.getByTestId("login-link")).toHaveAttribute(
    "href",
    ORIGIN + "/api/cloud/auth/login",
  );
});

test("member navigation stays hidden until the session is confirmed", async ({ page }) => {
  const state = await mockApi(page, { sessionDelayMs: 800 });
  await page.goto(WORKBENCH, { waitUntil: "domcontentloaded" });

  await expect(page.locator("html")).toHaveAttribute("data-auth", "guest");
  await expect(page.locator("body")).toHaveClass(/auth-guest/);
  await expect(page.locator(".app-nav")).toBeHidden();
  await expect(page.locator("#account")).toBeHidden();
  expect(state.sessionRequests).toBe(1);

  await expect(page.locator(".app-nav")).toBeVisible();
  await expect(page.locator("body")).not.toHaveClass(/auth-guest/);
});

test("password deployment renders an in-page credential form", async ({ page }) => {
  const state = await mockApi(page, {
    sessionStatus: 401,
    authMethod: { provider: "password", email_required: false, password_required: true },
    passwordStatus: 401,
  });
  await page.goto(WORKBENCH);

  await expect(page.getByTestId("login-gate")).toBeVisible();
  await expect(page.getByTestId("login-username")).toBeVisible();
  await expect(page.getByTestId("login-password")).toHaveAttribute("type", "password");
  await expect(page.getByTestId("login-email")).toHaveCount(0);
  await expect(page.getByTestId("login-link")).toHaveCount(0);

  await page.getByTestId("login-username").fill("alice");
  await page.getByTestId("login-password").fill("wrong-password");
  await page.getByTestId("login-submit").click();

  await expect(page.getByTestId("login-error")).toHaveText("用户名或密码不正确。");
  expect(state.passwordRequests).toEqual([
    { username: "alice", password: "wrong-password", next: "/web/cloud/index.html?meeting=m1" },
  ]);
});

test("list failure shows a retry affordance and recovers", async ({ page }) => {
  const state = await mockApi(page, { meetingsStatus: 500 });
  await page.goto(WORKBENCH);

  await expect(page.getByTestId("error-state")).toBeVisible();
  await expect(page.getByTestId("error-state")).toContainText("无法加载工作台");

  state.meetingsStatus = 200;
  await page.getByTestId("retry-load").click();
  await expect(page.getByTestId("workbench")).toBeVisible();
  await expect(page.getByTestId("transcript-version")).toHaveText("t2");
});

test("empty account shows an empty state and never requests audio", async ({ page }) => {
  const state = await mockApi(page, { meetings: [] });
  await page.goto("/web/cloud/index.html");

  await expect(page.getByTestId("empty-state")).toBeVisible();
  await expect(page.getByTestId("transcript-panel")).toHaveCount(0);
  expect(state.audioRequests).toBe(0);
});

test("transport spans the workbench outside the rail and reflects recording state once", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await mockApi(page);
  await openWorkbench(page);

  const geometry = await page.evaluate(() => {
    const strip = document.querySelector('[data-testid="recording-strip"]');
    const workbench = document.querySelector('[data-testid="workbench"]');
    const rail = document.querySelector('[data-testid="workbench-rail"]');
    const box = strip.getBoundingClientRect();
    return {
      parentIsWorkbench: strip.parentElement === workbench,
      inRail: rail.contains(strip),
      stripWidth: box.width,
      workbenchWidth: workbench.getBoundingClientRect().width,
    };
  });
  expect(geometry.parentIsWorkbench).toBe(true);
  expect(geometry.inRail).toBe(false);
  expect(geometry.stripWidth).toBeGreaterThanOrEqual(geometry.workbenchWidth - 2);
  await expect(page.getByTestId("recorder-title")).toHaveCSS("font-size", "16px");

  const recordingEvent = () => {
    window.dispatchEvent(new CustomEvent("workbench:recording", {
      detail: {
        captureRunning: true,
        activeMeetingId: "m1",
        capture: { state: "recording" },
        upload: { state: "uploading", lastAck: { contiguousMs: 12000 } },
        tracks: [{ id: "mic", source: "mic", readyState: "live" }],
      },
    }));
  };
  await page.evaluate(recordingEvent);
  await page.evaluate(recordingEvent);
  await expect(page.getByTestId("recording-strip")).toHaveAttribute("data-recording", "true");
  await expect(page.getByTestId("stop-recording")).toHaveCount(1);
  await expect(page.getByTestId("saved-position")).toHaveText("已连续保存到 00:12.000");
  await expect(page.locator('[data-testid="recording-strip"]')).toHaveCount(1);
  const stripPrecedesGrid = await page.evaluate(() => {
    const strip = document.querySelector('[data-testid="recording-strip"]');
    const grid = document.querySelector(".workbench-grid");
    return Boolean(strip.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
  expect(stripPrecedesGrid).toBe(true);

  const stop = page.getByTestId("stop-recording");
  const stopStyle = await page.evaluate(() => {
    const button = document.querySelector('[data-testid="stop-recording"]');
    const strip = document.querySelector('[data-testid="recording-strip"]');
    const label = document.querySelector(".recording-label");
    const style = getComputedStyle(button);
    return {
      background: style.backgroundColor,
      borderWidth: style.borderTopWidth,
      borderColor: style.borderTopColor,
      color: style.color,
      radius: style.borderTopLeftRadius,
      fontSize: style.fontSize,
      stripBorder: getComputedStyle(strip).borderTopColor,
      stripBackground: getComputedStyle(strip).backgroundColor,
      labelColor: getComputedStyle(label).color,
    };
  });
  expect(stopStyle.background).toBe("rgba(0, 0, 0, 0)");
  expect(stopStyle.borderWidth).toBe("1px");
  expect(stopStyle.borderColor).toBe(stopStyle.stripBorder);
  expect(stopStyle.color).toBe(stopStyle.labelColor);
  expect(stopStyle.radius).toBe("4px");
  expect(Number.parseFloat(stopStyle.fontSize)).toBeLessThanOrEqual(13);
  await stop.hover();
  await expect(stop).toHaveCSS("background-color", stopStyle.stripBackground);

  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("workbench:recording", {
      detail: { captureRunning: false, capture: { state: "idle" }, tracks: [] },
    }));
  });
  await expect(page.getByTestId("recording-strip")).toHaveAttribute("data-recording", "false");
  await expect(page.getByTestId("stop-recording")).toHaveCount(0);
});

// -- live transcript persistence ------------------------------------------
// Drives the real recorder (fake microphone from the Chromium flags) and
// mocks only the network, so what is asserted is the exact request the page
// sends after the recording is sealed.
async function mockRecordingBackend(page, options = {}) {
  const calls = { liveSaves: [], taskFinal: 0, refreshes: 0, finishStarted: false };
  const json = (route, body, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  let finalDone = false;
  let pcmServed = false;
  await page.route("**/api/cloud/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/api/cloud/meetings" && method === "POST") {
      await json(route, { id: "m-new", title: "新会议", mode: "mic", generation: 0, current_transcript_id: null, deleted_at: null }, 201);
    } else if (path === "/api/cloud/capture-lease" && method === "POST") {
      await json(route, { lease_token: "lease-1" }, 201);
    } else if (path === "/api/cloud/capture-lease/heartbeat" || path === "/api/cloud/capture-lease/release") {
      await json(route, {});
    } else if (path === "/api/cloud/uploads" && method === "POST") {
      await json(route, { id: "up-new" }, 201);
    } else if (/\/uploads\/[^/]+\/epochs$/.test(path)) {
      await json(route, {}, 201);
    } else if (/\/uploads\/[^/]+\/chunks\//.test(path) && method === "PUT") {
      await json(route, { accepted: true, duplicate: false, contiguous_ms: 1000, missing: [] });
    } else if (/\/uploads\/[^/]+\/seal$/.test(path) && method === "POST") {
      await json(route, { status: "complete", input_version: 4, gaps: [] });
    } else if (path === "/api/cloud/live" && method === "POST") {
      await json(route, { id: "live-1", model_state: "ready" });
    } else if (/\/live\/live-1\/pcm$/.test(path)) {
      // Like the real service, each sentence is returned once.
      if (pcmServed) {
        await json(route, { model_state: "ready", texts: [] });
        return;
      }
      pcmServed = true;
      await json(route, {
        model_state: "ready",
        texts: options.speakerTexts
          ? [
              { text: "测试一下", start_s: 1, speaker_id: "live-1", speaker_label: "发言人A", speaker_suspect: false },
              { text: "有没有新的", start_s: 4, speaker_id: "live-1", speaker_label: "发言人A", speaker_suspect: false },
              { text: "好的", start_s: 6, speaker_id: "live-2", speaker_label: "发言人B", speaker_suspect: false },
              { text: "我找你问个问题", start_s: 8, speaker_id: "live-1", speaker_label: "发言人A", speaker_suspect: false },
              { text: "还是这个人", start_s: 19, speaker_id: "live-1", speaker_label: "发言人A", speaker_suspect: false },
            ]
          : [
              { text: "第一句", start_s: 1.2 },
              { text: "第二句", start_s: 3 },
              { text: "草稿不保存", start_s: 5, partial: true },
            ],
      });
    } else if (/\/live\/live-1\/finish$/.test(path)) {
      calls.finishStarted = true;
      if (options.holdFinish) await options.holdFinish;
      await json(route, { texts: [{ text: "收尾句", start_s: 6.5 }] });
    } else if (path === "/api/cloud/meetings/m-new/transcripts/live" && method === "POST") {
      const body = JSON.parse(request.postData() ?? "{}");
      calls.liveSaves.push(body);
      if (options.saveStatus && options.saveStatus !== 201) {
        await json(route, { error: "boom" }, options.saveStatus);
      } else {
        finalDone = true;
        await json(route, { id: "live-v", meeting_id: "m-new", segments: [], speakers: [], warnings: ["live_transcript"], empty: false, status: "complete" }, 201);
      }
    } else if (path === "/api/cloud/meetings/m-new/tasks/final" && method === "POST") {
      calls.taskFinal += 1;
      await json(route, { id: "task-1", status: "waiting" });
    } else if (path === "/api/cloud/meetings/m-new/transcripts" && method === "GET") {
      await json(
        route,
        finalDone
          ? [
              {
                id: "live-v",
                meeting_id: "m-new",
                segments: [{ id: "x", start_ms: 1200, end_ms: 3000, text: "第一句" }],
                speakers: [],
                warnings: ["live_transcript"],
                empty: false,
                status: "complete",
              },
            ]
          : [],
      );
    } else {
      await route.fallback();
    }
  });
  await page.exposeFunction("__countRefresh", () => {
    calls.refreshes += 1;
  });
  await page.addInitScript(() => {
    window.addEventListener("workbench:refresh", () => window.__countRefresh());
  });
  return calls;
}

async function recordOnce(page) {
  await page.getByTestId("recorder-live").check();
  await page.getByTestId("recorder-toggle").click();
  await expect(page.getByTestId("recorder-toggle")).toHaveText("结束录音");
  await expect(page.getByTestId("recorder-live-item").first()).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("recorder-toggle").click();
  await expect(page.getByTestId("recorder-toggle")).toHaveText("开始录音", { timeout: 20_000 });
}

test("stopping a recording saves the finalized live sentences with the meeting", async ({ page }) => {
  await mockApi(page, {
    capabilities: { live_transcription: true, live_path: "/api/cloud/live" },
    meetings: [makeMeeting(), makeMeeting({ id: "m-new", title: "新会议", mode: "mic", current_transcript_id: null })],
    transcripts: { m1: [makeTranscript()] },
  });
  const calls = await mockRecordingBackend(page);
  await openWorkbench(page);

  await recordOnce(page);

  await expect.poll(() => calls.liveSaves.length).toBe(2);
  expect(calls.liveSaves[1]).toEqual({
    input_version: 4,
    segments: [
      { start_ms: 1200, text: "第一句" },
      { start_ms: 3000, text: "第二句" },
      { start_ms: 6500, text: "收尾句" },
    ],
  });
  await expect(page.getByTestId("recorder-live-note")).toContainText("随会议保存");
  await expect(page.getByTestId("recorder-live-note")).not.toContainText("不保存");
  await expect.poll(() => calls.taskFinal).toBe(1);
  await expect.poll(() => calls.refreshes).toBeGreaterThan(0);
});

test("live lines are split per speaker, one line at most 10 s, and speakers are saved", async ({ page }) => {
  await mockApi(page, {
    capabilities: { live_transcription: true, live_path: "/api/cloud/live" },
    meetings: [makeMeeting(), makeMeeting({ id: "m-new", title: "新会议", mode: "mic", current_transcript_id: null })],
    transcripts: { m1: [makeTranscript()] },
  });
  const calls = await mockRecordingBackend(page, { speakerTexts: true });
  await openWorkbench(page);
  await page.getByTestId("recorder-live").check();
  await page.getByTestId("recorder-toggle").click();
  await expect(page.getByTestId("recorder-live-item")).toHaveCount(4, { timeout: 20_000 });
  const lines = await page.getByTestId("recorder-live-item").allTextContents();
  expect(lines).toEqual([
    "[00:01] [发言人A]: 测试一下，有没有新的",
    "[00:06] [发言人B]: 好的",
    "[00:08] [发言人A]: 我找你问个问题",
    "[00:19] [发言人A]: 还是这个人",
  ]);
  await page.getByTestId("recorder-toggle").click();
  await expect(page.getByTestId("recorder-toggle")).toHaveText("开始录音", { timeout: 20_000 });
  await expect.poll(() => calls.liveSaves.length).toBeGreaterThan(0);
  const last = calls.liveSaves[calls.liveSaves.length - 1];
  expect(last.segments[0]).toEqual({ start_ms: 1000, text: "测试一下", speaker_key: "live-1", speaker_label: "发言人A" });
  expect(last.segments[2].speaker_key).toBe("live-2");
});

test("a live draft is shown as [发言人] lines merged per speaker with punctuation", async ({ page }) => {
  const segs = [
    { id: "a", start_ms: 0, end_ms: 4000, text: "测试一下", speaker_id: "s1" },
    { id: "b", start_ms: 4000, end_ms: 9000, text: "有没有新的？", speaker_id: "s1" },
    { id: "c", start_ms: 9000, end_ms: 20000, text: "好的", speaker_id: "s2" },
    { id: "d", start_ms: 20000, end_ms: 40000, text: "我问个问题", speaker_id: "s1" },
  ];
  await mockApi(page, {
    transcripts: {
      m1: [
        makeTranscript({
          id: "t2",
          status: "complete",
          warnings: ["live_transcript"],
          segments: segs,
          speakers: [
            { id: "s1", label: "发言人A", suspect: false },
            { id: "s2", label: "发言人B", suspect: false },
          ],
        }),
      ],
      m2: [],
    },
  });
  await openWorkbench(page);
  const turns = page.getByTestId("transcript-segment");
  await expect(turns).toHaveCount(3);
  await expect(turns.nth(0).locator(".speaker")).toHaveText("[发言人A]");
  await expect(turns.nth(0).locator(".segment-text")).toHaveText("测试一下，有没有新的？");
  await expect(turns.nth(1).locator(".speaker")).toHaveText("[发言人B]");
});

test("a recording without live text saves no live transcript", async ({ page }) => {
  await mockApi(page, {
    capabilities: { live_transcription: true, live_path: "/api/cloud/live" },
    meetings: [makeMeeting(), makeMeeting({ id: "m-new", title: "新会议", mode: "mic", current_transcript_id: null })],
    transcripts: { m1: [makeTranscript()] },
  });
  const calls = await mockRecordingBackend(page);
  await openWorkbench(page);

  await page.getByTestId("recorder-toggle").click();
  await expect(page.getByTestId("recorder-toggle")).toHaveText("结束录音");
  await page.getByTestId("recorder-toggle").click();
  await expect(page.getByTestId("recorder-toggle")).toHaveText("开始录音", { timeout: 20_000 });
  await expect.poll(() => calls.taskFinal).toBe(1);
  expect(calls.liveSaves).toEqual([]);
});

test("a failed live-text save is reported and does not stop the after-meeting transcription", async ({ page }) => {
  await mockApi(page, {
    capabilities: { live_transcription: true, live_path: "/api/cloud/live" },
    meetings: [makeMeeting(), makeMeeting({ id: "m-new", title: "新会议", mode: "mic", current_transcript_id: null })],
    transcripts: { m1: [makeTranscript()] },
  });
  const calls = await mockRecordingBackend(page, { saveStatus: 500 });
  await openWorkbench(page);

  await recordOnce(page);

  await expect(page.getByTestId("recorder-live-note")).toContainText("实时转写文字没有保存");
  await expect.poll(() => calls.taskFinal).toBe(1);
});

test("a saved live transcript is labelled as a live draft, not a final transcript", async ({ page }) => {
  await mockApi(page, {
    transcripts: {
      m1: [makeTranscript({ id: "t2", status: "complete", warnings: ["live_transcript"], speakers: [] })],
      m2: [],
    },
  });
  await openWorkbench(page);
  await expect(page.getByTestId("transcript-segment").first()).toBeVisible();
  await expect(page.getByTestId("transcript-panel")).toContainText("实时稿");
  await expect(page.getByTestId("transcript-panel")).not.toContainText("最终稿");
});


test("live sentences are saved before the live session finishes, so a hung finish cannot lose them", async ({ page }) => {
  await mockApi(page, {
    capabilities: { live_transcription: true, live_path: "/api/cloud/live" },
    meetings: [makeMeeting(), makeMeeting({ id: "m-new", title: "新会议", mode: "mic", current_transcript_id: null })],
    transcripts: { m1: [makeTranscript()] },
  });
  let release;
  const holdFinish = new Promise((resolve) => { release = resolve; });
  const calls = await mockRecordingBackend(page, { holdFinish });
  await openWorkbench(page);

  await page.getByTestId("recorder-live").check();
  await page.getByTestId("recorder-toggle").click();
  await expect(page.getByTestId("recorder-toggle")).toHaveText("结束录音");
  await expect(page.getByTestId("recorder-live-item").first()).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("recorder-toggle").click();

  // finish is still hanging, yet the sentences heard so far are already on the server.
  await expect.poll(() => calls.finishStarted).toBe(true);
  await expect.poll(() => calls.liveSaves.length).toBe(1);
  expect(calls.liveSaves[0].segments).toEqual([
    { start_ms: 1200, text: "第一句" },
    { start_ms: 3000, text: "第二句" },
  ]);

  // While the tail is still being collected, leaving the page must be guarded.
  const prevented = await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(prevented).toBe(true);

  release();
  await expect(page.getByTestId("recorder-toggle")).toHaveText("开始录音", { timeout: 20_000 });
  await expect.poll(() => calls.liveSaves.length).toBe(2);
  expect(calls.liveSaves[1].segments.map((item) => item.text)).toEqual(["第一句", "第二句", "收尾句"]);
  await expect.poll(() => calls.taskFinal).toBe(1);
});

test("a live-save failure message survives the live session wrapping up", async ({ page }) => {
  await mockApi(page, {
    capabilities: { live_transcription: true, live_path: "/api/cloud/live" },
    meetings: [makeMeeting(), makeMeeting({ id: "m-new", title: "新会议", mode: "mic", current_transcript_id: null })],
    transcripts: { m1: [makeTranscript()] },
  });
  await mockRecordingBackend(page, { saveStatus: 500 });
  await openWorkbench(page);
  await recordOnce(page);
  await page.waitForTimeout(1500);
  await expect(page.getByTestId("recorder-live-note")).toContainText("实时转写文字没有保存");
});
