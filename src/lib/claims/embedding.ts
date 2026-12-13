// Server only. 论断检索的向量召回：在本机用 multilingual-e5-small（ONNX 量化版，384 维）把论断和证据片段编码成向量，按余弦相似度排序。
// 作用是补词面检索的短板：论断是中文、原文是英文，或者换了说法时，BM25 一个词都对不上。
// 模型在服务器本机运行：不需要密钥，论断和原文不会为了向量化发给第三方，同样的输入得到同样的排序。
// 模型文件不在仓库里，由 scripts/fetch-embedding-model.mjs 下载到 models/（Docker 构建时也运行它）。
// 没有模型文件、依赖加载失败或超时，都只是少这一路召回：返回 null，由调用方照旧用词面检索。这一步不产生任何结论。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { vectorExecutor } from "./vector-executor";
import type { EvidenceChunk } from "./types";

export const EMBEDDING_MODEL = "multilingual-e5-small";
/** 模型最多读 512 个词元：中文约一字一词元，1200 字的片段要切成小窗分别编码，取最相近的一窗 */
const WINDOW_CHARS = 420;
const WINDOW_OVERLAP = 60;
const BATCH = 16;
const CACHE_LIMIT = 4_000;

type Extractor = (texts: string[], signal: AbortSignal) => Promise<{ data: Float32Array | number[]; dims: number[] }>;

/** 模型目录：默认是工作目录下的 models/；EMBEDDING_MODEL_DIR 可改，设为 off 则关闭向量召回（单元测试用） */
function modelRoot(): string | null {
  const configured = process.env.EMBEDDING_MODEL_DIR?.trim();
  if (configured === "off") return null;
  return configured || join(process.cwd(), "models");
}

export function embeddingAvailable(): boolean {
  const root = modelRoot();
  return !!root && existsSync(join(root, EMBEDDING_MODEL, "onnx", "model_quantized.onnx"));
}

let loading: Promise<Extractor | null> | undefined;
let loadState: "idle" | "loading" | "ready" | "failed" = "idle";
let loadError: string | undefined;
let loadMs: number | undefined;

/**
 * 向量召回的运行状态，随 GET /api/claims 返回：部署后不用翻服务器日志就能看出这一路有没有真正在用。
 * off 关闭；missing 没有模型文件；idle 还没用过；loading / ready / failed 是加载情况，failed 附一句原因。
 */
export function embeddingStatus(): { model: string; state: "off" | "missing" | "idle" | "loading" | "ready" | "failed"; loadMs?: number; error?: string } {
  const state = modelRoot() === null ? "off" : !embeddingAvailable() ? "missing" : loadState;
  return { model: EMBEDDING_MODEL, state, ...(loadMs === undefined ? {} : { loadMs }), ...(state === "failed" && loadError ? { error: loadError } : {}) };
}

const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

/**
 * 将向量模型加载异常归类为可公开的安全诊断文本，绝不向 GET /api/claims 暴露服务器内部路径或原始异常消息。
 */
export function sanitizeEmbeddingError(error: unknown): string {
  const err = error as { name?: unknown; code?: unknown; message?: unknown } | null | undefined;
  const code = typeof err?.code === "string" ? err.code : "";
  const message = typeof err?.message === "string" ? err.message : String(error ?? "");
  const rawName = typeof err?.name === "string" && SAFE_ERROR_NAME.test(err.name) ? err.name : "Error";

  if (code === "ENOENT" || /\bENOENT\b|no such file or directory/i.test(message)) {
    return "ENOENT: 本地向量模型文件缺失或不可读";
  }
  if (code === "EACCES" || code === "EPERM" || /\b(?:EACCES|EPERM)\b|permission denied/i.test(message)) {
    return "EACCES: 本地向量模型文件无读取权限";
  }
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND" || /cannot find (?:module|package)/i.test(message)) {
    return "MODULE_NOT_FOUND: 向量运行时依赖缺失";
  }
  if (code === "ERR_DLOPEN_FAILED" || /onnx|dlopen|shared object|libonnx|glibcxx/i.test(message)) {
    return "RUNTIME_ERROR: ONNX 向量运行时初始化失败";
  }
  return `${rawName}: 本地向量模型加载失败`;
}

