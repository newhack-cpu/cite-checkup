import { afterEach, expect, it, vi } from "vitest";
import { checkClaim } from "../index";
import { missingPartReview, validateJudgment } from "../judge";
import { supportReviewFocus } from "../support-review";

const evidenceText = "The instrument displayed a final temperature of 84 degrees.";
const citation = {sourceId: "source-1", chunkId: "source-1-c1", quote: evidenceText};
const chunks = [{id: citation.chunkId, sourceId: citation.sourceId, text: evidenceText, start: 0, end: evidenceText.length, score: 1}];
const mixed = {verdict: "insufficient_evidence", explanation: "引句支持前半句，但另一操作缺少记录。", citations: [citation]};
const finding = validateJudgment(mixed, chunks);
const score = "The instrument displayed 84 degrees. This reading was the mean of five runs.";
const partial = {...finding, verdict: "partially_supported" as const};

it.each([
  "海岸仪器的读数很稳定，维修人员还逐台校准了它们。", "Both gauges were stable, and they also repeated the inspection.",
  "部分灯具采用了玻璃外罩；技术员逐套采样检测。", score, "仪器显示八十四度，这个读数是三次检测的中位数。",
])("routes an independently asserted observation followed by another claim: %s", claim => {
  expect(missingPartReview(claim, finding)?.boundaries.length).toBeGreaterThan(0);
});
it.each([
  "如果海岸仪器的读数相同，维修人员还会逐台校准它们。", "使用光度法时，研究者还进行了重复校准。",
  "The authors quote “Both gauges were stable, and they also repeated the inspection”.",
  "When the instrument displays 84 degrees, the team also records its state.", "这组读数的平均值为八十四度。",
])("keeps a premise, quotation or indivisible metric out of the omission review: %s", claim => {
  expect(missingPartReview(claim, finding)).toBeUndefined();
});
it("uses the initial explanation only to route otherwise unmarked research actions", () => {
  const claim = "有些记录保存完好；志愿者逐项标注了这些记录。";
  expect(missingPartReview(claim, {...finding, explanation: "摘要不能确定记录状态。"})).toBeUndefined();
  expect(missingPartReview(claim, finding)?.boundaries).toHaveLength(1);
  expect(missingPartReview(claim, {...finding, citations: []})).toBeUndefined();
});
it("leaves the statistic audit in place when it defines the first or only measurement", () => {
  for (const claim of ["两个队列收缩压的均值相差 7。", "两组均值相差 7，这个数值来自三次测量的平均值。"])
    expect(supportReviewFocus(claim, partial)).toEqual({unnamedStatistics: ["arithmetic mean"]});
  expect(supportReviewFocus(score, partial)).toBeUndefined();
  expect(supportReviewFocus(score, {...partial, verdict: "supported"})).toEqual({unnamedStatistics: ["arithmetic mean"]});
});

const response = (tool: string, args: unknown) => Response.json({choices: [{finish_reason: "tool_calls", message: {
  role: "assistant", tool_calls: [{id: "test", type: "function", function: {name: tool, arguments: JSON.stringify(args)}}],
}}]});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
it.each(["partially_supported", "insufficient_evidence"])("checks the source value independently from its computation after %s", async verdict => {
  vi.stubEnv("DEEPSEEK_API_KEY", "test-only");
  const fetcher = vi.fn().mockResolvedValueOnce(response("judge_claim", {...mixed, verdict})).mockImplementationOnce(async (_url, init) => {
    const request = JSON.parse(init.body);
    expect(request.tool_choice.function.name).toBe("review_partial");
    expect(JSON.parse(request.messages[1].content)).toMatchObject({claim: score, retrievedEvidence: [{text: evidenceText}]});
    expect(request.messages[1].content).not.toContain(mixed.explanation);
    return response("review_partial", {parts: [
      {claimText: "The instrument displayed 84 degrees.", role: "independent_finding", sameConditions: true,
        verdict: "supported", reason: "仪器显示的温度有直接记录。", citations: [citation]},
      {claimText: "This reading was the mean of five runs.", role: "independent_finding", sameConditions: false,
        verdict: "insufficient_evidence", reason: "摘录没有说明测量次数或均值算法。", citations: []},
    ]});
  });
  vi.stubGlobal("fetch", fetcher);
  expect(await checkClaim({claim: score, evidenceText})).toMatchObject({status: "complete", verdict: "partially_supported",
    citations: [{...citation, start: 0, end: evidenceText.length}]});
  expect(fetcher).toHaveBeenCalledTimes(2);
});
