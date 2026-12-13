import { readClaimStream, validClaimResult } from "./claim-stream";
import { matchesEvidence } from "./claims/provenance";
import { isValidClaimResultShape } from "./history";
import type { ClaimInput, ClaimProgressEvent, ClaimResult } from "./claims/types";

/** Single and paired checks use the same stream and evidence validation. */
export async function requestClaim(input: ClaimInput, parent: AbortSignal, progress: (event: ClaimProgressEvent) => void): Promise<ClaimResult> {
  parent.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  parent.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 105_000);
  try {
    const response = await fetch("/api/claims", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
      signal: controller.signal,
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(typeof body?.error === "string" ? body.error : "请求未完成，请稍后重试");
    }
    let raw: unknown;
    if (response.headers.get("content-type")?.includes("application/x-ndjson") && response.body) {
      raw = await readClaimStream(response.body, input.claim, p => {
        if (!controller.signal.aborted) progress(p);
      });
    } else {
      raw = await response.json();
    }
    controller.signal.throwIfAborted();
    if (!validClaimResult(raw, input.claim) || !isValidClaimResultShape(raw)) throw new Error("核查响应不完整，请重试");
    if (raw.status === "complete" && !matchesEvidence(input, raw)) throw new Error("引句或来源无法与本次材料对齐，已停止显示判断。请重新核查。");
    return raw;
  } catch (error) {
    if (controller.signal.aborted && !parent.aborted) throw new Error("证据核查连接超时，请重试");
    throw error;
  } finally {
    clearTimeout(timer);
    parent.removeEventListener("abort", abort);
  }
}
