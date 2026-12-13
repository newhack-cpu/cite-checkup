import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkClaim } from "../index";
import { checkCaptionScope, statisticCaptions, supportReviewFocus, timedPurpose, validateSupportReview } from "../support-review";
import { validateJudgment } from "../judge";

const evidenceText = "The heat exposure results in chamber A were twice as large as those in chamber B.";
const input = {claim: "A 组的温度均值是 B 组的两倍。", evidenceText};
const citation = {sourceId: "source-1", chunkId: "source-1-c1", quote: evidenceText};
const chunks = [{id: citation.chunkId, sourceId: citation.sourceId, text: evidenceText, start: 0, end: evidenceText.length, score: 1}];
const initial = {verdict: "supported", explanation: "原文给出两侧效应的比率。", citations: [citation]};
const missing = {sameQuestion: false, relation: "missing_or_incomparable", statisticEvidence: "",
  explanation: "文中没有说明效应比是否等于两组温度平均值之比。", citations: [citation]};
const support = {sameQuestion: true, relation: "establishes_whole_claim", explanation: "已核对原文。", citations: [citation]};
const review = (args: unknown) => validateSupportReview(args, chunks, ["arithmetic mean"]);

function reply(tool: string, args: unknown) {
  return Response.json({choices:[{finish_reason:"tool_calls",message:{role:"assistant",tool_calls:[
    {id:"test",type:"function",function:{name:tool,arguments:JSON.stringify(args)}},
  ]}}]});
}
beforeEach(() => { vi.stubEnv("DEEPSEEK_API_KEY", "test-key"); vi.stubEnv("DEEPSEEK_BASE_URL", "https://example.test"); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("suspect positive assessments", () => {
  it.each(["原文与该论断方向相反。", "该主张被直接矛盾。", "上述论断无法从证据得到支持。"])("routes a disputed claim to independent assessment: %s", explanation => {
    expect(supportReviewFocus("两个舱室结果相同。", validateJudgment({...initial, explanation}, chunks))).toBeDefined();
  });
  it.each([
    "这并不与该论断相矛盾。",
    "未发现与该主张相矛盾的测量。",
    "作者引用“该主张与证据矛盾”来描述另一种说法。原文支持论断。",
    "在本次测量中成立。未说明其原因，也无法核实其他舱室的参数。",
  ])("leaves quoted text, negation and unrelated limitations alone: %s", explanation => {
    expect(supportReviewFocus("两个舱室都记录了结果。", validateJudgment({...initial, explanation}, chunks))).toBeUndefined();
  });
  it.each(["原文没有报告温度均值。","The mean was not reported.","作者引用“其温度均值为七度”。"])("does not demand a measured value for a reporting claim: %s", claim => {
    expect(supportReviewFocus(claim, validateJudgment(initial, chunks))).toBeUndefined();
  });
  it("keeps an affirmative statistic requirement when another clause describes an omission", () => {
    expect(supportReviewFocus("文中未报告标准差，但认为两组均值相同。", validateJudgment(initial,chunks))).toEqual({unnamedStatistics:["arithmetic mean"]});
  });
  it("checks explicit comparative predicates even when the explanation quietly changes the original direction", () => {
    const finding = validateJudgment({...initial, explanation: "原文表明 B 更高，和主张一致。"}, chunks);
    expect(supportReviewFocus("A 组比 B 组更高。", finding)).toBeDefined();
    expect(supportReviewFocus("B has a higher value than A.", finding)).toBeDefined();
    expect(supportReviewFocus(input.claim, finding)).toEqual({unnamedStatistics:["arithmetic mean"]});
  });
  it("uses the original passages and exact source offsets, without passing the rejected conclusion to the reviewer", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply("judge_claim", {...initial, explanation:"sensitive-draft"}))
      .mockImplementationOnce((_url, init) => {
        const payload = JSON.parse(init.body);
        expect(payload.tool_choice.function.name).toBe("review_support");
        expect(JSON.parse(payload.messages[1].content)).toMatchObject({claim:input.claim,retrievedEvidence:[{text:evidenceText}]});
        expect(JSON.stringify(payload)).not.toContain("sensitive-draft");
        return Promise.resolve(reply("review_support",missing));
      });
    vi.stubGlobal("fetch",fetcher);
    expect(await checkClaim(input)).toMatchObject({status:"complete",verdict:"insufficient_evidence",explanation:missing.explanation,
      citations:[{...citation,start:0,end:evidenceText.length}]});
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("retains the ceiling of one format or semantic follow-up during the initial assessment", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply("judge_claim",{explanation:"缺少类别。",citations:[citation]}))
      .mockResolvedValueOnce(reply("judge_claim",initial));
    vi.stubGlobal("fetch",fetcher);
    expect(await checkClaim(input)).toMatchObject({status:"incomplete",verdict:null,citations:[]});
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("times out without releasing first-pass support", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValueOnce(reply("judge_claim",initial)).mockImplementationOnce(()=>new Promise(()=>{}));
    vi.stubGlobal("fetch",fetcher);
    const pending = checkClaim(input);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await pending).toMatchObject({status:"incomplete",verdict:null,citations:[],errorCode:"TIMEOUT"});
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([
    {...support, statisticEvidence:""}, {...support, statisticEvidence:"heat exposure results"},
    {...support, statisticEvidence:"The mean was known."},
    {...missing, citations:[{...citation,sourceId:"unknown"}]}, {...missing,citations:[{...citation,chunkId:"other"}]},
    {...missing,citations:[{...citation,quote:"A forged finding."}]}, {...missing,explanation:""},
    {...missing,relation:"is_true"}, {...missing,sameQuestion:"false"}, {...missing,extra:1},
    {...support,relation:"incompatible_same_conditions",sameQuestion:false,statisticEvidence:""},
  ])("rejects ungrounded measures, unknown evidence and inconsistent assessment fields", args => {
    expect(()=>review(args)).toThrow();
  });
  it.each([
    "The arithmetic mean was 3 degrees.", "The sum divided by the group size was 3 degrees.",
    "The groups contained only the observed values 2 and 4 respectively.",
  ])("does allow the reviewer to substantiate a positive with an actual statistic, definition or raw inputs", quote => {
    const source = [{...chunks[0],text:quote,end:quote.length}];
    const actual = validateSupportReview({...support,citations:[{...citation,quote}],statisticEvidence:quote},source,["arithmetic mean"]);
    expect(actual).toMatchObject({verdict:"supported",citations:[{quote,start:0,end:quote.length}]});
  });
  it("does not accept a non-statistical word as a statistic when forming a direct conflict about a different measurement", () => {
    expect(()=>review({...support,relation:"incompatible_same_conditions",sameQuestion:false,statisticEvidence:"results in chamber A"})).toThrow();
  });
});

describe("statistic labels and procedure conditions", () => {
  const first = "Mean waiting time for Experiment 1.";
  const second = "Mean waiting time for Experiment 2.";
  const text = "The waiting time was 8 seconds (Figure 4).\nFigure 4\n" + first + "\nFigure 5. " + second;
  const piece = { ...chunks[0], start: 301, end: 301 + text.length, text };
  const titled = statisticCaptions("实验一的平均等待时间是 8 秒。", [piece, {...piece, id: "overlap"}]);
  const located = (quote: string) => {
    const start = piece.start + piece.text.indexOf(quote);
    return {...citation, quote, chunkId: "overlap", start, end: start + quote.length};
  };
  it("recognizes linked captions once across chunks, by statistic and experiment rather than figure number", () => {
    expect(titled.map(t => t.mismatch)).toEqual([false, true]);
    expect(statisticCaptions("实验一等待时间的中位数为 8 秒。", [piece])).toEqual([]);
    expect(statisticCaptions("The mean in experiment 1 and experiment 2", [piece]).every(t => !t.mismatch)).toBe(true);
    expect(statisticCaptions("实验一没有报告平均等待时间。", [piece])).toEqual([]);
    expect(statisticCaptions("实验二的等待时间中位数", [{...piece, text:"表1 实验一的等待时间中位数"}])[0].mismatch).toBe(true);
  });
  it("does not silently accept a different experiment as support or as contradiction", () => {
    for (const verdict of ["supported", "contradicted"] as const) {
      expect(() => checkCaptionScope(titled, { verdict, citations:[located(first)] })).not.toThrow();
      expect(() => checkCaptionScope(titled, { verdict, citations:[located(second)] })).toThrow();
      expect(() => checkCaptionScope(titled, { verdict, citations:[{...located(second), sourceId: "other"}] })).not.toThrow();
    }
    expect(() => checkCaptionScope(titled, { verdict:"insufficient_evidence", citations:[located(second)] })).not.toThrow();
  });
  it("sends only the retrieved titles and preserves the cited definition and value", async () => {
    const claim = "实验一的平均等待时间是 8 秒。";
    const observation = text.split("\n")[0];
    const fetcher = vi.fn().mockImplementationOnce((_url, init) => {
      const payload = JSON.parse(init.body);
      const { statisticCaptions, retrievedEvidence } = JSON.parse(payload.messages[1].content);
      expect(statisticCaptions).toHaveLength(2);
      for (const t of statisticCaptions) {
        expect(t).toEqual({ chunkId: citation.chunkId, literal: expect.any(String) });
        expect(retrievedEvidence[0].text).toContain(t.literal);
      }
      return Promise.resolve(reply("judge_claim", {...initial, explanation:"图题明确指标，正文给出数值。",
        citations:[{...citation,quote:observation},{...citation,quote:first}]}));
    });
    vi.stubGlobal("fetch",fetcher);
    const checked = await checkClaim({claim, evidenceText:text});
    expect(checked.verdict).toBe("supported");
    expect(checked.citations.map(c => text.slice(c.start,c.end))).toEqual([observation,first]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("requests a purpose link only for a measured duration and an explicit use", () => {
    expect(timedPurpose("用于校时的光脉冲持续 80 毫秒。")).toBe(true);
    expect(timedPurpose("A signal used for calibration lasts 5 seconds.")).toBe(true);
    expect(timedPurpose("校时用了 80 毫秒。")).toBe(false);
    expect(timedPurpose("用于校时的信号有 80 次。")).toBe(false);
  });
});

describe("redundant citation array echo", () => {
  it("drops only a complete redundant copy and validates the canonical locations", () => {
    const {sourceId,chunkId,quote} = citation;
    expect(validateJudgment({...initial,calls:[{quote,chunkId,sourceId}]},chunks,input.claim).citations[0].start).toBe(0);
    for (const calls of [[{...citation,quote:"Changed text."}],[{...citation,extra:1}],[],{...citation}])
      expect(()=>validateJudgment({...initial,calls},chunks,input.claim)).toThrow();
    const forged = [{...citation,chunkId:"unknown"}];
    expect(()=>validateJudgment({...initial,calls:forged,citations:forged},chunks,input.claim)).toThrow();
  });
});
