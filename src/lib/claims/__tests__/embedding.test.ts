import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hybridRetrieve } from "../assist";
import { checkClaim } from "../index";
import { chunkEvidence, retrieveEvidence } from "../retrieval";
import type { EvidenceChunk } from "../types";

// 向量模型用替身：测试只关心这一路召回怎样并进混合检索，不加载真实模型
const vector = vi.hoisted(() => ({
  available: true,
  rank: undefined as undefined | ((claim: string, chunks: EvidenceChunk[], limit: number) => Promise<EvidenceChunk[] | null>),
}));
vi.mock("../embedding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../embedding")>()),
  embeddingAvailable: () => vector.available,
  rankByEmbedding: (claim: string, chunks: EvidenceChunk[], limit: number) => vector.rank!(claim, chunks, limit),
}));

beforeEach(() => {
  vi.stubEnv("DEEPSEEK_API_KEY", "test-only-secret");
  vi.stubEnv("DEEPSEEK_BASE_URL", "https://api.deepseek.com");
  vi.stubEnv("DEEPSEEK_MODEL", "deepseek-flash");
  vector.available = true;
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const call = (name: string, args: unknown) => Response.json({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
function model(handlers: Record<string, (body: { messages: { content: string }[] }) => Response>) {
  const tools: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const tool = body.tool_choice.function.name as string;
    tools.push(tool);
    return handlers[tool](body);
  }));
  return tools;
}

const FILLER = "The archive also lists pottery fragments that staff catalogued each morning in the storage rooms. ";
const RESULT = "Participants who slept more than seven hours recalled more words the next morning than those who slept less than five hours.";
const DOCUMENT = `${FILLER.repeat(40)}\n${RESULT}\n${FILLER.repeat(40)}`;
const chunks = chunkEvidence(DOCUMENT, "source-1");
const target = chunks.find((chunk) => chunk.text.includes(RESULT))!;
const CLAIM = "睡眠时间长的人第二天记住的单词更多";
/** 语义相似度的替身：把目标片段排第一，其余按原顺序 */
const semantic = async (_claim: string, all: EvidenceChunk[], limit: number) =>
  [{ ...target, score: 0.9 }, ...all.filter((chunk) => chunk.id !== target.id).map((chunk) => ({ ...chunk, score: 0.5 }))].slice(0, limit);

describe("vector recall in hybrid retrieval", () => {
  it("still finds the English passage for a Chinese claim when both model steps fail", async () => {
    expect(retrieveEvidence(CLAIM, chunks)).toEqual([]); // 词面检索一个词都对不上
    vector.rank = semantic;
    model({ expand_query: () => new Response("busy", { status: 503 }), rank_evidence: () => new Response("busy", { status: 503 }) });
    const result = await hybridRetrieve(CLAIM, chunks, new AbortController().signal);
    expect(result.method).toBe("hybrid-v2");
    expect(result.embedding).toBe("multilingual-e5-small");
    expect(result.chunks[0].id).toBe(target.id);
    expect(result.warnings.join("")).toMatch(/查询扩展.*未完成/);
  });

  it("merges the vector list with the lexical lists before reranking", async () => {
    vector.rank = semantic;
    let pooled: string[] = [];
    const tools = model({
      expand_query: () => call("expand_query", { terms: ["pottery fragments", "storage rooms"] }), // 扩展词故意带偏，目标片段只能靠向量一路进候选
      rank_evidence: (body) => {
        pooled = (JSON.parse(body.messages[1].content) as { passages: { chunkId: string }[] }).passages.map((p) => p.chunkId);
        return call("rank_evidence", { ranking: pooled.map((id) => ({ chunkId: id, relevance: id === target.id ? 3 : 0 })) });
      },
    });
    const result = await hybridRetrieve(CLAIM, chunks, new AbortController().signal);
    expect(tools).toEqual(["expand_query", "rank_evidence"]);
    expect(pooled).toContain(target.id);
    expect(result.chunks[0].id).toBe(target.id);
    expect(result.method).toBe("hybrid-v2");
  });

  it("carries on without the vector list and says so when embedding fails", async () => {
    vector.rank = async () => { throw new Error("onnx runtime crashed"); };
    model({ expand_query: () => call("expand_query", { terms: ["sleep duration", "words recalled", "next morning"] }), rank_evidence: () => new Response("busy", { status: 503 }) });
    const result = await hybridRetrieve(CLAIM, chunks, new AbortController().signal);
    expect(result.method).toBe("hybrid-v1");
    expect(result.embedding).toBeUndefined();
    expect(result.chunks.map((chunk) => chunk.id)).toContain(target.id);
    expect(result.warnings.join("")).toMatch(/向量召回未完成/);
  });

  it("is skipped silently when no embedding model is installed", async () => {
    vector.available = false;
    vector.rank = async () => { throw new Error("must not be called"); };
    model({ expand_query: () => call("expand_query", { terms: ["sleep duration", "words recalled"] }), rank_evidence: () => new Response("busy", { status: 503 }) });
    const result = await hybridRetrieve(CLAIM, chunks, new AbortController().signal);
    expect(result.method).toBe("hybrid-v1");
    expect(result.warnings.join("")).not.toMatch(/向量/);
  });

  it("is reported in claim coverage", async () => {
    vector.rank = semantic;
    model({
      expand_query: () => call("expand_query", { terms: ["sleep duration"] }),
      rank_evidence: (body) => {
        const ids = (JSON.parse(body.messages[1].content) as { passages: { chunkId: string }[] }).passages.map((p) => p.chunkId);
        return call("rank_evidence", { ranking: ids.map((id) => ({ chunkId: id, relevance: id === target.id ? 3 : 1 })) });
      },
      judge_claim: () => call("judge_claim", { verdict: "supported", explanation: "结果段落说明睡眠更长者次日回忆的单词更多。", citations: [{ sourceId: "source-1", chunkId: target.id, quote: RESULT }] }),
    });
    const result = await checkClaim({ claim: CLAIM, evidenceText: DOCUMENT });
    expect(result).toMatchObject({ status: "complete", verdict: "supported", coverage: { method: "hybrid-v2", embedding: "multilingual-e5-small" } });
  });
});

describe("embedding helpers", () => {
  it("encodes mostly-English passages whole and splits long Chinese passages into overlapping windows", async () => {
    const { embeddingWindows } = await vi.importActual<typeof import("../embedding")>("../embedding");
    const english = RESULT.repeat(9);
    expect(embeddingWindows(english)).toEqual([english]);
    const chinese = "研究发现睡眠时间与次日的词语回忆成绩有关。".repeat(60);
    const windows = embeddingWindows(chinese);
    expect(windows.length).toBeGreaterThan(2);
    expect(Math.max(...windows.map((w) => w.length))).toBeLessThanOrEqual(420);
    expect(windows[0]).toBe(chinese.slice(0, 420));
    expect(chinese.endsWith(windows.at(-1)!)).toBe(true);
  });

  it("reports the model as unavailable when it is switched off", async () => {
    const actual = await vi.importActual<typeof import("../embedding")>("../embedding");
    vi.stubEnv("EMBEDDING_MODEL_DIR", "off");
    expect(actual.embeddingAvailable()).toBe(false);
    expect(await actual.rankByEmbedding("任意论断", chunks, 3, new AbortController().signal)).toBeNull();
  });

  it("stratifies windows and covers every position once, including the last paragraph", async () => {
    const { windowOrder } = await vi.importActual<typeof import("../embedding")>("../embedding");
    for (const n of [0, 1, 3, 8, 9, 17, 59, 240]) {
      const items = Array.from({ length: n }, (_, i) => ({ ...chunks[0], id: String(i), text: "段".repeat(780) }));
      const order = windowOrder(items);
      expect(order).toHaveLength(2 * n);
      expect(new Set(order.slice(0, n).map(x => x.index)).size).toBe(n);
      expect(new Set(order.slice(n).map(x => x.index)).size).toBe(n);
      if (n) expect(order.slice(0, 8).map(x => x.index)).toEqual(expect.arrayContaining([0, n - 1]));
    }
  });

  it("returns only scored batches with a partial coverage callback and respects cancellation", async () => {
    const { scoreWindows } = await vi.importActual<typeof import("../embedding")>("../embedding");
    const all = Array.from({ length: 49 }, (_, i) => ({ ...chunks[0], id: String(i), start: i, text: String(i) }));
    const encode = async (texts: string[]) => [Float32Array.of(1), ...texts.map(s => Float32Array.of(Number(s.slice(9)) / 50))];
    const partial = vi.fn(), signal = new AbortController().signal;
    const result = await scoreWindows(all, 10, signal, encode, { budgetMs: -1, partial });
    expect(partial).toHaveBeenCalledWith(8, 8, 49);
    expect(result).toHaveLength(8);
    expect(result[0].id).toBe("48");
    const full = await scoreWindows(all, 4, signal, encode);
    expect(full.map(c => c.id)).toEqual(["48", "47", "46", "45"]);
    const ctl = new AbortController();
    await expect(scoreWindows(all, 5, ctl.signal, async batch => {
      ctl.abort(); return encode(batch);
    })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("does not commit aborted or dimensionally invalid batches, and bounds a partially completed cache", async () => {
    const { embedWithCache } = await vi.importActual<typeof import("../embedding")>("../embedding");
    const cache = new Map<string, Float32Array>();
    const ctl = new AbortController();
    const model = vi.fn(async (batch: string[]) => {
      if (batch.includes("row20")) ctl.abort();
      return { data: new Float32Array(batch.length), dims: [batch.length, 1] };
    });
    await expect(embedWithCache(model, Array.from({ length: 32 }, (_, n) => "row" + n), ctl.signal, cache, 4))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(cache.size).toBe(4);
    const keys = Array.from(cache.keys());
    await expect(embedWithCache(async () => ({ data: [], dims: [1, 2] }), ["missing"], new AbortController().signal, cache, 4))
      .rejects.toThrow("维度");
    expect(Array.from(cache.keys())).toEqual(keys);
  });

  it("snapshots cached vectors before awaiting the model so concurrent FIFO eviction never yields undefined", async () => {
    const { embedWithCache } = await vi.importActual<typeof import("../embedding")>("../embedding");
    const sharedCache = new Map<string, Float32Array>();
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });

    const model = vi.fn(async (batch: string[]) => {
      if (batch.includes("reqA-miss")) await gateA;
      const data = new Float32Array(batch.length * 2);
      batch.forEach((text, i) => {
        data[i * 2] = text.length;
        data[i * 2 + 1] = i + 1;
      });
      return { data, dims: [batch.length, 2] };
    });

    const signal = new AbortController().signal;
    // Warm the cache with "shared-hit"
    const warm = await embedWithCache(model, ["shared-hit"], signal, sharedCache, 3);
    expect(warm[0]).toBeInstanceOf(Float32Array);

    // Request A hits "shared-hit" in cache, then awaits "reqA-miss"
    const reqA = embedWithCache(model, ["shared-hit", "reqA-miss"], signal, sharedCache, 3);
    // While A is awaiting, Request B inserts 4 new keys and evicts "shared-hit" via FIFO (cacheLimit = 3)
    const reqB = await embedWithCache(model, ["b1", "b2", "b3", "b4"], signal, sharedCache, 3);
    expect(reqB).toHaveLength(4);
    expect(sharedCache.size).toBe(3);

    releaseA();
    const resA = await reqA;
    expect(resA).toHaveLength(2);
    expect(resA[0]).toBeInstanceOf(Float32Array);
    expect(resA[0].length).toBe(2);
    expect(resA[1]).toBeInstanceOf(Float32Array);
    expect(resA[1].length).toBe(2);
  });

  it("sanitizes embedding load errors so internal server filesystem paths never leak publicly", async () => {
    const { sanitizeEmbeddingError } = await vi.importActual<typeof import("../embedding")>("../embedding");
    const pathErrors = [
      Object.assign(new Error("ENOENT: no such file or directory, open '/app/models/multilingual-e5-small/onnx/model_quantized.onnx'"), { code: "ENOENT" }),
      Object.assign(new Error("Cannot find module '/app/node_modules/onnxruntime-node/bin/napi-v3/linux/x64/onnxruntime_binding.node'"), { code: "ERR_MODULE_NOT_FOUND" }),
      new Error("dlopen failed for C:\\Users\\Darks\\projects\\cite-checkup\\node_modules\\onnxruntime.dll"),
      new Error("Unexpected internal failure at /var/task/secret/path"),
    ];
    for (const err of pathErrors) {
      const sanitized = sanitizeEmbeddingError(err);
      expect(sanitized).not.toMatch(/\/app\/|\/var\/|C:\\|node_modules|model_quantized|onnxruntime_binding/i);
      expect(sanitized.length).toBeGreaterThan(5);
    }
  });
});

describe("cancellation while vector recall is still running", () => {
  it("rejects once for the caller and leaves no unhandled rejection behind", async () => {
    // 2026-11-12 审查复现：向量召回和查询扩展同时进行，取消时扩展先抛错，向量那一路的拒绝没人接
    vector.rank = () => new Promise(() => {}); // 向量一直没算完
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    })));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const controller = new AbortController();
      const pending = hybridRetrieve(CLAIM, chunks, controller.signal);
      setTimeout(() => controller.abort(), 10);
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
