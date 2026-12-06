import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const workerScript = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/background/index.ts", import.meta.url))],
  bundle: true, format: "iife", platform: "browser", write: false
}).outputFiles[0].text;
const offscreenScript = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/offscreen/index.ts", import.meta.url))],
  bundle: true, format: "iife", platform: "browser", write: false
}).outputFiles[0].text;

const extensionId = "a".repeat(32);
const popup = { id: extensionId, url: `chrome-extension://${extensionId}/popup.html` };

function event() {
  const listeners = new Set();
  return {
    addListener: (handler) => listeners.add(handler),
    removeListener: (handler) => listeners.delete(handler),
    emit: (...args) => { for (const handler of listeners) handler(...args); }
  };
}

test("a stop queued for the previous video cannot release a reconfigured capture", { timeout: 2000 }, async () => {
  const messages = event();
  const statuses = [];
  let stoppedTracks = 0;
  const track = { stop() { stoppedTracks += 1; } };
  const stream = { getTracks: () => [track] };
  const chrome = {
    runtime: {
      id: extensionId, getURL: (path) => `chrome-extension://${extensionId}/${path}`,
      onMessage: messages, sendMessage: async (message) => { statuses.push(message); }
    }
  };
  vm.runInNewContext(offscreenScript, {
    chrome, AbortController,
    console,
    navigator: { mediaDevices: { getUserMedia: async () => stream } },
    window: { setTimeout: () => 1, clearTimeout() {} },
    AudioContext: class {
      state = "running";
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      async close() { this.state = "closed"; }
    },
    MediaRecorder: class {
      static isTypeSupported() { return true; }
      state = "inactive";
      addEventListener() {}
      start() { this.state = "recording"; }
      stop() { this.state = "inactive"; }
    }
  });
  const send = (type, payload = {}, sender = {}) => new Promise((resolve) => {
    messages.emit({ type, target: "offscreen", tabId: 7, ...payload }, sender, resolve);
  });

  assert.equal((await send("START_AUDIO_CAPTURE", { videoId: "old", streamId: "stream" })).ok, true);
  const change = send("RECONFIGURE_AUDIO_CAPTURE", { expectedVideoId: "old", videoId: "new" });
  const staleStop = send("STOP_AUDIO_CAPTURE", { videoId: "old" });
  assert.ok((await Promise.all([change, staleStop])).every((response) => response.ok));
  const current = await send("GET_OFFSCREEN_AUDIO_STATE");
  assert.equal(current.recording, true);
  assert.equal(current.activeVideoId, "new");
  assert.equal(stoppedTracks, 0);
  assert.ok(statuses.every((status) => status.state !== "idle"));
  messages.emit({ type: "CAPTURE_SONG_SAMPLE", target: "offscreen", tabId: 7, videoId: "new" }, popup, () => {
    assert.fail("the popup must not access the raw sample directly");
  });
  const recordSong = send("CAPTURE_SONG_SAMPLE", { videoId: "new" }, { id: extensionId, url: chrome.runtime.getURL("background.js") });
  assert.equal((await send("STOP_AUDIO_CAPTURE", { videoId: "new" })).ok, true);
  assert.match((await recordSong).error, /취소/);
  assert.equal(stoppedTracks, 1);
});

const fixtureLyrics = ["고요한 밤을 건너", "새벽 바람이 분다", "함께 먼 길을 걷자", "밝은 노래를 부르자"];
const fixtureSong = {
  id: "dawn", title: "새벽", artist: "테스트 밴드",
  lines: fixtureLyrics.map((source, index) => ({ id: String(index), source, translation: "" }))
};

