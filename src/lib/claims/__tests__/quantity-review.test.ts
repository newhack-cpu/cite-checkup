import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validatePartialReview } from "../judge";
import { judgeRetrievedEvidence } from "../model";
import { equivalentRatio } from "../quantity";
import type { ClaimSource, EvidenceChunk } from "../types";

describe("exact ratio witnesses", () => {
  it.each([
    ["2%", "50x fewer"], ["12.5 percent", "1/8."], ["1/16", "6.25%"], ["五十分之一", "2％"], ["百分之二", "1/50"],
    ["3.125%", "三十二分之一"], ["1/4", "4-fold reduction"],
  ])("matches %s to %s in a different notation", (a, b) => {
    expect(equivalentRatio(a, [b])).toBeDefined();
  });
  it.each([
    ["2%", "2 percentage points"], ["2%", "50x more"], ["2%", "49x fewer"], ["2%", "50%"], ["-2%", "1/50"],
    ["2%", "1/0"], ["2%", "1/50%"], ["2%", "50-1/50"], ["2%", "五十分之一点二"], ["负五十分之一", "2%"],
    ["2%", "1e-1/50"], ["2%", "1/50 or 1/5"], ["2% and 50%", "1/50"], ["20%", "2,020%"],
    ["25 percent points", "1/4"], ["0%", "0/4"], ["2%", "2%"], ["200%", "0.5x fewer"],
  ])("abstains from %s against %s", (a, b) => {
    expect(equivalentRatio(a, [b])).toBeUndefined();
  });
});

const claim = "在同一批次中，X 的空间占用是 Y 的 25%。";
const text = "In the same batch, X used 1/4 as much space as Y.";
const source: ClaimSource = { id: "s", kind: "user_provided", scope: "user_provided_text", label: "test", totalChars: text.length, retrievedAt: "2026-01-01T00:00:00Z" };
const chunks: EvidenceChunk[] = [{ id: "c", sourceId: "s", start: 0, end: text.length, text, score: 1 }];
const citations = [{ sourceId: "s", chunkId: "c", quote: text }];
const part = { claimText: claim, sameConditions: true, verdict: "supported", reason: "两种写法描述同一批次与基准下的空间占比。", citations };
const yes = { sameMeasureAndUnit: true, sameReferenceAndDirection: true, allConditionsCovered: true, entireClaimEstablished: true, quote: text };
function reply(name: string, args: unknown) {
  return Response.json({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant",
    tool_calls: [{ id: "job", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
}
beforeEach(() => { vi.stubEnv("DEEPSEEK_API_KEY", "local-test-key"); vi.stubEnv("DEEPSEEK_BASE_URL", "https://example.test"); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });
const review = (signal?: AbortSignal) => judgeRetrievedEvidence(claim, source, chunks, signal, "review_partial");

describe("numeric disagreement", () => {
  it("checks the original comparison independently and only returns located citations", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply("review_partial", { parts: [part] }))
      .mockImplementationOnce((_url, init) => {
        const payload = JSON.parse(init.body);
        expect(payload.tool_choice.function.name).toBe("confirm_ratio");
        expect(JSON.parse(payload.messages[1].content)).toMatchObject({ claim, claimExpression: "25%", evidenceExpression: "1/4",
          selectedQuotes: [text], retrievedEvidence: [{ text }] });
        return Promise.resolve(reply("confirm_ratio", yes));
      });
    vi.stubGlobal("fetch", fetcher);
    expect(await review()).toEqual({ verdict: "supported", explanation: part.reason,
      model: expect.any(String), citations: [{ ...citations[0], start: 0, end: text.length }] });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["measure or unit", { ...yes, sameMeasureAndUnit: false }],
    ["reference or direction", { ...yes, sameReferenceAndDirection: false }],
    ["population or conditions", { ...yes, allConditionsCovered: false }],
    ["additional unsupported clause", { ...yes, entireClaimEstablished: false }],
    ["missing field", { ...yes, sameMeasureAndUnit: undefined }],
    ["wrong type", { ...yes, sameReferenceAndDirection: "true" }],
    ["extra field", { ...yes, extra: true }],
    ["unlocated quotation", { ...yes, quote: "A different sentence." }],
  ])("does not promote or resubmit on %s", async (_case, response) => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply("review_partial", { parts: [part] }))
      .mockResolvedValueOnce(reply("confirm_ratio", response));
    vi.stubGlobal("fetch", fetcher);
    await expect(review()).rejects.toMatchObject({ code: "INVALID_MODEL_RESPONSE" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("requires a single supported proposition, even with a correct arithmetic witness", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply("review_partial", { parts: [part,
      { ...part, claimText: "X also occupied less power." }] }));
    vi.stubGlobal("fetch", fetcher);
    await expect(judgeRetrievedEvidence(claim + " X also occupied less power.", source, chunks, undefined, "review_partial"))
      .rejects.toMatchObject({ code: "INVALID_MODEL_RESPONSE" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("cancels a pending independent confirmation after twelve seconds", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValueOnce(reply("review_partial", { parts: [part] }))
      .mockImplementationOnce(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetcher);
    const result = review().catch(e => e);
    await vi.advanceTimersByTimeAsync(12_001);
    await expect(result).resolves.toMatchObject({ code: "TIMEOUT" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("identified subject and its defining specification", () => {
  const passage = "Method T is a moving filter designed with only one coefficient. Method V uses one coefficient.";
  const sourceChunks = [{ ...chunks[0], text: passage, end: passage.length }];
  const quote = { ...citations[0], quote: passage };
  const identity = { ...part, role: "subject_identification", claimText: "T 属于滑动滤波器", citations: [quote] };
  const detail = { ...part, role: "defining_detail", claimText: "需要三个系数", verdict: "contradicted", reason: "原文只报告一个系数。", citations: [quote] };
  function assess(first = identity, second = detail) {
    return validatePartialReview({ parts: [first, second] }, first.claimText + "，" + second.claimText, sourceChunks);
  }
  it("uses the conflict when the classification identifies the object of the defining detail", () => {
    expect(assess()).toMatchObject({ verdict: "contradicted", explanation: detail.reason, citations: [{ quote: passage }] });
  });
  it("retains an independently asserted property or a different target in the same passage", () => {
    expect(assess({ ...identity, role: "independent_finding" })).toHaveProperty("verdict", "partially_supported");
    expect(assess({ ...identity, claimText: "T 是快速的" })).toHaveProperty("verdict", "partially_supported");
    expect(assess(identity, { ...detail, claimText: "V 需要三个系数" })).toHaveProperty("verdict", "partially_supported");
    expect(assess({ ...identity, citations: [{ ...quote, quote: "Method T is a moving filter" }] },
      { ...detail, citations: [{ ...quote, quote: "Method V uses one coefficient." }] })).toHaveProperty("verdict", "partially_supported");
  });
});
