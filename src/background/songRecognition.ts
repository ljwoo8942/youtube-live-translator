import { AUDD_API_URL } from "../shared/defaults";
import { fetchWithTimeout } from "../shared/network";

export async function recognizeSong(
  sample: Blob,
  apiToken: string,
  signal: AbortSignal
): Promise<{ title: string; artist: string } | null> {
  const extension = sample.type.startsWith("audio/ogg") ? "ogg" : "webm";
  const form = new FormData();
  form.set("api_token", apiToken);
  form.set("file", sample, `sample.${extension}`);
  const response = await fetchWithTimeout(AUDD_API_URL, {
    method: "POST", body: form, redirect: "error", signal
  }, 10_000);
  if (!response.ok) throw new Error(`AudD 곡 식별 요청에 실패했습니다 (HTTP ${response.status}).`);
  const payload = await response.json() as {
    status?: unknown;
    result?: { title?: unknown; artist?: unknown } | null;
  } | null;
  if (payload?.status !== "success") throw new Error("AudD API 토큰과 사용량을 확인해 주세요.");
  if (payload.result === null) return null;
  const { title, artist } = payload.result ?? {};
  if (typeof title !== "string" || !title.trim() || title.length > 240 ||
      typeof artist !== "string" || !artist.trim() || artist.length > 240) {
    throw new Error("AudD 응답에서 곡명과 아티스트를 확인하지 못했습니다.");
  }
  return { title: title.trim(), artist: artist.trim() };
}