function workerHarness({
  model = "qwen3-asr-0.6b", baseUrl = "http://127.0.0.1:8765/v1", hostError,
  sttProvider = "whisper", initiallyListening = false, nativePermission = true, navigateWhenReady = false,
  captureStopFails = false, openAiKey = "test-key", songLibrary = [fixtureSong],
  captureSongSample = async () => ({ ok: true, audioBase64: "bXVzaWM=", mimeType: "audio/webm;codecs=opus" })
} = {}) {
  const commands = [];
  const events = [];
  const transports = [];
  const tabMessages = [];
  const realtimeRequests = [];
  const songRequests = [];
  let listening = initiallyListening;
  let tabUrl = "https://chzzk.naver.com/video/123456";
  let offscreenOpen = false;
  let capture;
  let port;
  const captureState = (message) => ({
    mode: message.realtimeTranslation ? "realtime" : "stream",
    activeTabId: message.tabId, activeVideoId: message.videoId,
    realtimeTranslationRevision: message.realtimeTranslation?.translationConfigRevision
  });
  const runtime = {
    id: extensionId,
    getURL: (path) => `chrome-extension://${extensionId}/${path}`,
    getContexts: async () => offscreenOpen ? [{}] : [],
    onMessage: event(),
    async sendMessage(message) {
      if (message.type === "GET_OFFSCREEN_AUDIO_STATE") return { ok: true, recording: Boolean(capture), ...capture };
      if (message.type === "CAPTURE_SONG_SAMPLE" && message.target === "offscreen") {
        events.push("song sample");
        return captureSongSample();
      }
      if (message.type === "START_AUDIO_CAPTURE" && message.target === "offscreen") {
        events.push("capture");
        transports.push(message);
        capture = captureState(message);
      }
      if (message.type === "RECONFIGURE_AUDIO_CAPTURE" && message.target === "offscreen") {
        events.push("reconfigure");
        transports.push(message);
        capture = captureState(message);
        return { ok: true, mode: capture?.mode };
      }
      if (message.type === "STOP_AUDIO_CAPTURE" && message.target === "offscreen" &&
          capture?.activeTabId === message.tabId && capture?.activeVideoId === message.videoId) {
        if (captureStopFails) throw new Error("Failed to stop the recorder");
        capture = undefined;
        events.push("capture stopped");
      }
      return { ok: true };
    },
    connectNative(application) {
      assert.equal(application, "com.yt_live_translator.stt");
      port = {
        onMessage: event(),
        onDisconnect: event(),
        disconnect() { this.onDisconnect.emit(); },
        postMessage(command) {
          commands.push(JSON.parse(JSON.stringify(command)));
          queueMicrotask(() => {
            if (hostError) {
              runtime.lastError = { message: hostError };
              this.onDisconnect.emit();
              delete runtime.lastError;
            } else if (command.action === "start") {
              listening = true;
              if (navigateWhenReady) tabUrl = "https://chzzk.naver.com/video/654321";
              events.push("server ready");
              this.onMessage.emit({ ok: true, state: "running", model: command.model, device: "cuda", computeType: "float16" });
            } else {
              listening = false;
              events.push("server stopped");
              this.onMessage.emit({ ok: true, state: "stopped" });
            }
          });
        }
      };
      return port;
    }
  };
  const storage = {
    translatorSettings: {
      officialCaptionPolicyVersion: 1, sttProvider, whisper: { model, baseUrl }, openai: { apiKey: openAiKey }
    },
    translatorSettingsRevision: 1,
    translatorTranslationConfigRevision: 1
  };
  const session = {};
  const indexedDB = {
    open() {
      const request = { result: {
        transaction() {
          const transaction = { objectStore: () => ({ getAll: () => {
            const read = { result: songLibrary };
            queueMicrotask(() => { read.onsuccess(); transaction.oncomplete(); });
            return read;
          } }) };
          return transaction;
        }
      } };
      queueMicrotask(() => request.onsuccess());
      return request;
    }
  };
  const chrome = {
    runtime,
    storage: {
      local: { setAccessLevel: async () => {}, get: async () => storage }, onChanged: event(),
      session: {
        get: async () => ({ ...session }),
        set: async (data) => { Object.assign(session, data); },
        remove: async (key) => { delete session[key]; }
      }
    },
    tabs: {
      query: async () => [], get: (id, callback) => callback({ id, url: tabUrl }),
      sendMessage: async (_tabId, message) => { tabMessages.push(message); return { ok: true }; },
      onActivated: event(), onUpdated: event(), onRemoved: event()
    },
    offscreen: { createDocument: async () => { offscreenOpen = true; } },
    permissions: { contains: async ({ permissions }) => !permissions.includes("nativeMessaging") || nativePermission },
    tabCapture: {
      getCapturedTabs: (callback) => callback(capture ? [{ tabId: capture.activeTabId, status: "active" }] : []),
      async getMediaStreamId() { events.push("stream ID"); return "stream-id"; }
    }
  };
  vm.runInNewContext(workerScript, {
    chrome, console, URL, URLSearchParams, AbortController, AbortSignal, DOMException, TypeError, Response,
    Blob, FormData, atob, setTimeout, clearTimeout, indexedDB,
    fetch: async (target, init) => {
      const url = new URL(target);
      const path = url.pathname;
      events.push(path);
      if (path === "/v1/audio/transcriptions") {
        songRequests.push({ target, model: init.body.get("model"), mode: init.body.get("content_mode"),
          file: init.body.get("file"), redirect: init.redirect });
        return Response.json({ text: fixtureLyrics.slice(0, 2).join(" ") });
      }
      if (path === "/v1/realtime/translations/client_secrets") {
        realtimeRequests.push({ target, authorization: init.headers.Authorization, body: JSON.parse(init.body) });
        return Response.json({ value: "test-ephemeral-secret" });
      }
      if (!listening) throw new TypeError("Failed to fetch");
      return new Response('{"ok":true}');
    }
  });
  return {
    commands, events, transports, tabMessages, realtimeRequests, songRequests,
    closeServer: () => { listening = false; },
    navigate: (url) => { tabUrl = url; },
    updateSettings: (patch) => {
      Object.assign(storage.translatorSettings, patch);
      storage.translatorTranslationConfigRevision += 1;
    },
    disconnect: () => port.onDisconnect.emit(),
    capture: (sender = popup) => new Promise((resolve) => {
      runtime.onMessage.emit({
        type: "START_AUDIO_CAPTURE", tabId: 7, videoId: "chzzk:video:123456", ensureTabCapturePermission: true
      }, sender, resolve);
    }),
    stopCapture: (sender = popup, payload = {}) => new Promise((resolve) => {
      runtime.onMessage.emit({
        type: "STOP_AUDIO_CAPTURE", tabId: 7, videoId: "chzzk:video:123456", ...payload
      }, sender, resolve);
    }),
    sendRuntime: (message, sender) => new Promise((resolve) => runtime.onMessage.emit(message, sender, resolve)),
    send: (action, sender = popup, payload = {}) => new Promise((resolve) => {
      runtime.onMessage.emit({ type: "LOCAL_STT_SERVER", action, ...payload }, sender, resolve);
    })
  };
}

