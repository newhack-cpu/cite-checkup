import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expandQuery, hybridRetrieve, rerankEvidence } from "../assist";
import { ClaimError } from "../errors";
import { checkClaim } from "../index";
import * as io from "../io";
import { chunkEvidence, retrieveEvidence } from "../retrieval";
import * as sources from "../sources";

beforeEach(() => {
  vi.stubEnv("DEEPSEEK_API_KEY", "test-only-secret");
  vi.stubEnv("DEEPSEEK_BASE_URL", "https://api.deepseek.com");
  vi.stubEnv("DEEPSEEK_MODEL", "deepseek-flash");
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const call = (name: string, args: unknown) => Response.json({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });

/** 按请求里强制调用的工具名分发模拟回复，并记下每次请求 */
function model(handlers: Record<string, (body: { messages: { content: string }[]; tools: { function: { parameters: unknown } }[] }, signal: AbortSignal) => Response | Promise<Response>>) {
  const requests: { tool: string; user: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const tool = body.tool_choice.function.name as string;
    requests.push({ tool, user: body.messages[1].content });
    const handler = handlers[tool];
    if (!handler) throw new Error(`unexpected tool ${tool}`);
    return handler(body, init.signal!);
  }));
  return requests;
}

// 12 段左右的英文材料：中间一段是要找的结果，其余是无关内容（都带 "morning"，所以候选会超过 6 段、需要重排）
const FILLER = "The archive also lists pottery fragments that staff catalogued each morning in the storage rooms. ";
const RESULT = "Participants who slept more than seven hours recalled more words the next morning than those who slept less than five hours.";
const DOCUMENT = `${FILLER.repeat(40)}\n${RESULT}\n${FILLER.repeat(40)}`;
const chunks = chunkEvidence(DOCUMENT, "source-1");
const target = chunks.find((chunk) => chunk.text.includes(RESULT))!;
const CLAIM = "睡眠时间长的人第二天记住的单词更多";

describe("model-assisted retrieval steps", () => {
  it("uses only validated search terms from query expansion", async () => {
    model({ expand_query: () => call("expand_query", { terms: ["sleep duration", "word recall", "睡眠时长", "word recall", "  next   morning "] }) });
    expect(await expandQuery(CLAIM, new AbortController().signal)).toEqual(["sleep duration", "word recall", "睡眠时长", "next morning"]);
  });

  it.each([
    [{ terms: ["https://evil.invalid"] }],
    [{ terms: ["sleep"], verdict: "supported" }],
    [{ terms: [] }],
  ])("rejects malformed or out-of-scope expansions (case %#)", async (args) => {
    model({ expand_query: () => call("expand_query", args) });
    await expect(expandQuery(CLAIM, new AbortController().signal)).rejects.toThrow();
  });

  it("rejects reranking that invents or repeats passage ids", async () => {
    const candidates = chunks.slice(0, 3);
    for (const ranking of [[{ chunkId: "source-1-c99", relevance: 3 }], [{ chunkId: candidates[0].id, relevance: 3 }, { chunkId: candidates[0].id, relevance: 1 }], [{ chunkId: candidates[0].id, relevance: 7 }]]) {
      model({ rank_evidence: () => call("rank_evidence", { ranking }) });
      await expect(rerankEvidence(CLAIM, candidates, new AbortController().signal)).rejects.toThrow();
    }
  });
});

