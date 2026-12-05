import { fetchWithTimeout } from "../shared/network";

const CALLS_URL = "https://api.openai.com/v1/realtime/translations/calls";
const CAPTION_UPDATE_MS = 120;
const CAPTION_GAP_MS = 2000;
const CAPTION_MAX_AGE_MS = 4000;
const CAPTION_MAX_LENGTH = 160;
const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });

export type RealtimeTranslationConnection = {
  close: () => void;
  resetTranscript: () => void;
};

async function waitForEventsChannel(channel: RTCDataChannel, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (channel.readyState === "open") return;
  const unavailable = () => new Error("GPT-Realtime-Translate의 자막 채널을 열지 못했습니다.");
  if (channel.readyState !== "connecting") throw unavailable();

  await new Promise<void>((resolve, reject) => {
    const listeners = new AbortController();
    const fail = () => { listeners.abort(); reject(unavailable()); };
    channel.addEventListener("open", () => { listeners.abort(); resolve(); }, { signal: listeners.signal });
    channel.addEventListener("close", fail, { signal: listeners.signal });
    signal.addEventListener("abort", fail, { signal: listeners.signal });
  });
}

export async function openRealtimeTranslation(
  stream: MediaStream,
  clientSecret: string,
  onCaption: (text: string) => void,
  onFailure: (message: string) => void
): Promise<RealtimeTranslationConnection> {
  const track = stream.getAudioTracks()[0];
  if (!track) throw new Error("실시간 번역에 사용할 탭 오디오를 찾지 못했습니다.");

  const peer = new RTCPeerConnection();
  let channel: RTCDataChannel | undefined;
  let closed = false;
  let connected = false;
  let text = "";
  let publishedText = "";
  let lastDeltaAt: number | undefined;
  let lastElapsedMs: number | undefined;
  let captionStartedAt: number | undefined;
  let updateTimer: ReturnType<typeof setTimeout> | undefined;
  const resetTranscript = () => {
    clearTimeout(updateTimer);
    updateTimer = undefined;
    text = "";
    publishedText = "";
    lastDeltaAt = undefined;
    lastElapsedMs = undefined;
    captionStartedAt = undefined;
  };
  const publishCaption = () => {
    clearTimeout(updateTimer);
    updateTimer = undefined;
    const caption = text.trim();
    if (closed || !caption || caption === publishedText) return;
    publishedText = caption;
    onCaption(caption);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    resetTranscript();
    channel?.close();
    peer.close();
  };
  const fail = (message: string) => {
    if (closed) return;
    close();
    if (connected) onFailure(message);
  };
  const disconnected = "GPT-Realtime-Translate 연결이 종료됐습니다. 음성 시작을 눌러 다시 연결하세요.";

  try {
    peer.addTrack(track, stream);
    channel = peer.createDataChannel("oai-events");
    channel.addEventListener("message", ({ data }) => {
      if (closed || typeof data !== "string") return;
      let event: { type?: string; delta?: unknown; elapsed_ms?: unknown } | null;
      try {
        event = JSON.parse(data);
      } catch {
        return;
      }
      if (event?.type === "error" || event?.type === "session.closed") {
        fail(disconnected);
        return;
      }
      if (event?.type !== "session.output_transcript.delta" || typeof event.delta !== "string") return;

      const now = performance.now();
      const elapsedMs = typeof event.elapsed_ms === "number" ? event.elapsed_ms : undefined;
      const gap = (lastDeltaAt !== undefined && now - lastDeltaAt >= CAPTION_GAP_MS) ||
        (elapsedMs !== undefined && lastElapsedMs !== undefined && elapsedMs - lastElapsedMs >= CAPTION_GAP_MS);
      const longCaptionAtWordBoundary = captionStartedAt !== undefined && now - captionStartedAt >= CAPTION_MAX_AGE_MS &&
        (/^\s/u.test(event.delta) || /\s$/u.test(text));
      if (gap || longCaptionAtWordBoundary) {
        publishCaption();
        resetTranscript();
      }
      lastDeltaAt = now;
      lastElapsedMs = elapsedMs;

      // Translation sends continuous fragments, so the overlay needs local caption boundaries.
      for (const { segment, index } of sentenceSegmenter.segment(text + event.delta)) {
        if (!segment.trim()) continue;
        if (index > 0) {
          publishCaption();
          publishedText = "";
          captionStartedAt = now;
        }
        captionStartedAt ??= now;
        text = segment.trimStart();
        while (text.trimEnd().length > CAPTION_MAX_LENGTH) {
          const line = text.slice(0, CAPTION_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/u, "");
          const wordBreak = line.lastIndexOf(" ");
          const cut = wordBreak >= CAPTION_MAX_LENGTH / 2 ? wordBreak : line.length;
          const remainder = text.slice(cut).trimStart();
          text = text.slice(0, cut);
          publishCaption();
          publishedText = "";
          text = remainder;
          captionStartedAt = now;
        }
      }
      if (text.trim() !== publishedText) updateTimer ??= setTimeout(publishCaption, CAPTION_UPDATE_MS);
    });
    channel.addEventListener("close", () => fail(disconnected));
    peer.addEventListener("connectionstatechange", () => {
      if (peer.connectionState === "failed") fail(disconnected);
    });

    const deadline = AbortSignal.timeout(15_000);
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    const response = await fetchWithTimeout(CALLS_URL, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${clientSecret}`, "Content-Type": "application/sdp" },
      body: peer.localDescription?.sdp ?? offer.sdp,
      signal: deadline
    }, 10_000);
    if (!response.ok) throw new Error(`GPT-Realtime-Translate에 연결하지 못했습니다 (HTTP ${response.status}).`);

    await peer.setRemoteDescription({ type: "answer", sdp: await response.text() });
    await waitForEventsChannel(channel, deadline);
    if (closed) throw new Error(disconnected);
    connected = true;
    return { close, resetTranscript };
  } catch (error) {
    close();
    throw error;
  }
}
