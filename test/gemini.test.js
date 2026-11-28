import { afterEach, expect, it, vi } from "vitest";
import { fetchGemini } from "../src/gemini.js";

afterEach(() => vi.unstubAllGlobals());

it.each([
  [{ quotaValue: "0", quotaId: "RequestsPerDay" }, "利用枠が 0"],
  [{ quotaValue: "100", quotaId: "RequestsPerDay" }, "1日あたりの利用上限"],
  [{ quotaValue: "5", quotaId: "RequestsPerMinute" }, "時間をおいて"],
])("explains a Gemini 429 without retrying the request", async (violation, message) => {
  const fetch = vi.fn(async () => Response.json({
    error: { details: [{ violations: [violation] }] },
  }, { status: 429 }));
  vi.stubGlobal("fetch", fetch);

  await expect(fetchGemini("https://generativelanguage.googleapis.com", {})).rejects.toThrow(message);
  expect(fetch).toHaveBeenCalledTimes(1);
});
