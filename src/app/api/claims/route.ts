import { checkClientIp } from "@/lib/check-limits";
import { checkClaim, getClaimStatus } from "@/lib/claims";
import { createClaimLimits } from "@/lib/claims/limits";
import { ClaimRequestError, readClaimRequest } from "@/lib/claims/request";
import type { ClaimStreamEvent } from "@/lib/claims/types";
import { createRequestDeadline } from "@/lib/request-deadline";

export const maxDuration = 90;
const limits = createClaimLimits();
const headers = { "Cache-Control": "no-store" };
const fail = (status: number, error: string) => Response.json({ error }, { status, headers });

export async function GET() {
  return Response.json(getClaimStatus(), { headers });
}

export async function POST(request: Request) {
  const work = createRequestDeadline(request);
  const reject = (status: number, message: string) => {
    work.dispose();
    return fail(status, message);
  };
  let release: (() => void) | undefined;
  const wantsStream = (request.headers.get("accept") ?? "").includes("application/x-ndjson");
  try {
    if (!limits.allowRequest(checkClientIp(request))) return reject(429, "请求过于频繁，请一分钟后再试");
    const input = await work.run(() => readClaimRequest(work.request));
    if (getClaimStatus().available) {
      // Reserve an upper bound before database/model I/O. Failed attempts still consume the hour budget.
      const slot = limits.reserve(input.claim.length + 7_200);
      if (slot.error) return reject(429, slot.error);
      release = slot.release;
    }
    if (!wantsStream) {
      const result = await work.run(() => checkClaim(input, { signal: work.signal }));
      work.dispose();
      release?.();
      release = undefined;
      return Response.json(result, { headers });
    }

    // 流式 NDJSON 模式：实时推送 RAG 各阶段（读取全文、多路召回、重排、判断与复核）进度，最后返回完整结果
    const releaseLater = release;
    release = undefined;
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      releaseLater?.();
    };
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: ClaimStreamEvent) => {
          try { controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`)); } catch { /* client disconnected */ }
        };
        try {
          const result = await work.run(() => checkClaim(input, {
            signal: work.signal,
            onProgress: (progress) => send({ type: "progress", progress }),
          }));
          send({ type: "result", result });
        } catch (error) {
          if (work.timedOut) send({ type: "fatal", message: "证据核查超时，尚未完成，请稍后重试" });
          else if (!work.signal.aborted && !(error instanceof Error && error.name === "AbortError")) {
            send({ type: "fatal", message: error instanceof ClaimRequestError ? error.message : "证据核查未完成，请稍后重试" });
          }
        } finally {
          work.dispose();
          releaseOnce();
          try { controller.close(); } catch { /* already closed */ }
        }
      },
      cancel() {
        // 先中止上游任务，并发名额由 start() 的 finally 在上游停止后再释放
        work.abort(new DOMException("客户端已断开连接", "AbortError"));
      },
    });
    return new Response(stream, {
      headers: { ...headers, "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no" },
    });
  } catch (error) {
    work.dispose();
    release?.();
    if (work.timedOut) return fail(504, "证据核查超时，尚未完成，请稍后重试");
    if (work.signal.aborted || error instanceof Error && error.name === "AbortError") return fail(499, "核查已取消");
    if (error instanceof ClaimRequestError) return fail(error.status, error.message);
    return fail(500, "证据核查未完成，请稍后重试");
  }
}
