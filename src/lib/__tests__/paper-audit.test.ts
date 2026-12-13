import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ManuscriptPanel } from "../../components/manuscript-panel";
import { extractInTextCitations } from "../documents/in-text";
import { buildPaperAuditReport, selectAuditClaims, splitAnnotatedParagraphs, trustedClaimDoi } from "../paper-audit";
import { SAMPLE_MANUSCRIPT } from "../samples";
import { parseReferenceList } from "../verify/extract";
import { incompleteClaim } from "../claims/result";
import type { AuditedClaim } from "../paper-audit";
import type { RefResult } from "../verify/types";

describe("paper joint audit & inline annotation", () => {
  const refs = parseReferenceList(SAMPLE_MANUSCRIPT.references);
  const citations = extractInTextCitations(SAMPLE_MANUSCRIPT.body, refs);

  it("splits paragraphs into inline text and clickable citation marker segments", () => {
    const annotated = splitAnnotatedParagraphs(SAMPLE_MANUSCRIPT.body, citations);
    const markerSegments = annotated.flatMap((p) => p.segments).filter((s) => s.kind === "citation");
    expect(markerSegments.length).toBeGreaterThanOrEqual(5);
    expect(markerSegments.some((s) => s.text === "[1]" && s.refIndices.includes(1))).toBe(true);
    expect(markerSegments.some((s) => s.text === "[9]" && s.refIndices.includes(9))).toBe(true);
  });

  it("keeps two assertions in the same sentence separately checkable and attributable in the report", () => {
    const refs = parseReferenceList("[10] A. Smith. First study. 2020. doi:10.1000/live\n[72] B. Jones. Other study. 2021. doi:10.1000/video");
    const sentence = "Previous methods of scoring CSS have included both live coding [10] and the use of videos [72].";
    const cites = extractInTextCitations(sentence, refs);
    const results = new Map<number, RefResult>(refs.map(ref => [ref.index, {
      index: ref.index, raw: ref.raw, parsed: ref, verdict: "verified", matchStatus: "confirmed", summary: "",
      confidence: 1, fields: [], issues: [], notes: [], steps: [],
      match: { source: "crossref", authors: [], title: "Study", doi: ref.doi },
    }]));
    const [first, next] = selectAuditClaims(cites, refs, results);
    expect(first).toMatchObject({ doi: "10.1000/live", claim: "Previous methods of scoring CSS have included live coding." });
    expect(next).toMatchObject({ doi: "10.1000/video", context: { sentence, marker: "[72]", reference: "[72]" } });
    expect(next.key).not.toBe(first.key);
    const audits = new Map<string, AuditedClaim>([[first.key, { doi: first.doi, refIndex: first.refIndex,
      result: { ...incompleteClaim(first.claim), status: "complete", verdict: "supported" } }]]);
    expect(selectAuditClaims(cites, refs, results, 3, audits).map(c => c.key)).toEqual([next.key]);
    const report = buildPaperAuditReport({ title: "Methods", refs, results, citations: cites, claimAudits: audits });
    expect(report).toContain("已完成论断证据核查 1 项");
    expect(report).toContain("1 项可继续自动核查");
    expect(report).toContain(first.claim);
    expect(report).toContain(next.claim);
  });

  it("prioritizes quantitative verified-DOI claims and skips not_found citations", () => {
    const results = new Map<number, RefResult>([
      [1, { index: 1, raw: refs[0].raw, parsed: refs[0], verdict: "verified", summary: "已核实", confidence: 0.99, fields: [], issues: [], notes: [], steps: [], match: { title: "Fabrication", authors: [], source: "crossref", doi: "10.1038/s41598-023-41032-5" } }],
      [6, { index: 6, raw: refs[5].raw, parsed: refs[5], verdict: "not_found", summary: "查无此文", confidence: 0, fields: [], issues: ["DOI 未注册"], notes: [], steps: [] }],
      [9, { index: 9, raw: refs[8].raw, parsed: refs[8], verdict: "retracted", summary: "已撤稿", confidence: 0.99, fields: [], issues: ["已撤稿"], notes: [], steps: [], match: { title: "Lancet", authors: [], source: "crossref", doi: "10.1016/S0140-6736(97)11096-0" } }],
    ]);
    const picked = selectAuditClaims(citations, refs, results, 3);
    expect(picked.length).toBeGreaterThanOrEqual(2);
    expect(picked[0].refIndex).toBe(1); // 含 55%/18%/七成 数值断言 + 已核实，排第一
    expect(picked.some((p) => p.refIndex === 6)).toBe(false); // 查无此文被排除
  });

  it("builds a complete two-dimensional joint audit report", () => {
    const results = new Map<number, RefResult>([
      [1, { index: 1, raw: refs[0].raw, parsed: refs[0], verdict: "verified", summary: "已核实", confidence: 0.99, fields: [], issues: [], notes: [], steps: [] }],
      [6, { index: 6, raw: refs[5].raw, parsed: refs[5], verdict: "not_found", summary: "疑似不存在", confidence: 0, fields: [], issues: ["DOI 未注册"], notes: [], steps: [] }],
    ]);
    const report = buildPaperAuditReport({
      title: SAMPLE_MANUSCRIPT.title,
      refs,
      results,
      citations,
      claimAudits: new Map(),
      agentConfirmedCount: 1,
    });
    expect(report).toContain("论文引用双维联合审计报告");
    expect(report).toContain("AI 检索 Agent 补查");
    expect(report).toContain("DOI 未注册");
  });

  it("continues unvisited claims before retries and retains the denominator and source in the report", () => {
    const ref = refs[0];
    const doi = ref.doi!;
    const res: RefResult = { index: ref.index, raw: ref.raw, parsed: ref, verdict: "verified", summary: "",
      confidence: 1, fields: [], issues: [], notes: [], steps: [], matchStatus: "confirmed",
      match: { source: "crossref", authors: [], title: "Study", doi } };
    const results = new Map([[ref.index, res]]);
    const cites = extractInTextCitations(
      "The rate doubled in the first study [1]. Another experiment reported an increase of 20% [1]. A final study examined the authorship pattern [1]. This other claim cites an unchecked paper [4].", refs);
    expect(cites).toHaveLength(4);
    const audits = new Map<string, AuditedClaim>([
      [cites[0].id, { doi, refIndex: ref.index, result: { ...incompleteClaim(cites[0].cleanClaim), status: "complete", verdict: "insufficient_evidence" } }],
      [cites[1].id, { doi, refIndex: ref.index, result: incompleteClaim(cites[1].cleanClaim, "连接超时") }],
    ]);
    expect(selectAuditClaims(cites, refs, results, 3, audits).map((c) => c.citation.id)).toEqual([cites[2].id, cites[1].id]);
    const report = buildPaperAuditReport({ title: "审稿", refs, results, citations: cites, claimAudits: audits });
    expect(report).toContain("2 句可继续自动核查，1 句需先核验书目或补充原文");
    expect(report).toContain("已完成论断证据核查 1 句");
    expect(report).toContain("连接超时");
    expect(report).toContain("https://doi.org/" + doi);
    const updated = [{ ...cites[0], cleanClaim: "A revised assertion with the original reference." }];
    expect(selectAuditClaims(updated, refs, results, 3, audits)).toHaveLength(1);
  });

  it("blocks known-wrong or unconfirmed candidate DOIs from claim handoff", () => {
    const baseRef = { index: 1, raw: "Ref", kind: "journal" as const, lang: "en" as const, doi: "10.1000/wrong" };
    // Unchecked yet: falls back to ref.doi
    expect(trustedClaimDoi(baseRef, undefined)).toBe("10.1000/wrong");
    // Confirmed mismatch on DOI pointing to another paper (matchStatus undefined/candidate): blocked
    const wrongDoiRes: RefResult = {
      index: 1, raw: "Ref", parsed: baseRef, verdict: "mismatch", summary: "DOI 指向另一篇文献", confidence: 0,
      fields: [{ field: "doi", status: "mismatch", cited: "10.1000/wrong" }], issues: ["DOI 指向另一篇文献"], notes: [], steps: [],
      match: { title: "Other Paper", authors: [], source: "crossref", doi: "10.1000/wrong" },
    };
    expect(trustedClaimDoi(baseRef, wrongDoiRes)).toBeUndefined();
    // Candidate match only: blocked
    const candRes: RefResult = {
      index: 1, raw: "Ref", parsed: baseRef, verdict: "near_match", matchStatus: "candidate", summary: "相近候选", confidence: 0.7,
      fields: [], issues: [], notes: [], steps: [], match: { title: "Maybe", authors: [], source: "crossref", doi: "10.1000/cand" },
    };
    expect(trustedClaimDoi(baseRef, candRes)).toBeUndefined();
    // Confirmed same paper with metadata typo: uses database confirmed DOI
    const confirmedTypoRes: RefResult = {
      index: 1, raw: "Ref", parsed: baseRef, verdict: "mismatch", matchStatus: "confirmed", summary: "期刊名有误", confidence: 0.95,
      fields: [{ field: "venue", status: "mismatch" }], issues: ["期刊不符"], notes: [], steps: [],
      match: { title: "Right Paper", authors: [], source: "crossref", doi: "10.1000/right" },
    };
    expect(trustedClaimDoi(baseRef, confirmedTypoRes)).toBe("10.1000/right");
  });

  it("does not transfer a result from another manuscript with the same internal row number", () => {
    const ref = refs[0];
    const result: RefResult = {
      index: ref.index, raw: "Different article", parsed: ref, verdict: "verified", matchStatus: "confirmed",
      summary: "", confidence: 1, fields: [], issues: [], notes: [], steps: [],
      match: { title: "Different article", authors: [], source: "crossref", doi: "10.1000/unrelated" },
    };
    expect(trustedClaimDoi(ref, result)).toBeUndefined();
    expect(trustedClaimDoi(undefined, result)).toBeUndefined();
    expect(selectAuditClaims(citations, refs, new Map([[ref.index, result]]))).toEqual([]);
  });

  it("requires a checked source for automatic audits and blocks the cited DOI when verification did not establish identity", () => {
    const ref = refs[0];
    const base: RefResult = {
      index: ref.index, raw: ref.raw, parsed: ref, verdict: "unverifiable", summary: "", confidence: 0,
      fields: [], issues: [], notes: [], steps: [], match: { title: "Candidate", authors: [], source: "crossref", doi: ref.doi },
    };
    expect(ref.doi).toBeTruthy();
    expect(selectAuditClaims(citations, refs, new Map())).toEqual([]);
    for (const verdict of ["unverifiable", "error", "near_match", "not_found"] as const) {
      const result = { ...base, verdict };
      expect(trustedClaimDoi(ref, result)).toBeUndefined();
      expect(selectAuditClaims(citations, refs, new Map([[ref.index, result]]))).toEqual([]);
    }
    expect(trustedClaimDoi(ref, { ...base, verdict: "mismatch", matchStatus: "confirmed", fields: [{ field: "doi", status: "mismatch", cited: ref.doi }] })).toBeUndefined();
  });

  it("preserves each marker's specific reference and labels sparse original numbers in the audit report", () => {
    const sparse = parseReferenceList("[6] A. Smith. First paper. 2020. doi:10.1000/first\n[2] B. Jones. Later paper. 2021.");
    const body = "Study [2] found a difference while study [6] reported a baseline and also repeated it [2].";
    const cited = extractInTextCitations(body, sparse);
    const segments = splitAnnotatedParagraphs(body, cited)[0].segments;
    expect(segments.flatMap((s) => s.kind === "citation" ? [[s.text, s.refIndices]] : [])).toEqual([
      ["[2]", [2]], ["[6]", [1]], ["[2]", [2]],
    ]);
    const md = buildPaperAuditReport({ title: "Sources", refs: sparse, results: new Map(), citations: cited, claimAudits: new Map() });
    expect(md).toContain("[6] 未核验；[2] 未核验");
    expect(md).not.toContain("[1] 未核验");
  });

  it("appends deterministic cross-consistency findings to the audit report and renders clean vs flagged strips in ManuscriptPanel", () => {
    const mixedRefs = parseReferenceList([
      "[1] Alpha, A. (2023). Automated scientific reference auditing in manuscript workflows. Nature, 610, 10-20. doi:10.1000/alpha",
      "[2] Beta, B. (2023). Automated scientific reference auditing in manuscript workflows. Nature, 610, 10-20.",
      "[3] Gamma, C. (2021). Claim verification from open-access full text. Science, 372, 30-40. doi:10.1000/gamma",
      "[4] Delta, D. (2022). Uncited reference remaining in the bibliography. Cell, 185, 50-60.",
    ].join("\n"));
    const mixedBody = "First paragraph introduces later reference [3], mentions missing [14], and then cites [1] and [2].";
    const mixedCites = extractInTextCitations(mixedBody, mixedRefs);
    const report = buildPaperAuditReport({
      title: "Cross-consistency test",
      body: mixedBody,
      refs: mixedRefs,
      results: new Map(),
      citations: mixedCites,
      claimAudits: new Map(),
    });
    expect(report).toContain("## 四、正文与文末双向交叉体检");
    expect(report).toContain("孤立正文引注（正文引用但文末漏列）");
    expect(report).toContain("**[14]**");
    expect(report).toContain("文末未引用条目（参考文献列了但正文从未引用）");
    expect(report).toContain("**[4]**");
    expect(report).toContain("首次出现顺序乱序（GB/T 7714 顺序编码违例）");
    expect(report).toContain("**[1]** 首次出现晚于 **[3]**");
    expect(report).toContain("疑似重复著录");
    expect(report).toContain("**[1] ↔ [2]**");

    const flaggedHtml = renderToStaticMarkup(createElement(ManuscriptPanel, {
      title: "Flagged", body: mixedBody, refs: mixedRefs, results: new Map(), citations: mixedCites,
      hasResultCards: true, onFocusRef() {}, onCheckClaim() {}, onClear() {},
    }));
    expect(flaggedHtml).toContain("双向交叉体检");
    expect(flaggedHtml).toContain("正文漏列");
    expect(flaggedHtml).toContain("文末未引");
    expect(flaggedHtml).toContain("顺序乱序");
    expect(flaggedHtml).toContain("重复著录");

    const cleanRefs = parseReferenceList("[1] Alpha, A. (2023). Clean verified reference entry. Nature, 10, 1-5.");
    const cleanBody = "A completely clean manuscript cites its only reference properly [1].";
    const cleanCites = extractInTextCitations(cleanBody, cleanRefs);
    const cleanReport = buildPaperAuditReport({
      title: "Clean", body: cleanBody, refs: cleanRefs, results: new Map(), citations: cleanCites, claimAudits: new Map(),
    });
    expect(cleanReport).toContain("正文与文末双向一致");
    const cleanHtml = renderToStaticMarkup(createElement(ManuscriptPanel, {
      title: "Clean", body: cleanBody, refs: cleanRefs, results: new Map(), citations: cleanCites,
      onFocusRef() {}, onCheckClaim() {}, onClear() {},
    }));
    expect(cleanHtml).toContain("正文与文末双向一致");
    expect(cleanHtml).not.toContain("展开明细");
  });

  it("matches longer citation markers before shorter prefixes in splitAnnotatedParagraphs", () => {
    const threeRefs = parseReferenceList([
      "[1] Alpha, A. (2020). First study. Nature, 1, 1-5.",
      "[2] Beta, B. (2021). Second study. Science, 2, 1-5.",
      "[3] Gamma, C. (2022). Third study. Cell, 3, 1-5.",
    ].join("\n"));
    const body = "早期研究[1]验证了该假设，而后续系列工作[1]-[3]进一步扩展了实验规模。";
    const cites = extractInTextCitations(body, threeRefs);
    expect(cites).toHaveLength(1);
    const annotated = splitAnnotatedParagraphs(body, cites);
    const markerSegments = annotated[0].segments.filter((s) => s.kind === "citation");
    expect(markerSegments.map((s) => [s.text, s.refIndices])).toEqual([
      ["[1]", [1]],
      ["[1]-[3]", [1, 2, 3]],
    ]);
  });

  it("keeps DOI URLs unescaped for underscores, safely encodes SICI DOIs, escapes markers in Markdown headings, and notes partial batches", () => {
    const underscoreDoi = "10.1000/journal_test_2023";
    const siciDoi = "10.1002/(SICI)1097-0266(199708)18:7<509::AID-SMJ882>3.0.CO;2-Z";
    const twoRefs = parseReferenceList([
      `[1] Alpha, A. (2023). First study with underscore DOI. Nature, 10, 1-5. doi:${underscoreDoi}`,
      `[2] Teece, D. (1997). Dynamic capabilities and strategic management. SMJ, 18, 509-533. https://doi.org/${siciDoi}`,
    ].join("\n"));
    const body = "第一句引用了带下划线 DOI 的研究[1]。第二句引用了早期文献[2]并提及其他批次文献[85]。";
    const cites = extractInTextCitations(body, twoRefs);
    const audits = new Map<string, AuditedClaim>([
      [cites[0].id, { doi: underscoreDoi, refIndex: 1, result: { ...incompleteClaim(cites[0].cleanClaim), status: "complete", verdict: "supported" } }],
      [cites[1].id, { doi: siciDoi, refIndex: 2, result: { ...incompleteClaim(cites[1].cleanClaim), status: "complete", verdict: "supported" } }],
    ]);
    const report = buildPaperAuditReport({
      title: "DOI & Markdown Test",
      body,
      refs: twoRefs,
      results: new Map(),
      citations: cites,
      claimAudits: audits,
      totalImportedRefs: 95,
    });

    expect(report).toContain(`https://doi.org/${underscoreDoi}`);
    expect(report).not.toContain("journal\\_test\\_2023");
    expect(report).toContain("https://doi.org/10.1002/(SICI)1097-0266(199708)18:7%3C509::AID-SMJ882%3E3.0.CO;2-Z");
    expect(report).toContain("### \\[1\\] · [1] 未核验");
    expect(report).toContain("仅核验整篇原稿参考文献的其中一批");
    expect(report).not.toContain("**[85]**");
  });
});
