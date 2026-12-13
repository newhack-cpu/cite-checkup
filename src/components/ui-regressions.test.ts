import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { runClientPrivacyPrefilter } from "@/lib/claims/client-retrieval";
import { extractInTextCitations } from "@/lib/documents/in-text";
import { parseReferenceList } from "@/lib/verify/extract";
import type { ParsedRef, RefResult } from "@/lib/verify/types";
import { Checker } from "./checker";
import { ClaimChecker, nextHandoffState, prefilterSummary, type ClaimHandoff } from "./claim-checker";
import { DocumentImport, manuscriptImportNotice } from "./document-import";
import { ManuscriptPanel } from "./manuscript-panel";
import { isSubstantialPasteSelection, shouldDetachManuscript } from "./manuscript-session";
import { formatClientError, NETWORK_ERROR_MESSAGE } from "./network-error";
import { ResultCard } from "./result-card";

describe("P0 #1 — multi-citation <select> layout blowout & mobile scroll cue", () => {
  it("applies min-w-0 grid constraints, truncates long <option> labels to <=60 chars with full title tooltip, and keeps CTA shrink-0", () => {
    const longTitle =
      "An Extremely Comprehensive Longitudinal Multi-Center Observational Investigation Into Academic Reference Verification Hallucination Rates Across Disciplines";
    const refs = parseReferenceList(
      `[1] Smith J. Short baseline study. Nature, 2022, 10(1): 1-9.\n[2] Doe A. ${longTitle}. Journal of Academic Integrity, 2024, 15(3): 100-120.`,
    );
    const body = "Prior analyses compared hallucination rates across multiple academic settings [1, 2].";
    const citations = extractInTextCitations(body, refs);
    const html = renderToStaticMarkup(
      createElement(ManuscriptPanel, {
        title: "Long Select Manuscript",
        body,
        citations,
        refs,
        results: new Map<number, RefResult>(),
        onFocusRef() {},
        onCheckClaim() {},
        onClear() {},
      }),
    );

    // Collapsible wrapper & both grid columns enforce min-w-0 so native <select> cannot crush the left column
    expect(html).toContain('class="collapsible" data-open="true"><div class="min-w-0">');
    expect(html).toContain('class="min-w-0 max-h-[28rem]');
    expect(html).toContain('aria-live="polite" class="min-w-0 bg-paper/45 p-5"');

    // <select> has responsive truncation & full width bounds inside its label
    expect(html).toMatch(/<select[^>]*class="[^"]*w-full[^"]*max-w-full[^"]*min-w-0[^"]*truncate[^"]*"/);
    // CTA button stays uncrushed and visible
    expect(html).toMatch(/<button[^>]*shrink-0[^>]*>去核查这句论断/);

    // Long option label is truncated to <= 60 chars while keeping full title in title attribute
    const longOptionMatch = html.match(/<option value="2" title="([^"]+)">([^<]+)<\/option>/);
    expect(longOptionMatch).not.toBeNull();
    expect(longOptionMatch![1]).toContain(longTitle);
    expect(longOptionMatch![2].length).toBeLessThanOrEqual(60);
    expect(longOptionMatch![2]).toMatch(/… · 需提供原文$/);

    // globals.css enforces min-width: 0 on .collapsible > *
    const css = readFileSync(resolve(process.cwd(), "src/app/globals.css"), "utf8");
    expect(css).toMatch(/\.collapsible\s*>\s*\*\s*\{[^}]*min-width:\s*0;/);
  });

  it("renders partial-batch indicator and padded scrollable consistency detail container with bottom fade cue", () => {
    const refs = parseReferenceList(
      "[1] Baker A. First study on neural retrieval. Nature, 2021, 10: 1-5.\n[2] Jones B. Second study on citation checking. Science, 2022, 12: 6-10.\n[3] Jones B. Second study on citation checking. Science, 2022, 12: 6-10.",
    );
    // Out-of-order + uncited + duplicate issues trigger the consistency detail container
    const body = "Early work established this baseline [2] before reviewing earlier foundations [1].";
    const citations = extractInTextCitations(body, refs);
    const html = renderToStaticMarkup(
      createElement(ManuscriptPanel, {
        title: "Thesis Batch 1",
        body,
        citations,
        refs,
        totalImportedRefs: 95,
        results: new Map<number, RefResult>(),
        onFocusRef() {},
        onCheckClaim() {},
        onClear() {},
      }),
    );

    expect(html).toContain("分批体检（当前 3/95 条）");
    expect(html).toContain("max-h-56");
    expect(html).toContain("pb-4");
    expect(html).toContain("bg-gradient-to-t");
    expect(html).not.toContain("max-h-44");

    // End-to-end partial-batch consistency: body cites [1], [2], and out-of-batch [85]; with totalImportedRefs=95, no false orphan!
    const cleanBatchRefs = parseReferenceList(
      "[1] Baker A. First study on neural retrieval. Nature, 2021, 10: 1-5.\n[2] Jones B. Second study on citation checking. Science, 2022, 12: 6-10.",
    );
    const cleanBatchBody = "Prior studies established both claims [1, 2], and later chapters extended the model [85].";
    const cleanBatchCitations = extractInTextCitations(cleanBatchBody, cleanBatchRefs);
    const cleanBatchHtml = renderToStaticMarkup(
      createElement(ManuscriptPanel, {
        title: "Thesis Batch 1 Clean",
        body: cleanBatchBody,
        citations: cleanBatchCitations,
        refs: cleanBatchRefs,
        totalImportedRefs: 95,
        results: new Map<number, RefResult>(),
        onFocusRef() {},
        onCheckClaim() {},
        onClear() {},
      }),
    );
    expect(cleanBatchHtml).toContain("当前批次双向一致");
    expect(cleanBatchHtml).toContain("分批体检模式（当前 2 / 原导入 95 条）");
    expect(cleanBatchHtml).not.toContain("正文漏列");
  });
});

