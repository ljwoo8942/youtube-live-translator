import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const script = buildSync({
  stdin: {
    contents: `import { openRealtimeTranslation } from "./src/offscreen/realtimeTranslation.ts";
      import { TranslatorOverlay } from "./src/content/overlay.ts";
      Object.assign(globalThis, { openRealtimeTranslation, TranslatorOverlay });`,
    resolveDir: fileURLToPath(new URL("..", import.meta.url))
  }, bundle: true, format: "iife", write: false
}).outputFiles[0].text;

function browser(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const channel = new EventTarget();
  channel.readyState = "open";
  channel.close = () => channel.dispatchEvent(new Event("close"));
  const context = {
    AbortController, AbortSignal, Date, Response, URL, setTimeout, clearTimeout,
    location: new URL("https://www.youtube.com/watch?v=test"),
    performance: { now: () => Date.now() },
    window: { setTimeout, clearTimeout },
    fetch: async () => new Response("answer"),
    RTCPeerConnection: class extends EventTarget {
      addTrack() {}
      createDataChannel() { return channel; }
      async createOffer() { return { type: "offer", sdp: "offer" }; }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    }
  };
  vm.runInNewContext(script, context);
  return {
    TranslatorOverlay: context.TranslatorOverlay,
    open: (onCaption) => context.openRealtimeTranslation({ getAudioTracks: () => [{}] }, "test-secret", onCaption, assert.fail),
    delta(delta, elapsed_ms) {
      channel.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ type: "session.output_transcript.delta", delta, elapsed_ms })
      }));
    },
    advance: (ms = 120) => t.mock.timers.tick(ms)
  };
}

test("realtime captions join fragments within a sentence and replace the previous sentence", async (t) => {
  const app = browser(t);
  const captions = [];
  const connection = await app.open((caption) => captions.push(caption));
  app.delta("처음 자");
  app.advance();
  app.delta("막입니다. 다음 줄");
  app.advance();
  app.delta("입니다.\n次の字幕です。新しい字幕");
  app.advance();
  assert.deepEqual(captions, ["처음 자", "처음 자막입니다.", "다음 줄", "다음 줄입니다.", "次の字幕です。", "新しい字幕"]);
  connection.close();
});

test("output time gaps start a new caption and fragments can share a timestamp", async (t) => {
  const app = browser(t);
  const captions = [];
  const connection = await app.open((caption) => captions.push(caption));
  app.delta("이전 가", 1000);
  app.delta("사", 1000);
  app.advance();
  app.delta("다른 가사", 3200);
  app.advance();
  app.advance(2200);
  app.delta("새 가사");
  app.advance();
  assert.deepEqual(captions, ["이전 가사", "다른 가사", "새 가사"]);
  connection.close();
});

test("continuous unpunctuated speech replaces an old caption at the next word boundary", async (t) => {
  const app = browser(t);
  const captions = [];
  const connection = await app.open((caption) => captions.push(caption));
  app.delta("계속 이어지는");
  for (const phrase of [" 한 구절이", " 시간이 지나도", " 끝나지 않을 때"]) {
    app.advance(1000);
    app.delta(phrase);
  }
  app.advance(1000);
  app.delta(" 새로운 구절");
  app.advance();
  assert.equal(captions.at(-2), "계속 이어지는 한 구절이 시간이 지나도 끝나지 않을 때");
  assert.equal(captions.at(-1), "새로운 구절");
  connection.close();
});

test("unpunctuated long captions start a new line without losing characters", async (t) => {
  const app = browser(t);
  const captions = [];
  const connection = await app.open((caption) => captions.push(caption));
  const oldLine = "가".repeat(159);
  app.delta(`${oldLine}🙂새 가사`);
  app.advance();
  assert.deepEqual(captions, [oldLine, "🙂새 가사"]);
  connection.close();
});

test("reset and close discard pending realtime caption fragments", async (t) => {
  const app = browser(t);
  const captions = [];
  const connection = await app.open((caption) => captions.push(caption));
  app.delta("이전 위치의 내용");
  connection.resetTranscript();
  app.delta("새 위치의 내용");
  app.advance();
  app.delta("나중에 도착한 내용");
  connection.close();
  app.advance();
  assert.deepEqual(captions, ["새 위치의 내용"]);
});

function attachedOverlay(TranslatorOverlay) {
  const overlay = new TranslatorOverlay();
  const translationLine = { textContent: "" };
  Object.assign(overlay, {
    translationLine,
    sourceLine: {}, statusLine: {},
    host: { isConnected: true, dataset: {}, style: { setProperty() {} } },
    player: { isConnected: true },
    setCaptionClearance() {}
  });
  return { overlay, translationLine };
}

test("a realtime subtitle expires after its last update", (t) => {
  const app = browser(t);
  const { overlay, translationLine } = attachedOverlay(app.TranslatorOverlay);
  const segment = { source: "audioStt", text: "", endMs: Date.now() + 2200 };
  overlay.showTranslation(segment, "첫 자막", "GPT-Realtime-Translate", {});
  app.advance(2000);
  overlay.showTranslation({ ...segment, endMs: Date.now() + 2200 }, "다음 자막", "GPT-Realtime-Translate", {});
  app.advance(200);
  assert.equal(translationLine.textContent, "다음 자막");
  app.advance(2000);
  assert.equal(translationLine.textContent, "");
});

test("clearing realtime captions leaves newer official subtitles visible", (t) => {
  const app = browser(t);
  const { overlay, translationLine } = attachedOverlay(app.TranslatorOverlay);
  const segment = { source: "audioStt", text: "", endMs: Date.now() + 2200 };
  overlay.showTranslation(segment, "이전 자막", "GPT-Realtime-Translate", {});
  overlay.clearRealtimeCaption();
  assert.equal(translationLine.textContent, "");
  overlay.showTranslation(segment, "실시간 자막", "GPT-Realtime-Translate", {});
  overlay.showTranslation({ ...segment, source: "youtubeTimedText" }, "공식 자막", "cache", {});
  overlay.clearRealtimeCaption();
  app.advance(2200);
  assert.equal(translationLine.textContent, "공식 자막");
});

test("stopping audio clears generated subtitles and progress without hiding an official subtitle", (t) => {
  const app = browser(t);
  const { overlay, translationLine } = attachedOverlay(app.TranslatorOverlay);
  const segment = { source: "audioStt", text: "원문", endMs: Date.now() + 2200 };

  overlay.showTranslation(segment, "음성 자막", "LM Studio", {});
  overlay.clearAudioCaption();
  assert.equal(translationLine.textContent, "");
  overlay.showStatus("음성 인식 중", {}, "audioStt");
  overlay.clearAudioCaption();
  assert.equal(translationLine.textContent, "");
  overlay.showError("STT 오류", {}, "audioStt");
  overlay.clearAudioCaption();
  assert.equal(translationLine.textContent, "");

  overlay.showTranslation(segment, "실시간 자막", "GPT-Realtime-Translate", {});
  overlay.clearAudioCaption();
  assert.equal(translationLine.textContent, "");
  overlay.showTranslation({ ...segment, source: "youtubeTimedText" }, "공식 자막", "cache", {});
  overlay.clearAudioCaption();
  app.advance(2200);
  assert.equal(translationLine.textContent, "공식 자막");
});
