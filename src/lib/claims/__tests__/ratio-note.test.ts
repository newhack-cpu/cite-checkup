import { describe, expect, it } from "vitest";
import { ratioNote } from "../ratio-note";
import type { ClaimCitation } from "../types";

function q(quote: string, sourceId = "s"): ClaimCitation {
  return { sourceId, chunkId: "c", quote, start: 0, end: quote.length };
}

describe("ratioNote", () => {
  it("preserves spelling, original denominators and actual citation index", () => {
    const citations = [q("Participants were enrolled."), q("Four   out of FIVE responded.")];
    const before = JSON.stringify(citations);
    const note = ratioNote("160/200 patients responded.", citations);
    expect(note).toMatchObject({
      claimExpression: "160/200",
      evidenceExpression: "Four   out of FIVE",
      claimFraction: "160/200",
      evidenceFraction: "4/5",
      reducedFraction: "4/5",
      citationIndex: 1,
    });
    expect(note?.reminder).toContain("不同样本");
    expect(note).not.toHaveProperty("verdict");
    expect(JSON.stringify(citations)).toBe(before);
  });

  it.each([
    ["80%", "4 of 5 patients", "4/5"],
    ["80 percent", "four out of five", "4/5"],
    ["Eighty per cent", "160/200", "4/5"],
    ["占比为80％", "五分之四", "4/5"],
    ["百分之八十", "二百分之一百六十", "4/5"],
    ["每五人中有四人", "80%", "4/5"],
    ["五位志愿者中有四人完成", "80%", "4/5"],
    ["50名报名者中有36名到场", "72%", "18/25"],
    ["20名参与者中有16位同意", "80%", "4/5"],
    ["百分之十二点五", "1 out of 8", "1/8"],
    ["12.500000 %", "1/8 of cases", "1/8"],
    ["25%", "twenty-five of one hundred", "1/4"],
    ["0%", "0 of 15", "0/1"],
    ["100%", "240/240", "1/1"],
    ["0.000001%", "1/100000000", "1/100000000"],
  ])("reduces %s and %s exactly", (claim, quote, reduced) => {
    expect(ratioNote(claim, [q(quote)])?.reducedFraction).toBe(reduced);
  });

  it.each([
    "Dose of 4/5 g.", "患者在4/5复诊。", "no higher than 80%", "no fewer than four out of five", "服用4/5克", "80 percentage points", "80 percent points", "80%-point change",
    "80% pts.", "80% 个百分点", "80个百分点", "约80%", "80%左右",
    "approximately 80%", "at least 80%", "nearly four out of five",
    "80% or more", "≥80%", "80% ± 2%", "-80%", "0.80%",
    "80% and 60%", "80% of 200", "4 of 5 in 2024", "80–90%",
    "4/5/2024", "on 4/5", "截至4/5", "4/5", "04/05", "4/5 mg",
    "4/5 stars", "Page 4 of 5", "4 of 5%", "4 of 5 or 8 of 10",
    "4.0 out of 5", "4/0", "80/0", "eighty percent CI", "1,080%",
    "1e80%", "80%ile", "80%%", "四人中有五人", "五人中有四例",
    "五分之四点零", "百分之八十多", "百分之八十个百分点",
    "五人中有四人次", "五人中有四人年", "五名读者中有四份", "五名受访者中有四人次",
    "not 80%", "80% less than 90%", "80%:20%", "80%/year",
  ])("abstains on either side for %s", value => {
    expect(ratioNote("80%", [q(value)])).toBeUndefined();
    expect(ratioNote(value, [q("80%")])).toBeUndefined();
  });

  it("does not infer equality by rounding", () => {
    expect(ratioNote("33.333333%", [q("1 out of 3")])).toBeUndefined();
    expect(ratioNote("80.000001%", [q("4 of 5")])).toBeUndefined();
  });

  it("does not concatenate citations or choose among different quantities", () => {
    expect(ratioNote("80%", [])).toBeUndefined();
    expect(ratioNote("80%", [q("four out of"), q("five")])).toBeUndefined();
    expect(ratioNote("80%", [q("4 of 5"), q("20%")])).toBeUndefined();
    expect(ratioNote("80%", [q("4 of 5"), q("160/200")])).toBeUndefined();
    expect(ratioNote("80%", [q("4 of 5"), q("N = 200")])).toBeUndefined();
    expect(ratioNote("80%", [q("4 of 5"), q("Methods", "other")])).toBeUndefined();
    expect(ratioNote("80%", [q("No quantitative results.")])).toBeUndefined();
  });
});
