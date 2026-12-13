import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countConstraint, countNote, countProof, locateOperands } from "../count-proof";
import { countingTool, disputedPopulation, marginalBounds, needsCountReview, selfConflict, unpackForClaim, verifiedCounts } from "../numeric-review";
import { continuationBoundaries, coordinatedItemBoundaries, sentenceBoundaries } from "../judge";
import { checkCountPremises } from "../count-audit";
import { judgeRetrievedEvidence } from "../model";
import type { ClaimSource, EvidenceChunk } from "../types";

const text = "Of 50 readers interviewed on Friday, 32 borrowed a mystery and 29 borrowed a comic.";
const witness = {
  total: { value: 50, quote: "50 readers interviewed on Friday" },
  left: { value: 32, quote: "32 borrowed a mystery" },
  right: { value: 29, quote: "29 borrowed a comic" },
};
const groups = { intersectionOnly: true, commonPopulation: true, uniqueMembers: true,
  sameOccasion: true, marginalsOnly: true, groups: witness };
const source: ClaimSource = { id: "s", kind: "user_provided", scope: "user_provided_text", label: "借阅调查",
  totalChars: text.length, retrievedAt: "2026-01-01T00:00:00.000Z" };
const chunks: EvidenceChunk[] = [{ id: "c", sourceId: "s", text, start: 0, end: text.length, score: 1 }];
const claim = "至少有11名读者同时借了推理小说和漫画。";
const quote = { sourceId: "s", chunkId: "c", quote: text };
const citation = { ...quote, start: 0, end: text.length };
const base = { verdict: "supported", explanation: "同一组读者的问卷记录支持这个下界。", citations: [quote] };

