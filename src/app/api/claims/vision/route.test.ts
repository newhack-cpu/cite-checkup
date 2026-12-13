import { afterEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "./route";

let id = 0;
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("multimodal claim vision HTTP API", () => {
  it("reports unavailable cleanly when unconfigured without leaking credentials and uses dynamic provider copy", async () => {
    vi.stubEnv("AI_PROVIDER", "gemini");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    vi.stubEnv("DEEPSEEK_BASE_URL", "https://secret.local/key");
    const status = await (await GET()).json();
    expect(status.available).toBe(false);
    expect(JSON.stringify(status)).not.toMatch(/secret\.local/);

    const form = new FormData();
    form.set("claim", "测试论断");
    form.append("image", new File([PNG_BYTES], "chart.png", { type: "image/png" }));
    const res = await POST(new Request("https://local/api/claims/vision", {
      method: "POST",
      headers: { "x-forwarded-for": `vc-${id++}` },
      body: form,
    }));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain("Gemini");
  });

  it("rejects non-image uploads by magic bytes before calling model", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "test-key");
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const form = new FormData();
    form.set("claim", "表中显示准确率为 95%");
    form.append("image", new File([new TextEncoder().encode("not an image")], "fake.png", { type: "image/png" }));
    const res = await POST(new Request("https://local/api/claims/vision", {
      method: "POST",
      headers: { "x-forwarded-for": `vc-${id++}` },
      body: form,
    }));
    expect(res.status).toBe(415);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("P1 #6: invalid 400/415 requests never consume per-IP or shared hourly quota", async () => {
    vi.resetModules();
    vi.stubEnv("AI_PROVIDER", "deepseek");
    vi.stubEnv("DEEPSEEK_API_KEY", "test-key");
    const fetcher = vi.fn(async () => Response.json({
      choices: [{
        finish_reason: "tool_calls",
        message: {
          tool_calls: [{
            id: "call-1",
            type: "function",
            function: {
              name: "judge_visual_claim",
              arguments: JSON.stringify({
                evidence: [{ imageIndex: 1, location: "柱状图模型组", detail: "准确率为 95%" }],
                checks: [{
                  assertion: "图中模型准确率为 95%",
                  scope: "shown",
                  basis: [1],
                  finding: "confirmed",
                  reason: "柱状图模型组可见数值为 95%，与论断一致。",
                }],
              }),
            },
          }],
        },
      }],
    }));
    vi.stubGlobal("fetch", fetcher);

    const { POST: freshPost } = await import("./route");
    // 35 invalid requests (> 30/hr process quota and > 4/min per-IP limit) must never trigger 429 or exhaust quota
    for (let i = 0; i < 35; i++) {
      let req: Request;
      if (i % 3 === 0) {
        req = new Request("https://local/api/claims/vision", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.9" },
          body: "{}",
        });
      } else if (i % 3 === 1) {
        const missingClaim = new FormData();
        missingClaim.append("image", new File([PNG_BYTES], "chart.png", { type: "image/png" }));
        req = new Request("https://local/api/claims/vision", {
          method: "POST",
          headers: { "x-forwarded-for": "198.51.100.9" },
          body: missingClaim,
        });
      } else {
        const fakeImg = new FormData();
        fakeImg.set("claim", "准确率为 95%");
        fakeImg.append("image", new File([new TextEncoder().encode("not-png")], "fake.png", { type: "image/png" }));
        req = new Request("https://local/api/claims/vision", {
          method: "POST",
          headers: { "x-forwarded-for": "198.51.100.9" },
          body: fakeImg,
        });
      }
      const res = await freshPost(req);
      expect([400, 415]).toContain(res.status);
    }
    expect(fetcher).not.toHaveBeenCalled();

    // Valid request from the same IP still succeeds after 35 invalid requests
    const validForm = new FormData();
    validForm.set("claim", "图中模型准确率为 95%");
    validForm.append("image", new File([PNG_BYTES], "chart.png", { type: "image/png" }));
    const validRes = await freshPost(new Request("https://local/api/claims/vision", {
      method: "POST",
      headers: { "x-forwarded-for": "198.51.100.9" },
      body: validForm,
    }));
    expect(validRes.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("P2 #1: valid PNG in the 64 KiB overshoot band (> 8 MiB, <= 8 MiB + 64 KiB) returns 413 without consuming quota", async () => {
    vi.resetModules();
    vi.stubEnv("AI_PROVIDER", "deepseek");
    vi.stubEnv("DEEPSEEK_API_KEY", "test-key");
    const fetcher = vi.fn(async () => Response.json({
      choices: [{
        finish_reason: "tool_calls",
        message: {
          tool_calls: [{
            id: "call-overshoot",
            type: "function",
            function: {
              name: "judge_visual_claim",
              arguments: JSON.stringify({
                evidence: [{ imageIndex: 1, location: "表 1", detail: "准确率为 95%" }],
                checks: [{
                  assertion: "表 1 显示准确率为 95%",
                  scope: "shown",
                  basis: [1],
                  finding: "confirmed",
                  reason: "表 1 可见数值为 95%，与论断一致。",
                }],
              }),
            },
          }],
        },
      }],
    }));
    vi.stubGlobal("fetch", fetcher);

    const { POST: freshPost } = await import("./route");
    const oversizedPng = new Uint8Array(8 * 1024 * 1024 + 1024);
    oversizedPng.set(PNG_BYTES, 0);
    for (let i = 0; i < 6; i++) {
      const form = new FormData();
      form.set("claim", "表 1 显示准确率为 95%");
      form.append("image", new File([oversizedPng], "big.png", { type: "image/png" }));
      const res = await freshPost(new Request("https://local/api/claims/vision", {
        method: "POST",
        headers: { "x-forwarded-for": "198.51.100.88" },
        body: form,
      }));
      expect(res.status).toBe(413);
    }
    expect(fetcher).not.toHaveBeenCalled();

    // Per-IP quota (4/min) remains intact for a valid image from the same IP
    const validForm = new FormData();
    validForm.set("claim", "表 1 显示准确率为 95%");
    validForm.append("image", new File([PNG_BYTES], "small.png", { type: "image/png" }));
    const validRes = await freshPost(new Request("https://local/api/claims/vision", {
      method: "POST",
      headers: { "x-forwarded-for": "198.51.100.88" },
      body: validForm,
    }));
    expect(validRes.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