/** 进程内只加载一次；加载失败记一次日志，之后不再重试 */
function extractor(): Promise<Extractor | null> {
  if (loadState === "failed") return Promise.resolve(null);
  loading ??= (async () => {
    const root = modelRoot();
    if (!root || !embeddingAvailable()) return null;
    const started = Date.now();
    loadState = "loading";
    try {
      const options = { root, name: EMBEDDING_MODEL, threads: Math.min(2, availableParallelism()) };
      // Keep slow tokenizer / ONNX initialization off the HTTP event loop. An
      // explicit inline mode lets a maintainer benchmark the same model alone.
      const model: Extractor = process.env.EMBEDDING_EXECUTION === "inline"
        ? await (await import("./embedding-worker.mjs")).loadVectors(options)
        : await vectorExecutor(new Worker(join(process.cwd(), "src/lib/claims/embedding-worker.mjs"), {
          workerData: { ...options, type: "cite-vectors-v1" }, execArgv: [],
          env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
            /^(?:PATH|PATHEXT|SystemRoot|WINDIR|TMP|TEMP|TMPDIR|LANG|NODE_ENV)$/i.test(key))),
        }), error => {
          loadState = "failed";
          loadError = sanitizeEmbeddingError(error);
        });
      loadState = "ready";
      loadMs = Date.now() - started;
      return model;
    } catch (error) {
      loadState = "failed";
      loadError = sanitizeEmbeddingError(error);
      const internalDetail = `${(error as Error)?.name ?? "Error"}: ${String((error as Error)?.message ?? error).replace(/\s+/g, " ").slice(0, 240)}`;
      console.warn("[embedding] 向量模型加载失败，论断检索退回词面检索：", internalDetail);
      return null;
    }
  })();
  return loading;
}

const cache = new Map<string, Float32Array>();

export async function embedWithCache(
  model: Extractor,
  texts: string[],
  signal: AbortSignal,
  targetCache: Map<string, Float32Array> = cache,
  cacheLimit = CACHE_LIMIT,
): Promise<Float32Array[]> {
  const keys = texts.map((text) => createHash("sha1").update(text).digest("base64"));
  const local = new Map<string, Float32Array>();
  const missing: string[] = [];
  const seenMissing = new Set<string>();
  const textOf = new Map<string, string>();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (local.has(key)) continue;
    const hit = targetCache.get(key);
    if (hit) {
      local.set(key, hit);
    } else if (!seenMissing.has(key)) {
      seenMissing.add(key);
      missing.push(key);
      textOf.set(key, texts[i]);
    }
  }
  for (let i = 0; i < missing.length; i += BATCH) {
    if (i) await new Promise<void>(resolve => setImmediate(resolve));
    signal.throwIfAborted();
    const batch = missing.slice(i, i + BATCH);
    const output = await model(batch.map((key) => textOf.get(key)!), signal);
    signal.throwIfAborted();
    const width = output.dims[1];
    if (output.dims[0] !== batch.length || !Number.isSafeInteger(width) || width < 1 ||
        output.data.length !== batch.length * width) throw new Error("向量输出维度不匹配");
    batch.forEach((key, row) => {
      const vec = Float32Array.from(output.data.slice(row * width, (row + 1) * width));
      local.set(key, vec);
      targetCache.set(key, vec);
    });
    // Evict per batch. An interrupted long document must not leave a cache over
    // budget. This request already has its own references in local.
    for (const key of targetCache.keys()) {
      if (targetCache.size <= cacheLimit) break;
      targetCache.delete(key);
    }
  }
  return keys.map((key) => local.get(key)!);
}