const audioLyricsLookup = { type: "AUDIO_LYRICS_LOOKUP", action: "find", tabId: 7, videoId: "chzzk:video:123456" };

test("the popup uses the selected local Qwen or Whisper model and the local lyrics library", async () => {
  for (const model of ["qwen3-asr-0.6b", "base"]) {
    const worker = workerHarness({ model, sttProvider: "realtimeTranslate" });
    assert.equal((await worker.sendRuntime(audioLyricsLookup, popup)).ok, false);
    assert.equal((await worker.capture()).ok, true);
    const content = { id: extensionId, url: "https://chzzk.naver.com/video/123456", tab: { id: 7 } };
    assert.equal((await worker.sendRuntime(audioLyricsLookup, content)).ok, false);
    assert.deepEqual(worker.songRequests, []);
    worker.events.length = 0;
    worker.updateSettings({ lyricsAssistEnabled: false });

    const result = await worker.sendRuntime(audioLyricsLookup, popup);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(JSON.parse(JSON.stringify(result.song)), { title: fixtureSong.title, artist: fixtureSong.artist, lines: fixtureLyrics });
    assert.deepEqual(worker.events, ["song sample", "/v1/audio/transcriptions"]);
    const [{ file, ...request }] = worker.songRequests;
    assert.equal(await file.text(), "music");
    assert.deepEqual(request, { target: "http://127.0.0.1:8765/v1/audio/transcriptions", model, mode: "lyrics", redirect: "error" });
    const saved = await worker.sendRuntime({ ...audioLyricsLookup, action: "status" }, popup);
    assert.equal(saved.song.title, fixtureSong.title);
    assert.ok(worker.tabMessages.some((message) => message.type === "LYRICS_ASSIST_STATUS" && message.state === "ready"));
    assert.equal((await worker.sendRuntime({ type: "CORRECTION_LIBRARY_UPDATED" }, popup)).ok, true);
    assert.equal((await worker.sendRuntime({ ...audioLyricsLookup, action: "status" }, popup)).song, undefined);
  }
});