describe("quantified evidence and count binding", () => {
  const second = { operation: "both", comparison: "gte", threshold: 11, total: 50, left: 32, right: 29,
    onlyAssertion: true, uniqueMembers: true, exactCounts: true, allConditions: true, marginalsOnly: true };
  it("requires independent agreement about the predicate, counts and all scope constraints", () => {
    expect(checkCountPremises(claim, groups, [text], second)).toMatchObject({ verdict: "supported" });
    for (const key of Object.keys(second)) {
      const invalid = { ...second, [key]: false };
      expect(checkCountPremises(claim, groups, [text], invalid)).toBeUndefined();
    }
    expect(checkCountPremises(claim, groups, [text], { ...second, left: 29, right: 32 })?.verdict).toBe("supported");
    expect(checkCountPremises(claim, groups, [text], { ...second, left: 31 })).toBeUndefined();
    expect(checkCountPremises(claim, groups, [text], { ...second, verdict: "supported" })).toBeUndefined();
    expect(checkCountPremises(claim, groups, [text.slice(10)], second)).toBeUndefined();
    expect(checkCountPremises(claim.replace("11", "13"), groups, [text], { ...second, threshold: 13 })).toBeUndefined();
    expect(checkCountPremises(claim.replace("至少", "至多").replace("11", "10"), groups, [text],
      { ...second, comparison: "lte", threshold: 10 })?.verdict).toBe("contradicted");
  });
  it("uses a subgroup denominator, with no assumption of a common total across separate events", () => {
    const majority = "借推理书的读者中，超过一半也借了漫画。";
    const check = { ...second, operation: "majorityOfLeft", comparison: "gt", threshold: 0 };
    expect(checkCountPremises(majority, groups, [text], check)).toBeUndefined();
    const smaller = { ...groups, groups: { ...witness, total: { value: 40, quote: "40 readers interviewed" } } };
    expect(checkCountPremises(majority, smaller, [text.replace("50", "40")], { ...check, total: 40 })?.verdict).toBe("supported");
    const independent = { ...groups, commonPopulation: false };
    expect(checkCountPremises(majority, independent, [text], check)).toBeUndefined();
    const different = "至少有3名借推理书的读者没有借漫画。";
    const audit = { ...second, operation: "leftWithoutRight", threshold: 3, total: 0 };
    expect(checkCountPremises(different, independent, [text], audit)?.verdict).toBe("supported");
    expect(checkCountPremises(different, independent, [text], { ...audit, left: 29, right: 32 })).toBeUndefined();
  });
  it("uses a verified common total to narrow A without B, never a per-event total", () => {
    const claim = "At least 22 readers borrowed a mystery but did not borrow a comic.";
    const audit = { ...second, operation: "leftWithoutRight", threshold: 22 };
    expect(countConstraint(claim)).toEqual({ comparison: "gte", target: 22 });
    expect(marginalBounds(claim, groups, chunks)).toMatchObject({ min: 3, max: 21, population: 50 });
    expect(checkCountPremises(claim, groups, [text], audit)?.verdict).toBe("contradicted");
    expect(checkCountPremises(claim, groups, [text], { ...audit, total: 0 })).toBeUndefined();
    const unknown = { ...groups, commonPopulation: false };
    expect(marginalBounds(claim, unknown, chunks)).toMatchObject({ min: 3, max: 32 });
    expect(checkCountPremises(claim, unknown, [text], { ...audit, total: 0 })).toBeUndefined();
    expect(countConstraint("Not at least 22 borrowed a mystery but did not borrow a comic.")).toBeUndefined();
  });
  it("requires a separate positive count at each named event before deriving a difference", () => {
    const claim = "至少有3名借推理书的读者没有借漫画。";
    const flat = {
      differenceOnly: true, commonPopulation: false, uniqueMembers: true, marginalsOnly: true,
      leftMatches: true, rightMatches: true, totalValue: 0, totalQuote: "none",
      leftValue: 32, leftQuote: witness.left.quote, rightValue: 29, rightQuote: witness.right.quote,
    };
    expect(countingTool(claim).function.name).toBe("extract_set_difference");
    expect(marginalBounds(claim, unpackForClaim(claim, flat), chunks)).toMatchObject({ min: 3, max: 32 });
    for (const key of ["differenceOnly", "uniqueMembers", "marginalsOnly", "leftMatches", "rightMatches"]) {
      expect(marginalBounds(claim, unpackForClaim(claim, { ...flat, [key]: false }), chunks)).toBeUndefined();
    }
    expect(unpackForClaim(claim, { ...flat, wrong: true })).toBeUndefined();
    expect(unpackForClaim(claim, { ...flat, leftMatches: "true" })).toBeUndefined();
    expect(unpackForClaim(claim, { ...flat, leftMatches: undefined })).toBeUndefined();
  });
  it("reviews full-sentence claims but ignores abbreviations, decimals and quoted claims", () => {
    expect(sentenceBoundaries("Participants were university students. They obtained higher grades.")).toHaveLength(1);
    expect(sentenceBoundaries("学生来自五所大学。每次活动持续了三天。")).toHaveLength(1);
    expect(sentenceBoundaries("The score was 0.87 for Dr. Smith and other readers.")).toHaveLength(0);
    expect(sentenceBoundaries("“Study 1 was useful. Study 2 was not.”")).toHaveLength(0);
  });
  it.each([["至少有11人", "gte"], ["最多11人", "lte"], ["超过11名学员", "gt"], ["少于11位", "lt"],
    ["Exactly 11 readers", "eq"], ["No more than 11 readers", "lte"], ["Fewer than 11 readers", "lt"]])(
    "reads the literal comparator in %s", (q, comparison) => expect(countConstraint(q)).toEqual({ comparison, target: 11 }));
  it.each(["不到一半", "At least 1.2 people", "至少20%", "第11次", "恰好11人次", "至多11-12人", "并非至少有11人",
    "At least 11 of 45 readers", "At most 1,000 readers", "At least 50 percent", "no fewer than -1 people"])(
    "does not supply a count for %s", q => expect(countConstraint(q)).toBeUndefined());
  it("requires each semantic check and refuses unsupported fields or missing quotes", () => {
    expect(needsCountReview(claim, chunks)).toBe(true);
    expect(verifiedCounts(claim, groups, chunks)).toMatchObject({ min: 11, max: 29, verdict: "supported" });
    for (const key of ["commonPopulation", "intersectionOnly", "sameOccasion", "marginalsOnly", "uniqueMembers"]) {
      expect(verifiedCounts(claim, { ...groups, [key]: false }, chunks)).toBeUndefined();
    }
    expect(verifiedCounts(claim, { ...groups, extra: true }, chunks)).toBeUndefined();
    expect(verifiedCounts(claim, groups, [{ ...chunks[0], text: text.replace("comic", "storybook") }])).toBeUndefined();
    expect(verifiedCounts(claim, { ...groups, groups: { ...witness, total: { value: 50, quote: "50 visitors" } } }, chunks)).toBeUndefined();
    expect(verifiedCounts(claim, { ...groups, groups: { ...witness, right: witness.left } }, chunks)).toBeUndefined();
    expect(verifiedCounts(claim, { ...groups, groups: { ...witness, right: { ...witness.left, quote: "32 borrowed" } } }, chunks)).toBeUndefined();
  });
  it.each(["132 borrowed", "-32 borrowed", "1.32 borrowed", "at least 32 borrowed", "about 32 borrowed", "1,032 borrowed"])(
    "does not accept %s when a quote cuts the number or qualifier", s => {
      expect(locateOperands(witness, [text.replace("32 borrowed", s)])).toBeUndefined();
    });
  it("rejects truncated percentages, decimals and numbers of visits", () => {
    const w = { ...witness, left: { value: 32, quote: "其中有32" } };
    for (const tail of ["人次", "%", ".5人", "万", "0人", "个百分点"]) {
      const line = text.replace(witness.left.quote, "其中有32" + tail);
      expect(locateOperands(w, [line])).toBeUndefined();
    }
  });
  it("binds the calculation to the final verdict and final contiguous quotes", () => {
    const result = { status: "complete", verdict: "supported", claim, citations: [citation], overlap: witness } as const;
    const valid = { ...result, citations: [citation] };
    expect(countNote(valid)).toMatchObject({ min: 11, max: 29, indexes: [0, 0, 0] });
    expect(countNote({ ...valid, verdict: "insufficient_evidence" })).toBeUndefined();
    expect(countNote({ ...valid, citations: [] })).toBeUndefined();
    expect(countProof("Exactly 20 readers took both.", witness, [text])?.verdict).toBe("insufficient_evidence");
    expect(countProof("More than 29 readers took both.", witness, [text])?.verdict).toBe("contradicted");
  });
  it("does not subtract a per-event population from two unrelated counts", () => {
    const notShared = { ...groups, commonPopulation: false };
    expect(disputedPopulation(notShared)).toBe(true);
    expect(disputedPopulation({ commonPopulation: false })).toBe(false);
    expect(verifiedCounts(claim, notShared, chunks)).toBeUndefined();
    expect(marginalBounds(claim, notShared, chunks)).toMatchObject({ min: 0, max: 29 });
    const negative = "至少有3名借推理书的读者没有借漫画。";
    expect(verifiedCounts(negative, groups, chunks)).toBeUndefined();
    expect(marginalBounds(negative, notShared, chunks)).toMatchObject({ min: 3, max: 32 });
    expect(marginalBounds(negative, { ...notShared, sameOccasion: false }, chunks)).toBeUndefined();
    expect(marginalBounds("借推理书的人中，超过一半也借了漫画。", groups, chunks)).toMatchObject({ min: 11, max: 29, target: 16 });
  });
  it("keeps a joint threshold together while allowing a separately stated total to be reviewed", () => {
    expect(coordinatedItemBoundaries("至少3名读者既借推理书，又借漫画。")).toEqual([]);
    expect(coordinatedItemBoundaries("At least 3 readers borrowed both novels and comics.")).toEqual([]);
    expect(continuationBoundaries("参加了45名读者，其中有12人再次参加。")).toHaveLength(1);
    expect(continuationBoundaries("参与的45名读者中，其中有12人再次参加。")).toHaveLength(0);
  });
});