/** 片段切成不超过 WINDOW_CHARS 的小窗；英文为主的片段词元少，整段编码 */
export function embeddingWindows(text: string): string[] {
  const han = (text.match(/[\p{Script=Han}]/gu) ?? []).length;
  if (text.length <= WINDOW_CHARS || han < text.length * 0.2) return [text];
  const windows: string[] = [];
  for (let start = 0; start < text.length; start += WINDOW_CHARS - WINDOW_OVERLAP) {
    windows.push(text.slice(start, start + WINDOW_CHARS));
    if (start + WINDOW_CHARS >= text.length) break;
  }
  return windows;
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

const STRIPES = 8;

/** Visit the start, end and interior of the paper in the first batch. Give
 * every chunk a turn before revisiting a long chunk's subsequent windows. */
export function windowOrder(chunks: EvidenceChunk[]) {
  const pieces = chunks.map(chunk => embeddingWindows(chunk.text));
  const count = Math.min(STRIPES, chunks.length);
  const order: { index: number; text: string }[] = [];
  const rows = Math.ceil(pieces.length / Math.max(1, count));
  const depth = pieces.reduce((n, windows) => Math.max(n, windows.length), 0);
  for (let w = 0; w < depth; w++) {
    for (let row = 0; row < rows; row++) {
      for (let i = 0; i < count; i++) {
        const start = Math.floor(i * pieces.length / count);
        const end = Math.floor((i + 1) * pieces.length / count);
        if (start + row >= end) continue;
        const index = i === count - 1 ? end - 1 - row : start + row;
        const text = pieces[index][w];
        if (text !== undefined) order.push({ index, text });
      }
    }
  }
  return order;
}

type VectorBudget = {
  budgetMs: number;
  partial: (seen: number, windows: number, totalWindows: number) => void;
};

/** Rank completed batches only. Keep the outer request deadline authoritative.
 * An interrupted call never returns candidates to an already cancelled run. */
export async function scoreWindows(
  chunks: EvidenceChunk[], limit: number, signal: AbortSignal,
  encode: (texts: string[]) => Promise<Float32Array[]>,
  budget?: VectorBudget, started = performance.now(),
) {
  const ordered = windowOrder(chunks);
  const best = new Map<number, number>();
  let at = 0;
  while (at < ordered.length) {
    signal.throwIfAborted();
    const batch = ordered.slice(at, at + STRIPES);
    const before = performance.now();
    const [query, ...passages] = await encode(batch.map(item => "passage: " + item.text));
    signal.throwIfAborted();
    for (const [i, item] of batch.entries()) {
      const score = dot(query, passages[i]);
      if (!Number.isFinite(score)) throw new Error("无法计算向量相似度");
      best.set(item.index, Math.max(best.get(item.index) ?? -1, score));
    }
    at += batch.length;
    if (at === ordered.length) break;
    // Yield to pending cancellations, HTTP streams and timers between native calls.
    await new Promise<void>(resolve => setImmediate(resolve));
    signal.throwIfAborted();
    const now = performance.now();
    if (budget && now - started + (now - before) > budget.budgetMs) {
      budget.partial(best.size, at, ordered.length);
      break;
    }
  }
  return Array.from(best, ([index, score]) => ({ ...chunks[index], score: Math.round(score * 1_000_000) / 1_000_000 }))
    .sort((a, b) => b.score - a.score || a.start - b.start).slice(0, limit);
}

export async function rankByEmbedding(claim: string, chunks: EvidenceChunk[], limit: number, signal: AbortSignal, budget?: VectorBudget): Promise<EvidenceChunk[] | null> {
  if (!chunks.length) return [];
  const started = performance.now();
  const model = await extractor();
  if (!model) return null;
  signal.throwIfAborted();
  return scoreWindows(chunks, limit, signal,
    texts => embedWithCache(model, ["query: " + claim, ...texts], signal), budget, started);
}