test("song lookup declines a remote STT URL or an empty local lyrics library before recording", async () => {
  for (const options of [{ baseUrl: "https://speech.example.test/v1" }, { songLibrary: [] }]) {
    const worker = workerHarness({ sttProvider: "realtimeTranslate", ...options });
    assert.equal((await worker.capture()).ok, true);
    worker.events.length = 0;
    const result = await worker.sendRuntime(audioLyricsLookup, popup);
    assert.equal(result.ok, false);
    assert.match(result.error, /로컬 STT 주소|교정 사전/);
    assert.deepEqual(worker.events, []);
  }
});

test("stopping capture cancels a song lookup before transcription", async () => {
  let finishSample, sampleStarted;
  const started = new Promise((resolve) => { sampleStarted = resolve; });
  const worker = workerHarness({ sttProvider: "realtimeTranslate", captureSongSample: () => {
    sampleStarted();
    return new Promise((resolve) => { finishSample = resolve; });
  } });
  assert.equal((await worker.capture()).ok, true);
  const lookup = worker.sendRuntime(audioLyricsLookup, popup);
  await started;
  assert.equal((await worker.sendRuntime(audioLyricsLookup, popup)).ok, false);
  assert.equal((await worker.stopCapture()).ok, true);
  finishSample({ ok: true, audioBase64: "bXVzaWM=", mimeType: "audio/webm" });
  const result = await lookup;
  assert.equal(result.ok, false);
  assert.match(result.error, /취소/);
  assert.deepEqual(worker.songRequests, []);
});

test("Realtime Translate starts only from the popup and requires an OpenAI API key before capturing", async () => {
  const missing = workerHarness({ sttProvider: "realtimeTranslate", openAiKey: "" });
  const manual = await missing.capture();
  assert.equal(manual.ok, false);
  assert.match(manual.error, /OpenAI API 키/);
  assert.deepEqual(missing.events, []);
  assert.deepEqual(missing.commands, []);

  const automatic = workerHarness({ sttProvider: "realtimeTranslate" });
  const content = { id: extensionId, url: "https://chzzk.naver.com/video/123456", tab: { id: 7 } };
  assert.equal((await automatic.capture(content)).ok, false);
  assert.deepEqual(automatic.events, []);
});

test("Realtime Translate sends an ephemeral credential to the offscreen capture and relays only current captions", async () => {
  const worker = workerHarness({ sttProvider: "realtimeTranslate" });
  assert.equal((await worker.capture()).mode, "realtime");
  assert.equal((await worker.capture()).mode, "realtime");
  assert.deepEqual(worker.events, ["/v1/realtime/translations/client_secrets", "stream ID", "capture"]);
  assert.deepEqual(worker.realtimeRequests, [{
    target: "https://api.openai.com/v1/realtime/translations/client_secrets",
    authorization: "Bearer test-key",
    body: { session: { model: "gpt-realtime-translate", audio: { output: { language: "ko" } } } }
  }]);
  assert.equal(worker.transports[0].realtimeTranslation.clientSecret, "test-ephemeral-secret");
  assert.doesNotMatch(JSON.stringify(worker.transports), /test-key/);
  assert.deepEqual(worker.commands, []);

  const offscreenSender = { id: extensionId, url: `chrome-extension://${extensionId}/offscreen.html` };
  const caption = {
    type: "REALTIME_TRANSLATION_TEXT", tabId: 7, videoId: "chzzk:video:123456", translationConfigRevision: 1, text: "안녕하세요."
  };
  await worker.sendRuntime(caption, popup);
  await worker.sendRuntime({ ...caption, translationConfigRevision: 0 }, offscreenSender);
  const results = () => worker.tabMessages.filter(({ type }) => type === "TRANSLATION_READY");
  assert.equal(results().length, 0);
  await worker.sendRuntime(caption, offscreenSender);
  assert.equal(results().length, 1);
  assert.equal(results()[0].translatedText, "안녕하세요.");
  assert.equal(results()[0].provider, "GPT-Realtime-Translate");
  assert.equal((await worker.stopCapture()).ok, true);
  await worker.sendRuntime(caption, offscreenSender);
  assert.equal(results().length, 1);
});

