// 外部请求的统一出口：超时、按主机限流、429/5xx 退避重试、安全跳转检查、有界读取、内存缓存。
// 只在服务端使用。

import { unsafeTarget } from "./ssrf";

const USER_AGENT = "cite-checkup/0.1 (+https://github.com/; student competition project)";
const MAX_REDIRECTS = 5;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_RETRY_AFTER_MS = 10_000;

interface HostPolicy {
  concurrency: number;
  minIntervalMs: number;
}

// Crossref 公共池限流较严，带 mailto 进入 polite pool 后可以放宽
function policyFor(host: string): HostPolicy {
  if (host === "api.crossref.org") {
    return process.env.CROSSREF_MAILTO ? { concurrency: 3, minIntervalMs: 120 } : { concurrency: 2, minIntervalMs: 300 };
  }
  if (host === "api.openalex.org") return { concurrency: 3, minIntervalMs: 120 };
  return { concurrency: 4, minIntervalMs: 50 };
}

class HostLimiter {
  private active = 0;
  private lastStart = 0;
  private queue: (() => void)[] = [];
  constructor(private policy: HostPolicy) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      // 有人排队就把名额直接交给他，避免释放和抢占之间的竞态
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  private async acquire() {
    if (this.active >= this.policy.concurrency) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else {
      this.active++;
    }
    // 相邻两次请求的发起时间至少间隔 minIntervalMs
    const now = Date.now();
    const startAt = Math.max(now, this.lastStart + this.policy.minIntervalMs);
    this.lastStart = startAt;
    if (startAt > now) await sleep(startAt - now);
  }
}

const limiters = new Map<string, HostLimiter>();
function limiterFor(host: string): HostLimiter {
  let l = limiters.get(host);
  if (!l) {
    l = new HostLimiter(policyFor(host));
    limiters.set(host, l);
  }
  return l;
}

// 简单的进程内缓存：演示时同一批文献反复核查不会重复打外部接口
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 2000;
const cache = new Map<string, { at: number; value: FetchResult }>();

export interface FetchResult {
  status: number;
  /** 解析后的 JSON；非 JSON 或请求失败时为 undefined */
  json?: unknown;
  ms: number;
}

export class UpstreamError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function retryDelayMs(header: string | null, attempt: number): number {
  const fallback = Math.min(MAX_RETRY_AFTER_MS, 800 * 2 ** attempt);
  if (!header) return fallback;
  const trimmed = header.trim();
  if (!trimmed) return fallback;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs > 0) return Math.min(MAX_RETRY_AFTER_MS, secs * 1000);
  const until = Date.parse(trimmed);
  if (Number.isFinite(until)) {
    const delta = until - Date.now();
    if (delta > 0) return Math.min(MAX_RETRY_AFTER_MS, delta);
  }
  return fallback;
}

async function readBoundedText(res: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw new UpstreamError("数据源响应体过大，已中止读取", res.status);
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder("utf-8");
  let total = 0;
  let text = "";
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new UpstreamError("数据源响应体过大，已中止读取", res.status);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function redirectHeaders(base: Record<string, string>, crossOrigin: boolean): Record<string, string> {
  if (!crossOrigin) return base;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    const lower = k.toLowerCase();
    if (lower === "authorization" || lower === "cookie" || lower === "proxy-authorization") continue;
    out[k] = v;
  }
  return out;
}

/**
 * GET 一个 JSON 接口。404 视为正常结果（status=404）返回；
 * 429 / 5xx / 网络错误会退避重试，重试用尽后抛 UpstreamError。
 */
export async function getJson(
  url: string,
  opts: {
    headers?: Record<string, string>;
    timeoutMs?: number;
    retries?: number;
    signal?: AbortSignal;
    /** 单条记录的 404 表示未收录；检索端点的 404 表示接口不可用。 */
    allowNotFound?: boolean;
    /** 成功响应必须符合数据源的结构，避免把错误页 / 错误 JSON 缓存成无结果。 */
    validate?: (json: unknown) => boolean;
    /** 单次响应最大字节数（默认 2 MiB） */
    maxBytes?: number;
  } = {},
): Promise<FetchResult> {
  opts.signal?.throwIfAborted();
  const cacheKey = url + "|" + JSON.stringify(opts.headers ?? {});
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return { ...hit.value, ms: 0 };

  const startUrl = new URL(url);
  const host = startUrl.host;
  const retries = opts.retries ?? 3;
  const maxBytes = opts.maxBytes ?? MAX_JSON_BYTES;
  const baseHeaders = { "User-Agent": USER_AGENT, Accept: "application/json", ...opts.headers };
  const started = Date.now();
  let lastErr: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? 15000);
      const combined = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      let currentUrl = startUrl;
      let res: Response | undefined;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const target = currentUrl.toString();
        const hopHost = currentUrl.host;
        const crossOrigin = currentUrl.origin !== startUrl.origin;
        res = await limiterFor(hopHost).run(() => {
          opts.signal?.throwIfAborted();
          return fetch(target, {
            headers: redirectHeaders(baseHeaders, crossOrigin),
            signal: combined,
            redirect: "manual",
          });
        });
        opts.signal?.throwIfAborted();
        const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
        if (!location) break;
        void res.body?.cancel().catch(() => {});
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new UpstreamError(`${host} 返回了无效的跳转地址`);
        }
        if (
          nextUrl.origin !== startUrl.origin
          || nextUrl.username
          || nextUrl.password
          || (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:")
        ) {
          const blocked = await unsafeTarget(nextUrl);
          if (blocked) throw new UpstreamError(`${host} 跳转目标不安全（${blocked}）`);
        }
        currentUrl = nextUrl;
        res = undefined;
      }
      if (!res) throw new UpstreamError(`${host} 跳转次数过多，无法完成查询`);
      opts.signal?.throwIfAborted();

      if (res.status === 429 || res.status >= 500) {
        const retryAfterHeader = res.headers.get("retry-after");
        void res.body?.cancel().catch(() => {});
        lastErr = new UpstreamError(`${host} 返回 ${res.status}`, res.status);
        if (attempt < retries) {
          await sleep(retryDelayMs(retryAfterHeader, attempt), opts.signal);
          continue;
        }
        throw lastErr;
      }

      if (res.status !== 200 && (res.status !== 404 || opts.allowNotFound === false)) {
        void res.body?.cancel().catch(() => {});
        throw new UpstreamError(`${host} 返回 ${res.status}，无法完成查询`, res.status);
      }

      let json: unknown;
      const text = await readBoundedText(res, maxBytes, combined);
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      opts.signal?.throwIfAborted();
      if (res.status === 200 && (json === undefined || (opts.validate && !opts.validate(json)))) {
        throw new UpstreamError(`${host} 返回了无法识别的数据，无法完成查询`, res.status);
      }
      const value: FetchResult = { status: res.status, json, ms: Date.now() - started };
      if (res.status === 200 || res.status === 404) {
        if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
        cache.set(cacheKey, { at: Date.now(), value });
      }
      return value;
    } catch (err) {
      opts.signal?.throwIfAborted();
      if (err instanceof UpstreamError) throw err;
      lastErr = err;
      if (attempt < retries) {
        await sleep(Math.min(MAX_RETRY_AFTER_MS, 800 * 2 ** attempt), opts.signal);
        continue;
      }
    }
  }
  const reason = lastErr instanceof Error && lastErr.name === "TimeoutError" ? "请求超时" : "网络连接失败";
  throw new UpstreamError(`${host} 请求失败（${reason}）`);
}
