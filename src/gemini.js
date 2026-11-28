export class GeminiRateLimitError extends Error {
  constructor(body) {
    const details = body?.error?.details;
    const violations = Array.isArray(details)
      ? details.flatMap(detail => Array.isArray(detail?.violations) ? detail.violations : [])
      : [];
    const message = String(body?.error?.message ?? "");
    const unavailable = violations.some(item => String(item?.quotaValue ?? "") === "0")
      || /\blimit:\s*0\b/i.test(message);
    const daily = violations.some(item => /per.?day|daily/i.test(`${item?.quotaId} ${item?.quotaMetric}`))
      || /per.?day|daily quota/i.test(message);

    super(unavailable
      ? "この Gemini プロジェクトでは、このリクエストの利用枠が 0 です。Google AI Studio で、設定中の API キーが属するプロジェクトとモデルの利用上限を確認してください。"
      : daily
        ? "Gemini API の1日あたりの利用上限に達しました。Google AI Studio で利用状況を確認し、枠が戻ってからお試しください。"
        : "Gemini API が利用制限を返しました（429）。連続で押さず、時間をおいてからお試しください。繰り返す場合は Google AI Studio で利用上限を確認してください。");
    this.name = "GeminiRateLimitError";
  }
}

export async function fetchGemini(url, options) {
  const delays = [1000, 2000, 4000];
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, options);
    if (response.ok) return response;
    if (response.status === 429) {
      throw new GeminiRateLimitError(await response.json().catch(() => null));
    }
    if (response.status < 500 || attempt === delays.length) {
      throw new Error(`Gemini API エラー（HTTP ${response.status}）`);
    }
    await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    options.signal?.throwIfAborted();
  }
}