test("an explicit popup start can switch a captured tab to Realtime Translate without acquiring its audio twice", async () => {
  const worker = workerHarness({ initiallyListening: true });
  assert.equal((await worker.capture()).mode, "stream");
  worker.updateSettings({ sttProvider: "realtimeTranslate" });
  assert.equal((await worker.capture()).mode, "realtime");
  assert.equal(worker.events.filter((event) => event === "stream ID").length, 1);
  assert.equal(worker.transports.at(-1).realtimeTranslation.translationConfigRevision, 2);

  worker.updateSettings({ targetLanguage: "ja" });
  const content = { id: extensionId, url: "https://chzzk.naver.com/video/123456", tab: { id: 7 } };
  const changed = await worker.sendRuntime({ type: "RECONFIGURE_AUDIO_CAPTURE", videoId: "chzzk:video:123456" }, content);
  assert.equal(changed.ok, false);
  assert.match(changed.error, /팝업에서 음성 시작/);
  assert.equal(worker.realtimeRequests.length, 1);
  assert.equal(worker.events.at(-1), "capture stopped");
});

test("one popup request starts the selected native model before it captures the tab", async () => {
  for (const model of ["qwen3-asr-1.7b", "base"]) {
    const worker = workerHarness({ model });
    const responses = await Promise.all([worker.capture(), worker.capture()]);
    assert.ok(responses.every((response) => response.ok && response.mode === "stream"));
    assert.deepEqual(worker.commands, [{ action: "start", model }]);
    assert.deepEqual(worker.events, ["/v1/models", "server ready", "/health", "stream ID", "capture"]);
  }
});

test("the unified start reuses running STT and leaves external providers in control", async () => {
  for (const config of [
    { initiallyListening: true, nativePermission: false },
    { baseUrl: "http://127.0.0.1:8080/v1", initiallyListening: true, nativePermission: false },
    { sttProvider: "openai", nativePermission: false }
  ]) {
    const worker = workerHarness(config);
    assert.equal((await worker.capture()).ok, true);
    assert.deepEqual(worker.commands, []);
    assert.equal(worker.events.at(-1), "capture");
  }
});

test("the unified start restores a stopped local server for an existing tab capture", async () => {
  const worker = workerHarness({ initiallyListening: true });
  assert.equal((await worker.capture()).ok, true);
  worker.closeServer();
  assert.equal((await worker.capture()).ok, true);
  assert.deepEqual(worker.commands, [{ action: "start", model: "qwen3-asr-0.6b" }]);
  assert.equal(worker.events.filter((event) => event === "stream ID").length, 1);
  assert.equal(worker.events.at(-1), "reconfigure");
});

test("popup stop releases tab capture before shutting down its Qwen or Whisper server", async () => {
  for (const model of ["qwen3-asr-1.7b", "base"]) {
    const worker = workerHarness({ model });
    assert.equal((await worker.capture()).ok, true);
    const response = await worker.stopCapture();
    assert.equal(response.ok, true);
    assert.equal(response.localSttStopped, true);
    assert.deepEqual(worker.events.slice(-2), ["capture stopped", "server stopped"]);
    assert.equal((await worker.send("status")).state, "stopped");
    assert.equal((await worker.stopCapture()).ok, true);
    assert.deepEqual(worker.commands, [{ action: "start", model }, { action: "stop" }]);
  }
});

test("popup stop releases capture when STT is external", async () => {
  const worker = workerHarness({ initiallyListening: true, nativePermission: false });
  assert.equal((await worker.capture()).ok, true);
  const response = await worker.stopCapture();
  assert.equal(response.ok, true);
  assert.equal(response.localSttStopped, undefined);
  assert.equal(worker.events.at(-1), "capture stopped");
  assert.deepEqual(worker.commands, []);
});

test("automatic stop leaves the owned server available for restart and popup stop can shut it down when idle", async () => {
  const worker = workerHarness();
  assert.equal((await worker.capture()).ok, true);
  const content = { id: extensionId, url: "https://chzzk.naver.com/video/123456", tab: { id: 7 } };
  assert.equal((await worker.stopCapture(content)).ok, true);
  assert.equal(worker.events.at(-1), "capture stopped");
  assert.equal((await worker.send("status")).state, "running");
  worker.navigate("https://chzzk.naver.com/");
  assert.equal((await worker.stopCapture(popup, { videoId: undefined })).localSttStopped, true);
});

