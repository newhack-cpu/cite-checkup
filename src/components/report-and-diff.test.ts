import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { extractInTextCitations } from "@/lib/documents/in-text";
import { parseReferenceList } from "@/lib/verify/extract";
import type { RefResult, WorkRecord } from "@/lib/verify/types";
import { DocumentImport } from "./document-import";
import { Intro } from "./intro";
import { ManuscriptPanel } from "./manuscript-panel";
import { McpPlayground } from "./mcp-playground";
import { ReportSummary } from "./report-summary";
import { ResultCard } from "./result-card";

const lstm: WorkRecord = {
  source: "crossref",
  doi: "10.1162/neco.1997.9.8.1735",
  title: "Long Short-Term Memory",
  authors: [{ family: "Hochreiter", given: "Sepp" }, { family: "Schmidhuber", given: "Jürgen" }],
  year: 1997,
  venue: "Neural Computation",
  volume: "9",
  issue: "8",
  pages: "1735-1780",
  type: "journal-article",
};

describe("ReportSummary and ResultCard visual upgrades", () => {
  it("renders inline SVG integrity dashboard and batch corrected export triggers", () => {
    const refs = parseReferenceList(
      "[1] Hochreiter, S., & Schmidhuber, J. (1997). Long short-term memory. Neural Networks, 9(8), 1735–1780.\n[2] Smith, J. (2021). Fake paper. Nature, 10, 1–5.",
    );
    const results = new Map<number, RefResult>([
      [1, {
        index: 1, raw: refs[0].raw, parsed: refs[0], verdict: "mismatch", matchStatus: "confirmed",
        confidence: 0.96, summary: "文献存在，但期刊/会议与数据库记录不符",
        issues: ["期刊不符"], notes: [], fields: [{ field: "venue", status: "mismatch", cited: "Neural Networks", actual: "Neural Computation" }],
        steps: [], match: lstm, suggestion: "HOCHREITER S, SCHMIDHUBER J. Long Short-Term Memory[J]. Neural Computation, 1997, 9(8): 1735-1780.",
      }],
      [2, {
        index: 2, raw: refs[1].raw, parsed: refs[1], verdict: "not_found",
        confidence: 0, summary: "疑似不存在", issues: ["查无此文"], notes: [], fields: [], steps: [],
      }],
    ]);

    const html = renderToStaticMarkup(createElement(ReportSummary, {
      refs, results, running: false, complete: true, elapsedMs: 1850, filter: "all", onFilter() {},
    }));
    expect(html).toContain("引用健康度 25 分");
    expect(html).toContain("引用体检结论分布");
    expect(html).toContain("复制全部已修正规范引文");
    expect(html).toContain("规范引文与导出");
    expect(html).toContain("自动修正误写");
    expect(html).toContain("待人工复核");
  });

  it("renders red-strikethrough cited diff vs jade database diff for mismatch fields in ResultCard", () => {
    const [refItem] = parseReferenceList(
      "[4] Hochreiter, S., & Schmidhuber, J. (1999). Long short-term memory. Neural Networks, 9(8), 1735–1780. https://doi.org/10.9999/wrong",
    );
    const result: RefResult = {
      index: 1,
      raw: refItem.raw,
      parsed: refItem,
      verdict: "mismatch",
      matchStatus: "confirmed",
      confidence: 0.94,
      summary: "文献存在，但有 3 处信息与数据库记录不符",
      issues: ["年份不符", "期刊不符", "DOI 不符"],
      notes: [],
      fields: [
        { field: "title", status: "match", cited: "Long short-term memory", actual: "Long Short-Term Memory" },
        { field: "year", status: "mismatch", cited: "1999", actual: "1997" },
        { field: "venue", status: "mismatch", cited: "Neural Networks", actual: "Neural Computation" },
        { field: "doi", status: "mismatch", cited: "10.9999/wrong", actual: "10.1162/neco.1997.9.8.1735" },
      ],
      steps: [],
      match: lstm,
      suggestion: "HOCHREITER S, SCHMIDHUBER J. Long Short-Term Memory[J]. Neural Computation, 1997.",
    };

    const html = renderToStaticMarkup(createElement(ResultCard, { refItem, result }));
    // Granular venue diff: only differing words highlighted
    expect(html).toContain("Neural ");
    expect(html).toMatch(/<del[^>]*>Networks<\/del>/);
    expect(html).toMatch(/<ins[^>]*>Computation<\/ins>/);
    // Whole year diff
    expect(html).toMatch(/<del[^>]*>1999<\/del>/);
    expect(html).toMatch(/<ins[^>]*>1997<\/ins>/);
    // Wrong DOI struck through, database DOI stays a clickable jade link inside <ins>
    expect(html).toMatch(/<del[^>]*>10\.9999\/wrong<\/del>/);
    expect(html).toMatch(/<ins[^>]*><a[^>]*href="https:\/\/doi\.org\/10\.1162\/neco\.1997\.9\.8\.1735"[^>]*>10\.1162\/neco\.1997\.9\.8\.1735<\/a><\/ins>/);
  });

  it("offers direct start-check CTA inside ManuscriptPanel before results arrive", () => {
    const refs = parseReferenceList("[1] Baker. First paper. 2021. doi:10.1000/safe");
    const body = "Prior work observed this trend [1].";
    const citations = extractInTextCitations(body, refs);
    const html = renderToStaticMarkup(createElement(ManuscriptPanel, {
      title: "Demo", body, refs, results: new Map(), citations,
      onStartCheck() {}, onFocusRef() {}, onCheckClaim() {}, onClear() {},
    }));
    expect(html).toContain("开始书目体检");
    expect(html).not.toContain("一键联合审计");
  });

  it("renders McpPlayground with semantic <code> elements and a non-overlapping copy bar above <pre>", () => {
    const html = renderToStaticMarkup(createElement(McpPlayground, { onClose() {} }));
    expect(html).not.toContain("`");
    expect(html).toContain("<code");
    expect(html).toContain("@modelcontextprotocol/sdk</code>");
    expect(html).toContain("maxToolInputElements: 16</code>");
    const copyIndex = html.indexOf(">复制</button>");
    const preIndex = html.indexOf("claude mcp add --transport http cite-checkup");
    expect(copyIndex).toBeGreaterThan(-1);
    expect(preIndex).toBeGreaterThan(copyIndex);
    // Ensure the copy button does not use absolute overlay positioning and modal backdrop sits above passive tour invite
    const copyButtonMatch = html.match(/<button[^>]*>[^<]*(?:<svg[\s\S]*?<\/svg>)?复制<\/button>/);
    expect(copyButtonMatch?.[0]).toBeTruthy();
    expect(copyButtonMatch?.[0]).not.toContain("absolute");
    expect(html).toContain("z-[95]");
  });

  it("keeps first-paint mobile layout stable and disables SVG ink filter on animated Intro seal", () => {
    const html = renderToStaticMarkup(createElement(Intro));
    expect(html).toContain("intro-seal");
    expect(html).not.toContain("url(#ink)");
    // References toolbar reserves the 截图识别 slot on initial SSR render (disabled until /api/vision resolves) to prevent CLS
    const refImportHtml = renderToStaticMarkup(createElement(DocumentImport, { onImport() {}, purpose: "references" }));
    expect(refImportHtml).toContain("截图识别");
    expect(refImportHtml).toMatch(/<button[^>]*disabled=""[^>]*>(?:<svg[\s\S]*?<\/svg>)?截图识别<\/button>/);
    const evidenceImportHtml = renderToStaticMarkup(createElement(DocumentImport, { onImport() {}, purpose: "evidence" }));
    expect(evidenceImportHtml).not.toContain("截图识别");
  });
});