describe("P0 #2 — cross-manuscript body/DOI detachment & >80-ref partial batch preservation", () => {
  const paperAText = [
    "[1] Walters W H, Wilder E I. Fabrication and errors in the bibliographic citations generated by ChatGPT[J]. Scientific Reports, 2023, 13: 14045. doi:10.1038/s41598-023-41032-5",
    "[2] Vaswani A, Shazeer N. Attention is all you need[C]. NeurIPS, 2017. doi:10.48550/arXiv.1706.03762",
    "[3] Devlin J, Chang M W. BERT: Pre-training of deep bidirectional transformers[C]. NAACL, 2019. doi:10.18653/v1/N19-1423",
    "[4] Brown T, Mann B. Language models are few-shot learners[C]. NeurIPS, 2020. doi:10.48550/arXiv.2005.14165",
  ].join("\n");
  const paperBText = [
    "[1] LeCun Y, Bengio Y, Hinton G. Deep learning[J]. Nature, 2015, 521(7553): 436-444. doi:10.1038/nature14539",
    "[2] Hochreiter S, Schmidhuber J. Long short-term memory[J]. Neural Computation, 1997, 9(8): 1735-1780. doi:10.1162/neco.1997.9.8.1735",
    "[3] He K, Zhang X, Ren S, Sun J. Deep residual learning for image recognition[C]. CVPR, 2016: 770-778. doi:10.1109/CVPR.2016.90",
    "[4] Krizhevsky A, Sutskever I. ImageNet classification with deep convolutional neural networks[C]. NeurIPS, 2012. doi:10.1145/3065386",
  ].join("\n");
  const paperARefs = parseReferenceList(paperAText);
  const paperBRefs = parseReferenceList(paperBText);

  it("detects >=80% selection paste including partial-selection paste leaving trailing char", () => {
    expect(isSubstantialPasteSelection(0, 99, 100, paperBText)).toBe(true);
    expect(isSubstantialPasteSelection(0, 80, 100, paperBText)).toBe(true);
    expect(isSubstantialPasteSelection(0, 79, 100, paperBText)).toBe(false);
    expect(isSubstantialPasteSelection(0, 100, 100, "   ")).toBe(false);
  });

  it("detaches old manuscript when Paper A refs are replaced with Paper B via non-onPaste edit or DOI swap", () => {
    expect(
      shouldDetachManuscript({
        baselineRefs: paperARefs,
        baselineText: paperAText,
        nextRefs: paperBRefs,
        nextText: paperBText,
        substantialPaste: false,
      }),
    ).toBe(true);

    // Even keeping 1 of 4 Paper A entries + 3 Paper B entries must detach (>50% replaced)
    const mixed = parseReferenceList(`${paperARefs[0].raw}\n${paperBRefs.slice(1).map((r) => r.raw).join("\n")}`);
    expect(
      shouldDetachManuscript({
        baselineRefs: paperARefs,
        nextRefs: mixed,
        nextText: mixed.map((r) => r.raw).join("\n"),
        substantialPaste: false,
      }),
    ).toBe(true);

    // Same numbering/structure but different DOIs on 3 of 4 entries must detach
    const swappedDois = paperARefs.map((r, i): ParsedRef => (i < 3 ? { ...r, doi: `10.9999/other-${i}` } : r));
    expect(
      shouldDetachManuscript({
        baselineRefs: paperARefs,
        nextRefs: swappedDois,
        nextText: swappedDois.map((r) => r.raw).join("\n"),
        substantialPaste: false,
      }),
    ).toBe(true);
  });

  it("keeps manuscript attached for minor single-entry typo edits and for >80-ref batch 1 / batch 2 trims", () => {
    const minorEditText = paperAText.replace("Hallucination", "Hallucinations").replace("14045", "14046");
    const minorEditRefs = parseReferenceList(minorEditText);
    expect(
      shouldDetachManuscript({
        baselineRefs: paperARefs,
        baselineText: paperAText,
        nextRefs: minorEditRefs,
        nextText: minorEditText,
        substantialPaste: false,
      }),
    ).toBe(false);

    // 95-ref imported thesis trimmed to batch 1 [1..80] or batch 2 [81..95]
    const thesisLines = Array.from({ length: 95 }, (_, i) => `[${i + 1}] Author${i + 1}. Thesis Reference Topic Number ${i + 1}. Journal, 2023. doi:10.1000/thesis.${i + 1}`);
    const thesisRefs = parseReferenceList(thesisLines.join("\n"));
    const batch1Refs = thesisRefs.slice(0, 80);
    const batch2Refs = thesisRefs.slice(80);

    expect(
      shouldDetachManuscript({
        baselineRefs: thesisRefs,
        nextRefs: batch1Refs,
        nextText: batch1Refs.map((r) => r.raw).join("\n"),
        substantialPaste: false,
      }),
    ).toBe(false);

    expect(
      shouldDetachManuscript({
        baselineRefs: thesisRefs,
        nextRefs: batch2Refs,
        nextText: batch2Refs.map((r) => r.raw).join("\n"),
        substantialPaste: true,
      }),
    ).toBe(false);

    // Replacing a 95-ref thesis with foreign Paper B refs still detaches
    expect(
      shouldDetachManuscript({
        baselineRefs: thesisRefs,
        nextRefs: paperBRefs,
        nextText: paperBText,
        substantialPaste: false,
      }),
    ).toBe(true);
  });
});

