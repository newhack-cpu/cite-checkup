import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkContradictionScope, isGroundedArticleReference } from "../assist";
import { checkClaim } from "../index";
import * as sources from "../sources";
import type { ClaimSource } from "../types";

const doi = "10.1234/example";
const source: ClaimSource = { id: "source-1", kind: "plos_fulltext", doi, title: "A practice task in Dutch volunteers: a randomized trial", label: "Article", scope: "full_text", totalChars: 84, retrievedAt: "2026-12-04" };
const claim = "In the Dutch practice trial, each score was the last observation.";
const quote = "For each participant, the daily score was the mean of four observations.";
const flag = "participants over 80";

beforeEach(() => {
  vi.stubEnv("DEEPSEEK_API_KEY", "test-only");
  vi.stubEnv("DEEPSEEK_BASE_URL", "https://api.deepseek.com");
  vi.spyOn(sources,"fetchDoiEvidence").mockResolvedValue({source,text:quote,warnings:[]});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function responder(handlers: Record<string, unknown>) {
  const calls: { tool: string; system: string; input: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => {
    const { tool_choice, messages } = JSON.parse(String(init.body));
    const name = tool_choice.function.name;
    calls.push({tool:name, system:messages[0].content, input:JSON.parse(messages[1].content)});
    if (!(name in handlers)) throw new Error("unexpected tool: "+name);
    return Response.json({choices:[{finish_reason:"tool_calls",message:{role:"assistant",tool_calls:[{
      id:"test",type:"function",function:{name,arguments:JSON.stringify(handlers[name])},
    }]}}]});
  }));
  return calls;
}

const initial = {verdict:"contradicted",explanation:"该文明确报告用四次观测的均值。",citations:[{sourceId:"source-1",chunkId:"source-1-c1",quote}]};
const ordinary = {comparison:"Check the ordinary method.",finding:"ordinary_scope",assertion:"",memberQuote:"",resultQuote:""};

describe("article identity in contradiction scope review", () => {
  it("passes a verified citation description to the first and set reviews without changing the quoted evidence", async () => {
    const calls = responder({judge_claim:initial,check_scope:{qualifiers:[]},check_set_scope:ordinary});
    const result = await checkClaim({claim,doi});
    expect(result.verdict).toBe("contradicted");
    const reviews = calls.filter(c => c.tool !== "judge_claim");
    expect(reviews.map(c => c.tool)).toEqual(["check_scope","check_set_scope"]);
    for (const c of reviews) {
      expect(c.input).toMatchObject({articleIdentity:{doi,title:source.title,leadingReference:"In the Dutch practice trial"}, quotes:[quote],context:[quote]});
      expect(c.system).toContain("Only a quotation may supply the result");
    }
  });

  it("retains an unreported subgroup after all three reviews despite a matching study title", async () => {
    const subgroupClaim = "In the Dutch practice trial, participants over 80 had higher mean scores.";
    const calls = responder({judge_claim:initial,check_scope:{qualifiers:[{qualifier:flag,inQuote:false}]},check_set_scope:ordinary,
      review_scope_answers:{items:[{index:0,comparison:"The quoted method does not report an age-specific result.",basis:"different_or_unknown",role:"restriction",answerSpan:"",coexistence:"possible_or_unknown",opposingQuote:"",scopeQuote:""}]}});
    const result = await checkClaim({claim:subgroupClaim,doi});
    expect(result.verdict).toBe("insufficient_evidence");
    expect(result.explanation).toContain(flag);
    const reviews = calls.filter(c => c.tool !== "judge_claim");
    expect(reviews.map(c => c.tool)).toEqual(["check_scope","check_set_scope","review_scope_answers"]);
    for (const c of reviews) {
      expect(c.input.articleIdentity).toEqual({doi,title:source.title,leadingReference:"In the Dutch practice trial"});
      expect(c.input.quotes).toEqual([quote]);
    }
  });

  it("rejects a proposed counterexample made from the title alone", async () => {
    responder({check_scope:{qualifiers:[{qualifier:flag,inQuote:false}]},
      check_set_scope:{comparison:"proposed title evidence",finding:"member_conflict",assertion:"higher mean scores",memberQuote:"Dutch volunteers",resultQuote:source.title}});
    const result = await checkContradictionScope("In the Dutch practice trial, participants over 80 had higher mean scores.",[quote],[quote],new AbortController().signal,source);
    expect(result).toEqual({sameScope:false,missing:[flag]});
  });

  it("omits identity when the requested DOI and returned source DOI do not agree", async () => {
    vi.mocked(sources.fetchDoiEvidence).mockResolvedValue({source:{...source,doi:"10.1234/other"},text:quote,warnings:[]});
    const calls = responder({judge_claim:initial,check_scope:{qualifiers:[]},check_set_scope:ordinary});
    await checkClaim({claim,doi});
    for (const c of calls.filter(call => call.tool !== "judge_claim")) {
      expect(c.input).not.toHaveProperty("articleIdentity");
      expect(c.system).not.toContain("articleIdentity");
    }
  });

  it("keeps the existing review prompts and payloads for ordinary claims, pasted text, alternate preprints, or missing metadata", async () => {
    const signal = new AbortController().signal;
    const comparisons: [string, Partial<ClaimSource>][] = [
      ["In Dutch volunteers, the daily scores decreased.", {}], ["The Dutch practice trial found a decrease.", {}],
      [claim,{kind:"user_provided"}],[claim,{kind:"arxiv_fulltext"}],[claim,{title:undefined}],[claim,{doi:undefined}],
    ];
    for (const [wording,overrides] of comparisons) {
      const calls = responder({check_scope:{qualifiers:[]},check_set_scope:ordinary});
      await checkContradictionScope(wording,[quote],[quote],signal);
      const baseline = [...calls];
      calls.length = 0;
      await checkContradictionScope(wording,[quote],[quote],signal,{...source,...overrides});
      expect(calls).toEqual(baseline);
      expect(calls[0].input).not.toHaveProperty("articleIdentity");
    }
  });

  it("recognizes a punctuated Chinese introductory study reference", async () => {
    const calls = responder({check_scope:{qualifiers:[]}});
    await checkContradictionScope("在荷兰练习试验中，得分下降了。",[quote],[quote],new AbortController().signal,source);
    expect(calls[0].input.articleIdentity).toEqual({doi,title:source.title,leadingReference:"在荷兰练习试验中"});
  });

  describe("resolving a flagged DOI-verified article reference while blocking real subgroups", () => {
    const catSource: ClaimSource = {
      id: "source-1", kind: "plos_fulltext", doi: "10.1371/journal.pone.0223492",
      title: "The effect of a hiding box on stress levels and body weight in Dutch shelter cats; a randomized controlled trial",
      label: "PLOS", scope: "full_text", totalChars: 120, retrievedAt: "2026-12-06",
    };
    const methodQuote = "The scores of the four samplings were averaged to assign an overall CSS for each separate cat per day.";
    const c2Claim = "In the Dutch hiding-box study, the daily Cat-Stress-Score for each cat was just the final observation rather than an average of multiple samplings.";
    const deafClaim = "In the Dutch hiding-box study, among congenitally deaf shelter cats, the mean Cat-Stress-Score on day 2 was higher in the hiding-box group than in the control group.";
    const day2Quote = "At all other days the mean CSS of the hiding box group is significantly lower than the mean CSS in the control group, largest at Day 2 (-0.99, 95%CI: -1.38 to -0.61)";

    it("resolves a flagged leading article reference via grounded title + verbatim opposing quote (C2)", async () => {
      vi.spyOn(sources, "fetchDoiEvidence").mockResolvedValue({ source: catSource, text: methodQuote, warnings: [] });
      const calls = responder({
        judge_claim: { verdict: "contradicted", explanation: "原文明确说明取四次采样的均值。", citations: [{ sourceId: "source-1", chunkId: "source-1-c1", quote: methodQuote }] },
        check_scope: { qualifiers: [{ qualifier: "Dutch hiding-box study", inQuote: false }] },
        check_set_scope: ordinary,
        review_scope_answers: {
          items: [{
            index: 0, comparison: "Leading phrase names this DOI-verified study; the quote reports this study's own daily CSS averaging method.",
            basis: "same_attribute", role: "article_reference", answerSpan: "", coexistence: "mutually_exclusive",
            opposingQuote: "The scores of the four samplings were averaged to assign an overall CSS for each separate cat per day.", scopeQuote: "",
          }],
        },
      });
      const result = await checkClaim({ claim: c2Claim, doi: catSource.doi });
      expect(result.verdict).toBe("contradicted");
      expect(calls.map(c => c.tool)).toEqual(["judge_claim", "check_scope", "check_set_scope", "review_scope_answers"]);
    });

    it("never lets article_reference clear an unreported subgroup such as congenitally deaf shelter cats", async () => {
      vi.spyOn(sources, "fetchDoiEvidence").mockResolvedValue({ source: catSource, text: day2Quote, warnings: [] });
      responder({
        judge_claim: { verdict: "contradicted", explanation: "第2天隐藏箱组均值显著更低。", citations: [{ sourceId: "source-1", chunkId: "source-1-c1", quote: day2Quote }] },
        check_scope: { qualifiers: [{ qualifier: "Dutch hiding-box study", inQuote: false }, { qualifier: "congenitally deaf", inQuote: false }] },
        check_set_scope: ordinary,
        review_scope_answers: {
          items: [
            { index: 0, comparison: "Article name.", basis: "same_attribute", role: "article_reference", answerSpan: "", coexistence: "mutually_exclusive", opposingQuote: day2Quote, scopeQuote: "" },
            // Even if a faulty model tries to misclassify the subgroup as article_reference, deterministic validation rejects it.
            { index: 1, comparison: "Trying to waive subgroup.", basis: "same_attribute", role: "article_reference", answerSpan: "", coexistence: "mutually_exclusive", opposingQuote: day2Quote, scopeQuote: "" },
          ],
        },
      });
      const result = await checkClaim({ claim: deafClaim, doi: catSource.doi });
      expect(result.verdict).toBe("insufficient_evidence");
      expect(result.explanation).toContain("congenitally deaf");
      expect(result.explanation).not.toContain("Dutch hiding-box study");
    });

    it("does not let check_set_scope member_conflict on an aggregate-only mean claim bypass an uncovered subgroup", async () => {
      vi.spyOn(sources, "fetchDoiEvidence").mockResolvedValue({ source: catSource, text: day2Quote, warnings: [] });
      responder({
        judge_claim: { verdict: "contradicted", explanation: "第2天隐藏箱组均值显著更低。", citations: [{ sourceId: "source-1", chunkId: "source-1-c1", quote: day2Quote }] },
        check_scope: { qualifiers: [{ qualifier: "congenitally deaf", inQuote: false }] },
        check_set_scope: {
          comparison: "Mean CSS was lower at Day 2.", finding: "member_conflict",
          assertion: "mean Cat-Stress-Score on day 2 was higher in the hiding-box group than in the control group",
          memberQuote: "hiding box group", resultQuote: "significantly lower than the mean CSS in the control group, largest at Day 2",
        },
        review_scope_answers: {
          items: [{ index: 0, comparison: "Unreported hearing subgroup.", basis: "different_or_unknown", role: "restriction", answerSpan: "", coexistence: "possible_or_unknown", opposingQuote: "", scopeQuote: "" }],
        },
      });
      const result = await checkClaim({ claim: deafClaim, doi: catSource.doi });
      expect(result.verdict).toBe("insufficient_evidence");
      expect(result.explanation).toContain("congenitally deaf");
    });

    it("rejects article_reference when a leading phrase injects an ungrounded subgroup, wrong country, or title-only quote", async () => {
      const identity = { doi: catSource.doi!, title: catSource.title!, leadingReference: "In the Dutch hiding-box study" };
      expect(isGroundedArticleReference("Dutch hiding-box study", c2Claim, identity)).toBe(true);
      expect(isGroundedArticleReference("congenitally deaf", deafClaim, identity)).toBe(false);
      expect(isGroundedArticleReference("Dutch deaf-cat hiding-box study", "In the Dutch deaf-cat hiding-box study, CSS was one score.", { ...identity, leadingReference: "In the Dutch deaf-cat hiding-box study" })).toBe(false);
      expect(isGroundedArticleReference("Belgian hiding-box study", "In the Belgian hiding-box study, CSS was one score.", { ...identity, leadingReference: "In the Belgian hiding-box study" })).toBe(false);
      expect(isGroundedArticleReference("Dutch", "In the Dutch hiding-box study, Dutch cats scored higher.", identity)).toBe(false);

      // Even for a grounded leading phrase, an opposingQuote taken from the title instead of retrieved quotes is rejected.
      responder({
        check_scope: { qualifiers: [{ qualifier: "Dutch hiding-box study", inQuote: false }] },
        check_set_scope: ordinary,
        review_scope_answers: {
          items: [{ index: 0, comparison: "Using title.", basis: "same_attribute", role: "article_reference", answerSpan: "", coexistence: "mutually_exclusive", opposingQuote: catSource.title!, scopeQuote: "" }],
        },
      });
      expect(await checkContradictionScope(c2Claim, [methodQuote], [methodQuote], new AbortController().signal, catSource))
        .toEqual({ sameScope: false, missing: ["Dutch hiding-box study"] });
    });
  });
});
