import { fetchWithTimeout } from "../shared/network";
import type { TranslatorSettings } from "../shared/types";

const OPENAI_ORIGIN = "https://api.openai.com";

function officialKey(config: { baseUrl: string; apiKey: string }): string {
  try {
    const url = new URL(config.baseUrl);
    if (url.origin === OPENAI_ORIGIN && !url.username && !url.password) return config.apiKey.trim();
  } catch {
    // A key configured for another provider does not authorize an OpenAI request.
  }
  return "";
}

export async function createRealtimeTranslationSecret(settings: TranslatorSettings): Promise<string> {
  const apiKey = officialKey(settings.apiStt) || officialKey(settings.openai);
  if (!apiKey) {
    throw new Error("GPT-Realtime-Translate에는 OpenAI API 키가 필요합니다. 전체 설정의 API STT 또는 AI API에서 공식 OpenAI 주소와 키를 입력하세요.");
  }
  const language = settings.targetLanguage.trim();
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(language)) {
    throw new Error("실시간 번역 목표 언어에 ko, en, ja 같은 언어 코드를 입력하세요.");
  }
  const response = await fetchWithTimeout(`${OPENAI_ORIGIN}/v1/realtime/translations/client_secrets`, {
    method: "POST",
    redirect: "error",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ session: { model: "gpt-realtime-translate", audio: { output: { language } } } })
  }, 10_000);
  if (!response.ok) {
    throw new Error(`GPT-Realtime-Translate 세션을 만들지 못했습니다 (HTTP ${response.status}).`);
  }
  const data = await response.json() as { value?: unknown } | null;
  if (typeof data?.value !== "string" || !data.value.trim()) {
    throw new Error("OpenAI 응답에 실시간 번역 연결 토큰이 없습니다.");
  }
  return data.value;
}
