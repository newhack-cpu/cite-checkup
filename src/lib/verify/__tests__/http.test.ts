import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.doUnmock("node:dns/promises");
});

describe("JSON upstream integrity", () => {
  it("does not cache a malformed 200 response", async () => {
    let attempt = 0;
    vi.stubGlobal("fetch", async () => ++attempt === 1
      ? new Response("not JSON", { status: 200 })
      : Response.json({ valid: true }));
    const { getJson, UpstreamError } = await import("../http");
    await expect(getJson("https://metadata.example/work", { retries: 0 })).rejects.toBeInstanceOf(UpstreamError);
    await expect(getJson("https://metadata.example/work")).resolves.toMatchObject({ json: { valid: true } });
  });

  it("passes cancellation to a running request without retrying", async () => {
    const controller = new AbortController();
    let calls = 0;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      calls++;
      controller.abort();
      init.signal?.throwIfAborted();
      return Response.json({ valid: true });
    });
    const { getJson } = await import("../http");
    await expect(getJson("https://metadata.example/work", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(1);
  });

  it("caps Retry-After sleep at 10s and cancels 429 response bodies", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    let cancelled = false;
    let attempt = 0;
    vi.stubGlobal("fetch", async () => {
      attempt++;
      if (attempt === 1) {
        const stream = new ReadableStream({
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, { status: 429, headers: { "retry-after": "86400" } });
      }
      return Response.json({ ok: true });
    });
    const { getJson, MAX_RETRY_AFTER_MS } = await import("../http");
    const pending = getJson("https://metadata.example/retry-cap", { retries: 1 });
    await vi.runAllTimersAsync();
    const res = await pending;
    expect(res.json).toEqual({ ok: true });
    expect(cancelled).toBe(true);
    const delays = setTimeoutSpy.mock.calls.map((c) => Number(c[1])).filter((n) => Number.isFinite(n));
    expect(Math.max(...delays)).toBeLessThanOrEqual(MAX_RETRY_AFTER_MS);
  });

  it("rejects oversized responses without reading unbounded bytes into RAM", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(65);
    let pulls = 0;
    vi.stubGlobal("fetch", async () => {
      const stream = new ReadableStream({
        pull(controller) {
          pulls++;
          if (pulls > 10) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
      });
      return new Response(stream, { status: 200 });
    });
    const { getJson, UpstreamError } = await import("../http");
    await expect(getJson("https://metadata.example/huge", { retries: 0, maxBytes: 128 * 1024 })).rejects.toBeInstanceOf(UpstreamError);
    expect(pulls).toBeLessThanOrEqual(4);
  });

  it("blocks off-host SSRF redirects in getJson / doiCsl", async () => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      requested.push(input);
      return new Response(null, { status: 303, headers: { location: "http://[::ffff:169.254.169.254]/latest/meta-data/" } });
    });
    const { doiCsl } = await import("../sources/doi");
    const { UpstreamError } = await import("../http");
    await expect(doiCsl("10.9999/ssrf")).rejects.toBeInstanceOf(UpstreamError);
    expect(requested).toEqual(["https://doi.org/10.9999/ssrf"]);
  });

  it("blocks same-origin redirects containing embedded credentials without retrying", async () => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      requested.push(input);
      return new Response(null, { status: 302, headers: { location: "https://user:pass@metadata.example/secret" } });
    });
    const { getJson, UpstreamError } = await import("../http");
    await expect(getJson("https://metadata.example/start", { retries: 3 })).rejects.toThrow(UpstreamError);
    expect(requested).toEqual(["https://metadata.example/start"]);
  });

  it("P0 #1: follows doi.org -> data.crosscite.org under Clash fake-IP (198.18.x.x) when proxy is set, blocks when unset or literal IP", async () => {
    vi.doMock("node:dns/promises", () => ({
      lookup: vi.fn(async () => [{ address: "198.18.0.46", family: 4 }]),
    }));
    const clearProxy = () => {
      for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
        vi.stubEnv(key, "");
      }
    };
    const cslBody = {
      DOI: "10.48550/arxiv.1706.03762",
      title: "Attention Is All You Need",
      author: [{ family: "Vaswani", given: "Ashish" }],
      issued: { "date-parts": [[2017]] },
    };
    vi.stubGlobal("fetch", async (input: string) => {
      if (input === "https://doi.org/10.48550/arxiv.1706.03762") {
        return new Response(null, { status: 302, headers: { location: "https://data.crosscite.org/10.48550%2Farxiv.1706.03762" } });
      }
      if (input === "https://data.crosscite.org/10.48550%2Farxiv.1706.03762") {
        return Response.json(cslBody);
      }
      if (input === "https://doi.org/10.9999/literal-fakeip") {
        return new Response(null, { status: 302, headers: { location: "http://198.18.0.1/secret" } });
      }
      throw new Error(`Unexpected fetch: ${input}`);
    });

    // Without outbound proxy: DNS 198.18.0.46 is blocked
    clearProxy();
    const { doiCsl } = await import("../sources/doi");
    const { UpstreamError } = await import("../http");
    await expect(doiCsl("10.48550/arxiv.1706.03762")).rejects.toBeInstanceOf(UpstreamError);

    // With HTTP_PROXY set: DNS 198.18.0.46 for data.crosscite.org succeeds, while literal http://198.18.0.1/ stays blocked
    vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:7890");
    const ok = await doiCsl("10.48550/arxiv.1706.03762");
    expect(ok.record?.title).toBe("Attention Is All You Need");
    await expect(doiCsl("10.9999/literal-fakeip")).rejects.toBeInstanceOf(UpstreamError);
  });
});
