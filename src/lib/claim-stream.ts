// 前后端共用：论断核查 RAG 流水线的 NDJSON 流式事件解析与校验（不引入任何服务端模块）。
import { CLAIM_LABELS } from "./claim-report";
import { validReviewedParts } from "./claims/parts";
import type { ClaimProgressEvent, ClaimResult, ClaimStage, ClaimStreamEvent } from "./claims/types";

const STAGES: ClaimStage[] = ["source", "retrieve", "rerank", "judge", "verify"];
const malformed = () => new Error("论断核查响应格式不正确，请重试");

function validProgress(value: unknown): value is ClaimProgressEvent {
  const p = value as ClaimProgressEvent | null;
  return !!p && typeof p === "object" && STAGES.includes(p.stage) &&
    (p.status === "running" || p.status === "done" || p.status === "skipped") &&
    typeof p.label === "string" && p.label.length <= 200 &&
    (p.detail === undefined || (typeof p.detail === "string" && p.detail.length <= 600)) &&
    (p.ms === undefined || Number.isFinite(p.ms));
}

export function validClaimResult(body: unknown, expectedClaim: string): body is ClaimResult {
  const b = body as ClaimResult | null;
  return !!b && typeof b === "object" && (b.status === "complete" || b.status === "incomplete") &&
    b.claim === expectedClaim.trim() && Array.isArray(b.chunks) && Array.isArray(b.citations) &&
    Array.isArray(b.warnings) && !!b.coverage && typeof b.explanation === "string" && validReviewedParts(b) &&
    (b.status === "complete" ? !!b.verdict && Object.hasOwn(CLAIM_LABELS, b.verdict) : b.verdict === null);
}

/** 读取 /api/claims 的 NDJSON 流，逐阶段回调进度并返回最终核查结果 */
export async function readClaimStream(
  stream: ReadableStream<Uint8Array>,
  expectedClaim: string,
  onProgress?: (progress: ClaimProgressEvent) => void,
): Promise<ClaimResult> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  let progressCount = 0;
  let result: ClaimResult | undefined;

  function accept(line: string) {
    if (!line.trim()) return;
    if (result) throw malformed();
    let event: ClaimStreamEvent;
    try { event = JSON.parse(line) as ClaimStreamEvent; } catch { throw malformed(); }
    if (!event || typeof event !== "object") throw malformed();
    switch (event.type) {
      case "progress":
        if (!validProgress(event.progress) || ++progressCount > 30) throw malformed();
        onProgress?.(event.progress);
        break;
      case "result":
        if (!validClaimResult(event.result, expectedClaim)) throw malformed();
        result = event.result;
        break;
      case "fatal":
        throw new Error(typeof event.message === "string" && event.message ? event.message : "论断核查中断，请重试");
      default:
        throw malformed();
    }
  }

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4_000_000) throw new Error("论断核查响应过大，请重试");
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        accept(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
      if (buffer.length > 2_000_000) throw malformed();
    }
    buffer += decoder.decode();
    accept(buffer);
    if (!result) throw new Error("论断核查连接中断，请重试");
    return result;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
