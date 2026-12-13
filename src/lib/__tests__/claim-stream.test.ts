import { describe, expect, it } from "vitest";
import { readClaimStream } from "../claim-stream";
import type { ClaimProgressEvent, ClaimResult } from "../claims/types";

function streamOf(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`));
      controller.close();
    },
  });
}

const SAMPLE_RESULT: ClaimResult = {
  status: "complete",
  claim: "GPT-4 虚构率为 18%。",
  verdict: "supported",
  explanation: "原文明确给出 18%。",
  citations: [],
  chunks: [],
  source: null,
  coverage: { scope: "full_text", totalChunks: 20, retrievedChunks: 6, retrievedChars: 4200, method: "hybrid-v2" },
  warnings: [],
  model: "deepseek-flash",
};

describe("claim NDJSON stream reader", () => {
  it("delivers progress events in order and resolves with validated final result", async () => {
    const events: ClaimProgressEvent[] = [];
    const result = await readClaimStream(
      streamOf([
        JSON.stringify({ type: "progress", progress: { stage: "source", status: "running", label: "读取开放获取全文" } }),
        JSON.stringify({ type: "progress", progress: { stage: "retrieve", status: "done", label: "混合召回完成", detail: "20 段候选", ms: 420 } }),
        JSON.stringify({ type: "result", result: SAMPLE_RESULT }),
      ]),
      SAMPLE_RESULT.claim,
      (p) => events.push(p),
    );
    expect(events).toHaveLength(2);
    expect(events[1].stage).toBe("retrieve");
    expect(result.verdict).toBe("supported");
  });

  it("rejects truncated streams without a final result", async () => {
    await expect(
      readClaimStream(
        streamOf([JSON.stringify({ type: "progress", progress: { stage: "source", status: "running", label: "读取中" } })]),
        SAMPLE_RESULT.claim,
      ),
    ).rejects.toThrow(/中断/);
  });

  it("surfaces fatal server messages", async () => {
    await expect(
      readClaimStream(
        streamOf([JSON.stringify({ type: "fatal", message: "服务暂时繁忙" })]),
        SAMPLE_RESULT.claim,
      ),
    ).rejects.toThrow("服务暂时繁忙");
  });
});