describe("P1 #3 — ClaimChecker handoff persistence across Tab 1 edits", () => {
  it("never resets an active handoff when incoming handoff clears to null, and only switches on a new positive nonce", () => {
    const first: ClaimHandoff = { claim: "Claim A", doi: "10.1000/a", nonce: 1 };
    const second: ClaimHandoff = { claim: "Claim B", doi: "10.1000/b", nonce: 2 };

    const afterFirst = nextHandoffState(null, first);
    expect(afterFirst).toBe(first);

    // Tab 1 edit / clear sends null: MUST keep first handoff so ClaimForm is never unmounted
    expect(nextHandoffState(afterFirst, null)).toBe(first);
    expect(nextHandoffState(afterFirst, undefined)).toBe(first);
    // Same nonce re-render stays identical
    expect(nextHandoffState(afterFirst, { ...first })).toBe(first);
    // Fresh handoff with new positive nonce cleanly replaces it
    expect(nextHandoffState(afterFirst, second)).toBe(second);

    const html = renderToStaticMarkup(createElement(ClaimChecker, { handoff: first }));
    expect(html).toContain("Claim A");
    expect(html).toContain("10.1000/a");
  });
});

describe("P1 #5 — DocumentImport resetKey & accurate manuscript linkage copy", () => {
  it("differentiates matched in-text citations vs 0-citation manuscripts accurately", () => {
    expect(manuscriptImportNotice(3)).toContain("并关联论文正文引注");
    expect(manuscriptImportNotice(0)).toContain("已填入参考文献（正文中未识别到可配对的引注标记）");
    expect(manuscriptImportNotice(0)).not.toContain("并关联论文正文引注");

    const html = renderToStaticMarkup(createElement(DocumentImport, { onImport() {}, resetKey: 1, purpose: "references" }));
    expect(html).toContain("导入文件");
    expect(html).not.toContain("已填入参考文献");
  });
});