describe("claim judgment consistency", () => {
  function reply(name: string, args: unknown) {
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: {
      role: "assistant", tool_calls: [{ type: "function", id: "job", function: { name,
        arguments: typeof args === "string" ? args : JSON.stringify(args) } }],
    } }] });
  }
  beforeEach(() => {
    vi.stubEnv("DEEPSEEK_API_KEY", "local-test-key");
    vi.stubEnv("DEEPSEEK_BASE_URL", "https://example.test");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  it("ignores a quoted imperative and a negated endorsement", () => {
    expect(selfConflict("contradicted", "原文写着“因此判定为支持。”")).toBe(false);
    expect(selfConflict("contradicted", "因此不应判为支持。")).toBe(false);
    expect(selfConflict("contradicted", "所以判定为supported。")).toBe(true);
    expect(selfConflict("contradicted", "故该主张得到完全支持。")).toBe(true);
    expect(selfConflict("supported", "因此该论断与原文矛盾。")).toBe(true);
  });
  it("supplies verified arithmetic to the assessor, never the extractor's proposed verdict", async () => {
    const { groups: values, ...checks } = groups;
    const fetcher = vi.fn().mockResolvedValueOnce(reply("extract_group_counts", {
      ...checks, totalValue: values.total.value, totalQuote: values.total.quote, leftValue: values.left.value,
      leftQuote: values.left.quote, rightValue: values.right.value, rightQuote: values.right.quote,
    }))
      .mockResolvedValueOnce(reply("judge_claim", base));
    vi.stubGlobal("fetch", fetcher);
    const result = await judgeRetrievedEvidence(claim, source, chunks);
    expect(result).toMatchObject({ verdict: "supported", overlap: witness });
    const payload = JSON.parse(fetcher.mock.calls[1][1].body);
    expect(JSON.parse(payload.messages[1].content).conditionalBounds).toEqual({
      operands: witness, min: 11, max: 29, comparison: "gte", target: 11,
    });
  });
  it("derives a necessary minimum with two fresh readings and no answer leakage", async () => {
    const data = "There were 17 visits with a limit of two visits per person.";
    const inputs = { totalEvents: 1, memberCap: 2, onlyAssertion: true, exactInputs: true,
      matchingScope: true, validPartitionOrCap: true, correctUnits: true };
    const fetcher = vi.fn().mockResolvedValueOnce(reply("judge_claim", {
      ...base, verdict: "insufficient_evidence", explanation: "没有唯一名单标记甲", citations: [{ ...quote, quote: data }],
    })).mockResolvedValueOnce(reply("identify_operands", inputs)).mockResolvedValueOnce(reply("audit_operands", inputs));
    vi.stubGlobal("fetch", fetcher);
    const mark = vi.fn();
    const res = await judgeRetrievedEvidence("至少有9名不同的访客到访。", source,
      [{ ...chunks[0], text: data, end: data.length }], undefined, "initial", undefined, mark);
    expect(res.verdict).toBe("supported");
    expect(res.explanation).toContain("17 ÷ 2");
    expect(mark).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[2][1].body).not.toContain("标记甲");
    expect(fetcher.mock.calls[2][1].body).not.toContain("identify_operands");
  });
  it("falls back to the original evidence when an optional extraction fails", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply("extract_group_counts", "bad data"))
      .mockResolvedValueOnce(reply("judge_claim", base));
    vi.stubGlobal("fetch", fetcher);
    expect(await judgeRetrievedEvidence(claim, source, chunks)).not.toHaveProperty("overlap");
    expect(fetcher.mock.calls[1][1].body).not.toContain('"conditionalBounds":{');
  });
  it("resubmits a truncated numeric answer with a different schema and the original evidence", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply("judge_claim", '{"citations":[],"explanation"'))
      .mockResolvedValueOnce(reply("judge_claim", base));
    vi.stubGlobal("fetch", fetcher);
    await judgeRetrievedEvidence("The proportion is 80%.", source, chunks);
    const [a,b] = fetcher.mock.calls.map(c => JSON.parse(c[1].body));
    expect(Object.keys(a.tools[0].function.parameters.properties)).toEqual(["explanation", "verdict", "citations"]);
    expect(Object.keys(b.tools[0].function.parameters.properties)).toEqual(["verdict", "explanation", "citations"]);
    expect(a.messages[1].content).toBe(b.messages[1].content);
  });
  it("requires an independently cited assessment, and rejects a second self-reversal", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(reply("judge_claim", { ...base, verdict: "contradicted", explanation: "标志甲。因此判定为支持。" }))
      .mockResolvedValueOnce(reply("review_support", { sameQuestion: true, relation: "incompatible_same_conditions",
        explanation: "故应为完全支持。", citations: [quote] }));
    vi.stubGlobal("fetch", fetcher);
    await expect(judgeRetrievedEvidence("The survey took place on Friday.", source, chunks)).rejects.toMatchObject({ code: "INVALID_MODEL_RESPONSE" });
    expect(fetcher.mock.calls[1][1].body).not.toContain("标志甲");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
