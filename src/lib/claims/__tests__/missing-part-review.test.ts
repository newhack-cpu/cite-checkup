import { afterEach, describe, expect, it, vi } from "vitest";
import { checkClaim } from "../index";
import { missingPartReview, validateJudgment, validatePartialReview } from "../judge";

const text = "The researchers examined the spacing of bars in their experiment.";
const claim = "研究者用实验考察条带间距，发现更窄的间距能提高辨识率。";
const citation = {sourceId: "source-1", chunkId: "source-1-c1", quote: text};
const chunks = [{sourceId: citation.sourceId, id: citation.chunkId, start: 5, end: 5 + text.length, text, score: 1}];
const original = {verdict: "insufficient_evidence", explanation: "初判只说明辨识率缺测。", citations: [citation]};
const finding = validateJudgment(original, chunks);
const first = {claimText: "研究者用实验考察条带间距", role: "independent_finding", sameConditions: true, verdict: "supported",
  reason: "原文明确说明团队考察了条带间距。", citations: [citation]};
const second = {claimText: "发现更窄的间距能提高辨识率。", role: "independent_finding", sameConditions: false, verdict: "insufficient_evidence",
  reason: "原文没有报告辨识率。", citations: []};
const missing = missingPartReview(claim, finding)!;
const review = (parts: unknown[]) => validatePartialReview({parts}, claim, chunks, missing);
const response = (name: string, args: unknown) => Response.json({choices: [{finish_reason: "tool_calls", message: {role: "assistant", tool_calls: [
  {id: "unit-test", type: "function", function: {name, arguments: JSON.stringify(args)}},
]}}]});

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("an independently asserted research action followed by a missing result or property", () => {
  it.each([
    claim, "团队对这些样本做了盲分析，而且用相同的方法采集了样本。", "They examined the coating, and found that it survived direct sunlight.",
    "The team measured the distance and reported improved stability.",
  ])("routes a cited insufficient assessment on an eligible claim: %s", compound => {
    expect(missingPartReview(compound, finding)?.boundaries).toHaveLength(1);
  });
  it.each([
    "在考察条带间距的实验中，发现较窄的间距能提高辨识率。",
    "为了考察间距，发现更窄的间距能提高辨识率。",
    "报告认为，发现更窄的间距能提高辨识率。",
    "研究者测量的条带和网格的平均辨识率为 80%。",
    "来源标题为“研究者考察条带间距，发现更窄的间距能提高辨识率”。",
    "When researchers measured the coating, and found corrosion, the mean crack length was 1 mm.",
    "The authors examined density and mass.",
    "据原文显示，这些设备的平均读数大于十。",
  ])("keeps source background, qualifiers and atomic outcomes out of the follow-up: %s", atomic => {
    expect(missingPartReview(atomic, finding)).toBeUndefined();
  });
  it("requires a validated citation and a real insufficient verdict", () => {
    expect(missingPartReview(claim, {...finding, citations: []})).toBeUndefined();
    expect(missingPartReview(claim, {...finding, verdict: "supported"})).toBeUndefined();
  });
  it("requires exact partition spans, grounded support and an independently unsupported clause", () => {
    const result = review([first, second]);
    expect(result).toMatchObject({verdict: "partially_supported", citations: [{...citation, start: 5, end: 5 + text.length}]});
    expect(result.explanation).toContain(second.reason);
  });
  it.each([
    [{...first, role: "subject_identification"}, second],
    [first, {...second, role: "defining_detail"}],
    [{...first, verdict: "contradicted"}, second],
    [first, {...second, verdict: "supported", sameConditions: true, citations: [citation]}],
    [{...first, verdict: "insufficient_evidence"}, second],
    [{...first, claimText: claim}],
    [{...first, claimText: "研究者"}, {...second, claimText: claim.slice(3)}],
    [{...first, claimText: "研究者"}, {...second, claimText: "用实验考察条带间距"}, second],
  ])("preserves the initial insufficient result without an independent difference across the disputed boundary", (...parts) => {
    expect(review(parts)).toEqual(finding);
  });
  it.each([
    [{...first, citations: []}, second], [{...first, sameConditions: false}, second],
    [{...first, claimText: "用实验考察条带间距"}, second],
    [{...first, role: undefined}, second],
    [{...first, citations: [{...citation, quote: "A fabricated experiment."}]}, second],
    [{...first, citations: [{...citation, chunkId: "other-chunk"}]}, second],
  ])("rejects unverifiable evidence and changed propositions", (...parts) => {
    expect(() => review(parts)).toThrow();
  });
  it("uses a single independent review of the original evidence on the complete service path", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "test-only");
    const fetcher = vi.fn().mockResolvedValueOnce(response("judge_claim", original)).mockImplementationOnce(async (_url, init) => {
      const payload = JSON.parse(init.body);
      expect(payload.tool_choice.function.name).toBe("review_partial");
      expect(payload.messages[1].content).not.toContain(original.explanation);
      expect(JSON.parse(payload.messages[1].content)).toMatchObject({claim, retrievedEvidence: [{text}]});
      return response("review_partial", {parts: [first, second]});
    });
    vi.stubGlobal("fetch", fetcher);
    const result = await checkClaim({claim, evidenceText: text});
    expect(result).toMatchObject({status: "complete", verdict: "partially_supported", citations: [{...citation, start: 0, end: text.length}]});
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("describes an unsubstantiated universal counterexample at the complete service entry", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "test-only");
    const universal = "所有探头都通过了独立检测。";
    const quote = "One lamp failed the independent test.";
    const fetcher = vi.fn().mockResolvedValueOnce(response("judge_claim", {verdict:"contradicted", explanation:"引句报告了一个失败案例。",
      citations:[{...citation, quote}]})).mockResolvedValueOnce(response("check_scope", {qualifiers: []}))
      .mockResolvedValueOnce(response("check_set_scope", {comparison:"灯具不在探头这一集合内。", finding:"no_witness",
        assertion:"所有探头都通过了独立检测", memberQuote:"", resultQuote:""}));
    vi.stubGlobal("fetch", fetcher);
    const result = await checkClaim({claim: universal, evidenceText: quote});
    expect(result).toMatchObject({status:"complete", verdict:"insufficient_evidence"});
    expect(result.explanation).toContain("既满足论断条件又与该说法相反的具体情形");
    expect(result.warnings.join(" ")).toContain("范围复核未找到符合条件的反例");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  describe("correlative coordination ('both A and B' / '既…也…') partial-support recovery", () => {
    const c1Claim = "Previous methods of scoring CSS have included both live coding and the use of videos.";
    const videoText = "Each cat was observed for 20 minutes per day by using video-recording. The scores of the four samplings were averaged to assign an overall CSS for each separate cat per day.";
    const videoCite = { sourceId: "source-1", chunkId: "source-1-c1", quote: videoText };
    const videoChunks = [{ sourceId: "source-1", id: "source-1-c1", start: 0, end: videoText.length, text: videoText, score: 1 }];
    const c1Initial = validateJudgment({ verdict: "insufficient_evidence", explanation: "仅记载本研究使用视频。", citations: [videoCite] }, videoChunks);

    it("routes correlative both-and and Chinese 既…也… claims while keeping symmetric, joint, and conditional uses out", () => {
      expect(missingPartReview(c1Claim, c1Initial)?.boundaries).toHaveLength(1);
      expect(missingPartReview("既往对 CSS 评分的方法既包括现场编码，也包括使用视频。", c1Initial)?.boundaries.length).toBeGreaterThan(0);
      for (const nonSplit of [
        "The difference between both groups A and B was significant.",
        "Both sensors A and B are needed together to trigger the alert.",
        "If both pressure and temperature rise, the valve opens.",
        "In both cohort A and cohort B, the median dropped.",
        "The authors examined density and mass.",
      ]) {
        expect(missingPartReview(nonSplit, c1Initial)).toBeUndefined();
      }
    });

    it("recovers partially_supported when one coordinated item is grounded and the other lacks evidence, and preserves insufficient_evidence when neither is grounded", async () => {
      vi.stubEnv("DEEPSEEK_API_KEY", "test-only");
      const fetcher = vi.fn()
        .mockResolvedValueOnce(response("judge_claim", { verdict: "insufficient_evidence", explanation: "初判仅提本研究录像。", citations: [videoCite] }))
        .mockResolvedValueOnce(response("review_partial", { parts: [
          { claimText: "Previous methods of scoring CSS have included both live coding", role: "independent_finding", sameConditions: false, verdict: "insufficient_evidence", reason: "原文未提及现场编码。", citations: [] },
          { claimText: "the use of videos.", role: "independent_finding", sameConditions: true, verdict: "supported", reason: "原文报告本研究采用视频录像进行 CSS 评分。", citations: [videoCite] },
        ] }));
      vi.stubGlobal("fetch", fetcher);
      const partial = await checkClaim({ claim: c1Claim, evidenceText: videoText });
      expect(partial).toMatchObject({ status: "complete", verdict: "partially_supported", citations: [{ ...videoCite, start: 0, end: videoText.length }] });
      expect(fetcher).toHaveBeenCalledTimes(2);

      const negClaim = "Previous methods of scoring CSS have included both live coding and infrared thermography.";
      const negFetcher = vi.fn()
        .mockResolvedValueOnce(response("judge_claim", { verdict: "insufficient_evidence", explanation: "两项均无记录。", citations: [videoCite] }))
        .mockResolvedValueOnce(response("review_partial", { parts: [
          { claimText: "Previous methods of scoring CSS have included both live coding", role: "independent_finding", sameConditions: false, verdict: "insufficient_evidence", reason: "原文未提及现场编码。", citations: [] },
          { claimText: "infrared thermography.", role: "independent_finding", sameConditions: false, verdict: "insufficient_evidence", reason: "原文未提及红外热成像。", citations: [] },
        ] }));
      vi.stubGlobal("fetch", negFetcher);
      const negResult = await checkClaim({ claim: negClaim, evidenceText: videoText });
      expect(negResult).toMatchObject({ status: "complete", verdict: "insufficient_evidence" });
    });
  });
});
