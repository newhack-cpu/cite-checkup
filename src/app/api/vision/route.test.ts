import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const vision = vi.hoisted(() => ({ transcribe: vi.fn(), status: vi.fn() }));
vi.mock("@/lib/vision", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/vision")>()),
  transcribeReferences: vision.transcribe,
  getVisionStatus: vision.status,
}));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
let nextIp = 0;

function upload(files: { name: string; bytes: Uint8Array<ArrayBuffer>; field?: string }[], ip = `192.0.2.${++nextIp}`) {
  const form = new FormData();
  for (const file of files) form.append(file.field ?? "image", new File([file.bytes], file.name));
  return new Request("http://localhost/api/vision", { method: "POST", body: form, headers: { "x-forwarded-for": ip } });
}
async function routes() {
  return import("./route");
}

// The first import has Vite transform the route's whole dependency graph; under a busy parallel run that can exceed the default 5 s.
// Load it once up front with a longer limit; each test's re-import after vi.resetModules() then reuses the transformed code.
const IMPORT_TIMEOUT = 30_000;
beforeAll(async () => { await routes(); }, IMPORT_TIMEOUT);

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vision.status.mockReturnValue({ available: true, provider: "DeepSeek", model: "fixture-model", limits: { images: 4, totalBytes: 8 * 1024 * 1024 } });
  vision.transcribe.mockResolvedValue({ entries: ["[1] A reference."], text: "[1] A reference.", warnings: ["请对照原图核对"], model: "fixture-model" });
});
afterEach(() => vi.restoreAllMocks());

describe("/api/vision", () => {
  it("returns the transcription for review and passes the sniffed formats on", async () => {
    const response = await (await routes()).POST(upload([{ name: "shot.png", bytes: PNG }]));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ text: "[1] A reference.", images: 1 });
    expect(vision.transcribe.mock.calls[0][0]).toEqual([{ bytes: expect.any(Uint8Array), format: "png" }]);
  });

  it("rejects files that are not images even if they are named like one", async () => {
    const response = await (await routes()).POST(upload([{ name: "paper.png", bytes: new TextEncoder().encode("%PDF-1.7") }]));
    expect(response.status).toBe(415);
    expect(vision.transcribe).not.toHaveBeenCalled();
  });

  it.each([
    [[{ name: "a.png", bytes: PNG, field: "file" }]],
    [Array.from({ length: 5 }, (_, i) => ({ name: `${i}.png`, bytes: PNG }))],
  ])("rejects unexpected fields or more than four images (case %#)", async (files) => {
    const response = await (await routes()).POST(upload(files));
    expect(response.status).toBe(400);
    expect(vision.transcribe).not.toHaveBeenCalled();
  });

  it("refuses when AI provider is not configured and names the active provider dynamically", async () => {
    vision.status.mockReturnValue({ available: false, provider: "Gemini", model: "gemini-2.5-flash", limits: { images: 4, totalBytes: 1 } });
    const response = await (await routes()).POST(upload([{ name: "shot.png", bytes: PNG }]));
    expect(response.status).toBe(503);
    expect((await response.json()).error).toContain("Gemini");
  });

  it("limits each client to four recognitions per minute", async () => {
    const { POST } = await routes();
    for (let i = 0; i < 4; i++) expect((await POST(upload([{ name: "s.png", bytes: PNG }], "203.0.113.20"))).status).toBe(200);
    const blocked = await POST(upload([{ name: "s.png", bytes: PNG }], "203.0.113.20"));
    expect(blocked.status).toBe(429);
  });

  it("P1 #6: invalid 400/415 requests never consume per-IP or shared hourly quota", async () => {
    const { POST } = await routes();
    // 45 invalid requests (> 40/hr process quota and > 4/min per-IP limit) must all fail with 400/415, never 429
    for (let i = 0; i < 42; i++) {
      const invalidReq = i % 3 === 0
        ? new Request("http://localhost/api/vision", {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.5" },
            body: "{}",
          })
        : i % 3 === 1
          ? upload([{ name: "bad.png", bytes: PNG, field: "wrong" }], "198.51.100.5")
          : upload([{ name: "fake.png", bytes: new TextEncoder().encode("not-an-image") }], "198.51.100.5");
      const res = await POST(invalidReq);
      expect([400, 415]).toContain(res.status);
    }
    expect(vision.transcribe).not.toHaveBeenCalled();

    // Shared hourly quota & per-IP quota remain intact for a real valid request
    const valid = await POST(upload([{ name: "real.png", bytes: PNG }], "198.51.100.5"));
    expect(valid.status).toBe(200);
    expect(vision.transcribe).toHaveBeenCalledTimes(1);
  });

  it("P2 #1: valid PNG in the 64 KiB overshoot band (> 8 MiB, <= 8 MiB + 64 KiB) returns 413 without consuming quota", async () => {
    const { POST } = await routes();
    const oversizedPng = new Uint8Array(8 * 1024 * 1024 + 1024);
    oversizedPng.set(PNG, 0);
    for (let i = 0; i < 6; i++) {
      const res = await POST(upload([{ name: "big.png", bytes: oversizedPng }], "198.51.100.77"));
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ code: "TOO_LARGE" });
    }
    expect(vision.transcribe).not.toHaveBeenCalled();

    // Per-IP quota (4/min) was NOT consumed by the six 413 rejections
    const ok = await POST(upload([{ name: "small.png", bytes: PNG }], "198.51.100.77"));
    expect(ok.status).toBe(200);
    expect(vision.transcribe).toHaveBeenCalledTimes(1);
  });
});