describe("P1 #7 & P2 #6 — Edge zero-match summary & Chinese network error copy", () => {
  it("surfaces zero-match fallback warning in prefilterSummary when zeroMatchFallback is true", () => {
    const base = {
      selectedText: "Sample",
      totalChars: 20_000,
      sentChars: 3_000,
      coveredChars: 3_000,
      keptLocalPercent: 85,
      totalChunks: 20,
      selectedChunks: 6,
      scrubbedHiddenCount: 0,
      scrubbedInstructionCount: 0,
      warnings: [] as string[],
      ms: 5,
    };
    expect(prefilterSummary(base)).not.toContain("未命中关键词");
    expect(prefilterSummary({ ...base, zeroMatchFallback: true })).toContain("词面预筛未命中关键词，已回退前 6 段");

    // End-to-end integration with runClientPrivacyPrefilter on cross-lingual long text (>6 chunks, 0 lexical overlap)
    const longEnglishDoc = Array.from(
      { length: 50 },
      (_, i) => `Section ${i + 1}. Randomized controlled trials evaluated longitudinal clinical pharmacology endpoints across participating university hospitals with standardized dosage protocols and blinded outcome assessment.`,
    ).join("\n\n");
    const prefilter = runClientPrivacyPrefilter("这项实验证明量子纠缠能够提高水稻产量", longEnglishDoc);
    expect(prefilter.totalChunks).toBeGreaterThan(6);
    expect(prefilter.zeroMatchFallback).toBe(true);
    expect(prefilterSummary(prefilter)).toContain("词面预筛未命中关键词");
  });

  it("maps raw browser fetch TypeErrors to Chinese copy while preserving domain Chinese messages", () => {
    expect(formatClientError(new TypeError("Failed to fetch"))).toBe(NETWORK_ERROR_MESSAGE);
    expect(formatClientError(new TypeError("Load failed"))).toBe(NETWORK_ERROR_MESSAGE);
    expect(formatClientError(new TypeError("NetworkError when attempting to fetch resource."))).toBe(NETWORK_ERROR_MESSAGE);
    expect(formatClientError(new TypeError("fetch failed"))).toBe(NETWORK_ERROR_MESSAGE);
    expect(formatClientError(new Error("Failed to fetch"))).toBe(NETWORK_ERROR_MESSAGE);
    expect(formatClientError(new Error("请求过于频繁，请稍后再试"))).toBe("请求过于频繁，请稍后再试");
  });
});