test("popup stop preserves capture and the owned server after a tab switch or navigation", async () => {
  const worker = workerHarness();
  assert.equal((await worker.capture()).ok, true);
  assert.equal((await worker.stopCapture(popup, { tabId: 8 })).ok, false);
  worker.navigate("https://chzzk.naver.com/video/654321");
  assert.equal((await worker.stopCapture()).ok, false);
  assert.equal((await worker.send("status")).state, "running");
  assert.equal(worker.events.at(-1), "capture");
});

test("popup stop reports an error and keeps the server when the recorder remains active", async () => {
  const worker = workerHarness({ captureStopFails: true });
  assert.equal((await worker.capture()).ok, true);
  assert.equal((await worker.stopCapture()).ok, false);
  assert.equal((await worker.send("status")).state, "running");
  assert.equal(worker.events.at(-1), "capture");
});

test("native startup requires popup authorization and skips capture if the video has changed", async () => {
  const denied = workerHarness({ nativePermission: false });
  const response = await denied.capture();
  assert.equal(response.ok, false);
  assert.equal(response.needsNativeSttPermission, true);
  assert.deepEqual(denied.commands, []);
  assert.equal(denied.events.includes("stream ID"), false);

  const content = workerHarness();
  assert.equal((await content.capture({ id: extensionId, url: "https://chzzk.naver.com/video/123456", tab: { id: 7 } })).ok, false);
  assert.deepEqual(content.commands, []);

  const navigated = workerHarness({ navigateWhenReady: true });
  assert.equal((await navigated.capture()).ok, false);
  assert.deepEqual(navigated.commands, [{ action: "start", model: "qwen3-asr-0.6b" }]);
  assert.equal(navigated.events.includes("stream ID"), false);
});

for (const model of ["qwen3-asr-1.7b", "base", "large-v3-turbo"]) {
  test(`popup starts the saved ${model} model once and can stop it after reopening`, { timeout: 2000 }, async () => {
    const worker = workerHarness({ model });
    assert.equal((await worker.send("status")).state, "stopped");
    const started = await worker.send("start", popup, { model: "rejected-value" });
    assert.equal(started.state, "running");
    assert.equal(started.model, model);
    assert.equal((await worker.send("status")).device, "cuda");
    assert.equal((await worker.send("start")).state, "running");
    assert.equal((await worker.send("stop")).state, "stopped");
    assert.equal((await worker.send("stop")).state, "stopped");
    assert.deepEqual(worker.commands, [{ action: "start", model }, { action: "stop" }]);
  });
}

test("content scripts, foreign senders and incompatible settings cannot start the host", { timeout: 2000 }, async () => {
  const worker = workerHarness();
  assert.equal((await worker.send("start", { id: extensionId, url: "https://www.youtube.com/watch?v=abc" })).ok, false);
  assert.equal((await worker.send("start", { ...popup, id: "b".repeat(32) })).ok, false);
  assert.equal((await worker.send("arbitrary-command")).ok, false);
  assert.deepEqual(worker.commands, []);
  for (const configured of [
    workerHarness({ model: "other/model" }),
    workerHarness({ baseUrl: "http://127.0.0.1:8080/v1" }),
    workerHarness({ baseUrl: "https://example.test/v1" })
  ]) {
    assert.equal((await configured.send("start")).ok, false);
    assert.deepEqual(configured.commands, []);
  }
});

test("missing host gives registration instructions and a lost connection clears server state", { timeout: 2000 }, async () => {
  const missing = workerHarness({ hostError: "Specified native messaging host not found." });
  const failed = await missing.send("start");
  assert.equal(failed.ok, false);
  assert.match(failed.error, /npm run stt:native:install/);
  assert.equal((await missing.send("status")).state, "stopped");

  const worker = workerHarness();
  assert.equal((await worker.send("start")).state, "running");
  worker.disconnect();
  assert.equal((await worker.send("status")).state, "stopped");
  assert.equal((await worker.send("start")).state, "running");
  assert.equal((await worker.send("stop")).state, "stopped");
});
