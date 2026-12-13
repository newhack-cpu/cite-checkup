import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaimResult } from "@/lib/claims/types";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseReferenceList } from "@/lib/verify/extract";
import type { RefResult } from "@/lib/verify/types";

const calls = vi.hoisted(() => ({ verify: vi.fn(), claim: vi.fn() }));
vi.mock("@/lib/verify/verify", () => ({ verifyAll: calls.verify }));
vi.mock("@/lib/claims", async (original) => ({ ...(await original<typeof import("@/lib/claims")>()), checkClaim: calls.claim }));

const citation = "Miller, G. (1956). The magical number seven. Psychological Review, 63(2), 81–97. doi:10.1037/h0043158";
let identity = 0;

/** 让 SDK 客户端的请求直接交给路由处理，不起真实服务 */
async function connect(ip = `mcp-test-${++identity}`) {
  const route = await import("./route");
  const handlers: Record<string, (r: Request) => Promise<Response>> = { POST: route.POST, GET: route.GET, DELETE: route.DELETE };
  const fetchLike = async (url: string | URL, init?: RequestInit) => {
    const request = new Request(url, init);
    request.headers.set("x-forwarded-for", ip);
    const handler = handlers[request.method];
    return handler ? handler(new Request(request, { headers: request.headers })) : new Response(null, { status: 405 });
  };
  const client = new Client({ name: "route-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("http://localhost/api/mcp"), { fetch: fetchLike }));
  return client;
}

afterEach(() => {
  calls.verify.mockReset();
  calls.claim.mockReset();
});

describe("MCP over Streamable HTTP", () => {
  it("lists the same two tools as the stdio server", async () => {
    const client = await connect();
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["check_claim", "verify_references"]);
    await client.close();
  });

  it("verifies references through the shared engine and returns structured results", async () => {
    calls.verify.mockImplementation(async (refs: unknown[], onResult: (r: RefResult) => void) => {
      onResult({ index: 1, raw: citation, verdict: "verified", confidence: 1, summary: "已核实：与数据库记录一致（来源：Crossref）", issues: [], notes: [], fields: [], steps: [], parsed: parseReferenceList(citation)[0] } as RefResult);
    });
    const client = await connect();
    const result = await client.callTool({ name: "verify_references", arguments: { references: citation } });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { total: number; counts: Record<string, number> }).counts.verified).toBe(1);
    expect(JSON.stringify(result.content)).toContain("已核实");
    await client.close();
  });

  it("rate-limits check_claim per caller across requests", async () => {
    calls.claim.mockImplementation(async ({ claim }: { claim: string }): Promise<ClaimResult> => ({
      status: "complete", claim, verdict: "supported", explanation: "ok",
      citations: [{ sourceId: "source-1", chunkId: "source-1-c1", quote: "材料", start: 0, end: 2 }],
      chunks: [{ sourceId: "source-1", id: "source-1-c1", text: "材料", start: 0, end: 2, score: 1 }],
      source: { id: "source-1", kind: "user_provided", label: "自备材料", scope: "user_provided_text",
        totalChars: 2, retrievedAt: "2026-01-01T00:00:00Z" }, warnings: [], model: "m",
      coverage: { scope: "user_provided_text", retrievedChunks: 1, totalChunks: 1, retrievedChars: 2, method: "all-chunks" },
    }));
    const client = await connect("same-caller");
    const outcomes = [];
    for (let i = 0; i < 7; i++) outcomes.push(await client.callTool({ name: "check_claim", arguments: { claim: `论断 ${i}`, evidence_text: "材料" } }));
    expect(outcomes.slice(0, 6).every((r) => !r.isError)).toBe(true);
    expect(outcomes[0].structuredContent).toMatchObject({ coverage: { retrievedChunks: 1, totalChunks: 1 } });
    expect(outcomes[6].isError).toBe(true);
    expect(JSON.stringify(outcomes[6].content)).toContain("每分钟最多 6 次");
    await client.close();
  });

  it.each([
    { references: citation, ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`extra${i}`, "x"])) },
    { references: citation, extra: Array.from({ length: 15 }, () => "x") },
  ])("rejects more than 16 input members before invoking the tool", async (arguments_) => {
    const client = await connect();
    const result = await client.callTool({ name: "verify_references", arguments: arguments_ });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("maximum of 16 elements");
    expect(calls.verify).not.toHaveBeenCalled();
    expect(calls.claim).not.toHaveBeenCalled();
    await client.close();
  });

  it("answers a browser GET with usage, rejects oversized and malformed bodies, and caps messages per minute", async () => {
    const route = await import("./route");
    const get = await route.GET();
    expect(get.status).toBe(405);
    expect((await get.json()).usage).toContain("verify_references");
    const big = await route.POST(new Request("http://localhost/api/mcp", { method: "POST", headers: { "x-forwarded-for": "big", "content-length": String(600 * 1024) }, body: "{}" }));
    expect(big.status).toBe(413);
    const bad = await route.POST(new Request("http://localhost/api/mcp", { method: "POST", headers: { "x-forwarded-for": "bad" }, body: "{not json" }));
    expect(bad.status).toBe(400);
    let last = 200;
    for (let i = 0; i < 31; i++) {
      const r = await route.POST(new Request("http://localhost/api/mcp", { method: "POST", headers: { "x-forwarded-for": "flood", accept: "application/json, text/event-stream", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "ping" }) }));
      last = r.status;
    }
    expect(last).toBe(429);
  });

  it("answers stateless browser JSON-RPC tools/list requests directly", async () => {
    const route = await import("./route");
    const response = await route.POST(new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "x-forwarded-for": `direct-list-${++identity}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }));
    expect(response.status).toBe(200);
    const body = await response.json() as { result?: { tools?: { name: string }[] } };
    expect(body.result?.tools?.map((t) => t.name).sort()).toEqual(["check_claim", "verify_references"]);
  });

  it("rejects JSON-RPC batch arrays with 400 and rejects non-numeric Content-Length", async () => {
    const route = await import("./route");
    const batch = await route.POST(new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "x-forwarded-for": `batch-${++identity}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" }]),
    }));
    expect(batch.status).toBe(400);

    const nonNumeric = await route.POST(new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "x-forwarded-for": `nan-${++identity}`, "content-length": "notanumber" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }));
    expect(nonNumeric.status).toBe(400);
  });

  it("stream-bounds chunked bodies above 512 KiB and cancels the stream before buffering", async () => {
    const route = await import("./route");
    let cancelled = false;
    let chunks = 0;
    const input = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunks++ < 12) controller.enqueue(new Uint8Array(64 * 1024).fill(32));
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "x-forwarded-for": `chunked-${++identity}` },
      body: input,
      duplex: "half",
    } as RequestInit);
    const res = await route.POST(req);
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(chunks).toBeLessThanOrEqual(10);
  });

  it("propagates HTTP request abort to in-flight tool execution and enforces verify_references concurrency cap", async () => {
    const route = await import("./route");
    const resolvers: (() => void)[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    calls.verify.mockImplementation(async (_refs: unknown[], _onResult: (r: RefResult) => void, opts?: { signal?: AbortSignal }) => {
      signals.push(opts?.signal);
      await new Promise<void>((resolve, reject) => {
        resolvers.push(resolve);
        opts?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    });
    const postVerify = (ip: string, signal?: AbortSignal) => route.POST(new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "x-forwarded-for": ip, accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "verify_references", arguments: { references: citation } } }),
      signal,
    }));

    // 3 concurrent calls fill the process-wide concurrency cap (max 3)
    const c1 = new AbortController();
    const p1 = postVerify(`conc-1-${++identity}`, c1.signal);
    const p2 = postVerify(`conc-2-${++identity}`);
    const p3 = postVerify(`conc-3-${++identity}`);
    await vi.waitFor(() => expect(resolvers).toHaveLength(3));

    // 4th concurrent call is rejected cleanly by verify_references concurrency cap
    const fourth = await postVerify(`conc-4-${++identity}`);
    expect(fourth.status).toBe(200);
    const fourthBody = await fourth.json() as { result?: { isError?: boolean; content?: { text: string }[] } };
    expect(fourthBody.result?.isError).toBe(true);
    expect(fourthBody.result?.content?.[0]?.text).toContain("上限");

    // Aborting HTTP request 1 aborts the in-flight verifyAll signal immediately
    c1.abort();
    const res1 = await p1;
    expect(res1.status).toBe(499);
    expect(signals[0]?.aborted).toBe(true);

    // Release remaining in-flight mocks
    resolvers.forEach((r) => r());
    await Promise.all([p2, p3]);
  });
});