describe("Round 6 — 320px responsive layout, MCP offline copy, stable ManuscriptPanel key, and narrow FieldTable", () => {
  it("wraps Checker toolbar cleanly on small mobile and prevents primary CTA clipping", () => {
    const html = renderToStaticMarkup(createElement(Checker));
    expect(html).toContain("max-sm:w-full max-sm:flex-wrap max-sm:gap-y-2");
    expect(html).toMatch(/data-tour="start"[^>]*class="[^"]*min-w-fit[^"]*shrink-0[^"]*whitespace-nowrap[^"]*max-sm:ml-0[^"]*max-sm:grow[^"]*"/);
    expect(html).not.toMatch(/data-tour="start"[^>]*max-sm:flex-1/);

    // Non-detaching edits in editList must not bump manuscript.id or remount ManuscriptPanel,
    // and ManuscriptPanel must stay mounted for zero-citation partial batches (e.g. Batch 2 [81]..[95])
    const checkerSrc = readFileSync(resolve(process.cwd(), "src/components/checker.tsx"), "utf8");
    expect(checkerSrc).not.toContain("else setManuscript({ ...manuscript, id: ++manuscriptSeq.current })");
    expect(checkerSrc).toContain("key={manuscript.id}");
    expect(checkerSrc).toContain("manuscript && linkedRefs.length > 0");
    expect(checkerSrc).not.toContain("manuscript && inTextCitations.length > 0");

    // Batch 2 ([81]..[95]) with 0 in-text citations (body cites [1]..[80]) stays visible with 15 uncited warnings
    const batch2Refs = parseReferenceList(
      Array.from({ length: 15 }, (_, i) => `[${81 + i}] Author${81 + i}. Batch Two Study ${81 + i}. Journal, 2023. doi:10.1000/b2-${81 + i}`).join("\n"),
    );
    const batch2Body = "Earlier chapters cited foundational works [1] and [2] through [80].";
    const batch2Citations = extractInTextCitations(batch2Body, batch2Refs);
    expect(batch2Citations).toHaveLength(0);
    const batch2Html = renderToStaticMarkup(
      createElement(ManuscriptPanel, {
        title: "Thesis Batch 2",
        body: batch2Body,
        citations: batch2Citations,
        refs: batch2Refs,
        totalImportedRefs: 95,
        results: new Map<number, RefResult>(),
        onFocusRef() {},
        onCheckClaim() {},
        onClear() {},
      }),
    );
    expect(batch2Html).toContain("正文红笔批注工作台 · Thesis Batch 2");
    expect(batch2Html).toContain("分批体检（当前 15/95 条）");
    expect(batch2Html).toContain("文末未引");
    expect(batch2Html).toContain(">15<");
    expect(batch2Html).toContain("当前批次暂无可批注引注句");

    // Non-partial manuscript with 0 citations and 0 consistency issues still returns empty markup
    const emptyBodyRefs = parseReferenceList("[1] Solo A. Study. Journal, 2023.");
    const emptyBodyHtml = renderToStaticMarkup(
      createElement(ManuscriptPanel, {
        title: "No Citations",
        body: "Plain prose without any citation markers at all.",
        citations: [],
        refs: emptyBodyRefs,
        results: new Map<number, RefResult>(),
        onFocusRef() {},
        onCheckClaim() {},
        onClear() {},
      }),
    );
    expect(emptyBodyHtml).toBe("");
  });

  it("fits ClaimChecker 3-way evidence segmented pill cleanly below 390px without truncating Chinese labels", () => {
    const html = renderToStaticMarkup(createElement(ClaimChecker));
    expect(html).toContain("DOI 查原文");
    expect(html).toContain("提供文献正文");
    expect(html).toContain("论文图表截图");
    expect(html).toContain("p-0.5 text-[11px] max-[390px]:w-full min-[390px]:p-1 min-[390px]:text-[12.5px] sm:text-[13.5px]");
    expect(html).toContain("flex min-w-0 cursor-pointer items-center justify-center rounded-full px-1 py-1.5 text-center leading-tight");
  });

  it("routes McpPlayground catch errors through formatClientError instead of raw Failed to fetch", () => {
    const mcpSrc = readFileSync(resolve(process.cwd(), "src/components/mcp-playground.tsx"), "utf8");
    expect(mcpSrc).toContain('import { formatClientError } from "./network-error"');
    expect(mcpSrc).toContain('formatClientError(err, "请求失败")');
    expect(mcpSrc).not.toContain("err instanceof Error ? err.message");
    expect(formatClientError(new TypeError("Failed to fetch"), "请求失败")).toBe(NETWORK_ERROR_MESSAGE);
  });

  it("stacks ResultCard FieldTable label+badge above full-width values below @2xs while preserving @2xs/@lg columns", () => {
    const [refItem] = parseReferenceList(
      "[1] Hochreiter, S., & Schmidhuber, J. (1999). Long short-term memory. Neural Networks, 9(8), 1735-1780. doi:10.9999/wrong",
    );
    const result: RefResult = {
      index: 1,
      raw: refItem.raw,
      parsed: refItem,
      verdict: "mismatch",
      matchStatus: "confirmed",
      confidence: 0.94,
      summary: "文献存在，但 DOI 与数据库记录不符",
      issues: ["DOI 不符"],
      notes: [],
      fields: [{ field: "doi", status: "mismatch", cited: "10.9999/wrong", actual: "10.1162/neco.1997.9.8.1735" }],
      steps: [],
    };
    const html = renderToStaticMarkup(createElement(ResultCard, { refItem, result }));
    expect(html).toContain("grid-cols-[minmax(0,1fr)_auto]");
    expect(html).toContain("@2xs:grid-cols-[4.5rem_minmax(0,1fr)_auto]");
    expect(html).toContain("col-start-1 col-end-3 row-start-2");
    expect(html).toContain("col-start-1 col-end-3 row-start-3");
    expect(html).toContain("@2xs:col-start-3 @lg:col-start-4");
  });
});