describe("hybrid retrieval", () => {
  it("finds an English passage for a Chinese claim through expansion, then lets reranking order the pool", async () => {
    expect(retrieveEvidence(CLAIM, chunks)).toEqual([]); // 纯词面检索对跨语言论断无能为力
    const requests = model({
      expand_query: () => call("expand_query", { terms: ["sleep duration", "words recalled", "next morning", "睡眠时长"] }),
      rank_evidence: (body) => {
        const ids = (JSON.parse(body.messages[1].content) as { passages: { chunkId: string }[] }).passages.map((p) => p.chunkId);
        return call("rank_evidence", { ranking: ids.map((id) => ({ chunkId: id, relevance: id === target.id ? 3 : 0 })) });
      },
    });
    const result = await hybridRetrieve(CLAIM, chunks, new AbortController().signal);
    expect(result.method).toBe("hybrid-v1");
    expect(result.chunks[0].id).toBe(target.id);
    expect(result.expansion).toContain("sleep duration");
    expect(requests.map((r) => r.tool)).toEqual(["expand_query", "rank_evidence"]);
    expect(requests[1].user).not.toContain("test-only-secret");
  });

  it("falls back to plain BM25 order and says so when both model steps fail", async () => {
    model({ expand_query: () => new Response("busy", { status: 503 }), rank_evidence: () => call("rank_evidence", { ranking: [{ chunkId: "made-up", relevance: 3 }] }) });
    const result = await hybridRetrieve("Participants slept more than seven hours and recalled more words.", chunks, new AbortController().signal);
    expect(result.method).toBe("bm25-en-zh-v1");
    expect(result.chunks[0].id).toBe(target.id);
    expect(result.warnings.join("")).toMatch(/查询扩展.*未完成/);
  });

  it("keeps the original BM25 results after the expansion deadline", async () => {
    vi.useFakeTimers();
    const requests = model({ expand_query: () => new Promise(() => {}) });
    const claim = "Participants slept more than seven hours and recalled more words.";
    const signal = new AbortController().signal;
    const expected = retrieveEvidence(claim, chunks);
    expect(expected[0].id).toBe(target.id);
    const pending = expect(hybridRetrieve(claim, chunks, signal, { rerank: false, vector: false })).resolves.toMatchObject({
      method: "bm25-en-zh-v1", chunks: expected, warnings: [expect.stringMatching(/查询扩展.*超时.*原论断/)],
    });
    await Promise.all([pending, vi.advanceTimersByTimeAsync(12_000)]);
    expect(signal.aborted).toBe(false);
    expect(requests.map(r => r.tool)).toEqual(["expand_query"]);
  });

  it("keeps the fused candidates in their original order after the reranking deadline", async () => {
    vi.useFakeTimers();
    const requests = model({ rank_evidence: () => new Promise(() => {}) });
    const options = { expansion: ["morning", "words recalled"], vector: false };
    const signal = new AbortController().signal;
    const baseline = await hybridRetrieve(CLAIM, chunks, signal, { ...options, rerank: false });
    expect(baseline.candidates).toBeGreaterThan(6);
    expect(baseline.chunks.some(c => c.id === target.id)).toBe(true);
    const pending = expect(hybridRetrieve(CLAIM, chunks, signal, options)).resolves.toMatchObject({
      ...baseline, warnings: [expect.stringMatching(/重排.*超时.*排序/)],
    });
    await Promise.all([pending, vi.advanceTimersByTimeAsync(20_000)]);
    expect(signal.aborted).toBe(false);
    expect(requests.map(r => r.tool)).toEqual(["rank_evidence"]);
  });

  it.each(["expand_query", "rank_evidence"])("propagates caller cancellation while %s is pending", async tool => {
    const controller = new AbortController();
    let inner: AbortSignal | undefined;
    const requests = model({ [tool]: (_body, signal) => {
      inner = signal;
      return new Promise(() => {});
    } });
    const options = { expansion: tool === "rank_evidence" ? ["morning"] : undefined, vector: false };
    const pending = hybridRetrieve(CLAIM, chunks, controller.signal, options);
    await Promise.resolve(); // Let retrieval enter reranking after awaiting the vector leg.
    expect(requests.map(r => r.tool)).toEqual([tool]);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(inner?.aborted).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("keeps the service-wide deadline fatal even when a retrieval step still has time", async () => {
    vi.useFakeTimers();
    vi.spyOn(sources, "fetchDoiEvidence").mockImplementation(async doi => {
      await new Promise(resolve => setTimeout(resolve, 80_000));
      return { text: DOCUMENT, warnings: [], source: {
        id: "source-1", kind: "europepmc_fulltext", scope: "full_text", doi,
        label: "Test full text", totalChars: DOCUMENT.length, retrievedAt: new Date().toISOString(),
      } };
    });
    const requests = model({ expand_query: () => new Promise(() => {}) });
    const pending = expect(checkClaim({ claim: CLAIM, doi: "10.1234/timeout" })).resolves.toMatchObject({
      status: "incomplete", verdict: null, errorCode: "TIMEOUT", citations: [], coverage: { totalChunks: chunks.length },
    });
    await Promise.all([pending, vi.advanceTimersByTimeAsync(85_000)]);
    expect(requests.map(r => r.tool)).toEqual(["expand_query"]);
  });

  it("does not downgrade an unexpected claim error into a retrieval warning", async () => {
    const error = new ClaimError("INVALID_MODEL_RESPONSE", "injected validation failure");
    vi.spyOn(io, "withDeadline").mockRejectedValueOnce(error);
    await expect(hybridRetrieve(CLAIM, chunks, new AbortController().signal, { vector: false })).rejects.toBe(error);
  });

  it("is used by claim checking for long material and is reported in coverage", async () => {
    const requests = model({
      expand_query: () => call("expand_query", { terms: ["sleep duration", "words recalled", "next morning"] }),
      rank_evidence: (body) => {
        const ids = (JSON.parse(body.messages[1].content) as { passages: { chunkId: string }[] }).passages.map((p) => p.chunkId);
        return call("rank_evidence", { ranking: ids.map((id) => ({ chunkId: id, relevance: id === target.id ? 3 : 1 })) });
      },
      judge_claim: () => call("judge_claim", { verdict: "supported", explanation: "结果段落说明睡眠更长者次日回忆的单词更多。", citations: [{ sourceId: "source-1", chunkId: target.id, quote: RESULT }] }),
    });
    const result = await checkClaim({ claim: CLAIM, evidenceText: DOCUMENT });
    expect(result).toMatchObject({ status: "complete", verdict: "supported", coverage: { method: "hybrid-v1", expansion: ["sleep duration", "words recalled", "next morning"] } });
    expect(result.chunks[0].id).toBe(target.id);
    expect(requests.map((r) => r.tool)).toEqual(["expand_query", "rank_evidence", "judge_claim"]);
  });
});
