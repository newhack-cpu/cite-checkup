import { describe, expect, it } from "vitest";
import { reflowPdfReferences, type PdfTextPage } from "../pdf-reference-layout";
import { extractReferenceSection } from "../references";

type Item = [x: number, y: number, text: string, width?: number, height?: number];

function page(number: number, items: Item[]): PdfTextPage {
  let raw = "";
  const fragments = items.map(([x, y, str, w = 200, h = 10]) => {
    const from = raw.length;
    raw += str + "\n";
    return { x, y, from, to: from + str.length, w, h };
  });
  return { number, text: raw.trimEnd(), layout: { view: [0, 0, 600, 800], raw, fragments } };
}

describe("PDF bibliography geometry", () => {
  it("keeps both body columns above a bibliography which begins across the page", () => {
    const result = reflowPdfReferences([page(1, [
      [45, 710, "Body in the left column.", 210], [320, 710, "Body in the right column.", 210],
      [45, 680, "Methods and discussion.", 210], [320, 680, "Acknowledgments", 150, 12],
      [45, 650, "Last left-column discussion.", 210], [320, 650, "Thanks for contributing.", 200],
      [45, 600, "References", 60, 12],
      [45, 580, "1. First work.", 170, 8], [320, 580, "3. Third work.", 170, 8],
      [45, 560, "2. Second work.", 170, 8], [320, 560, "4. Final work.", 170, 8],
      [35, 30, "Journal of Example", 95, 8], [297, 30, "1", 5, 8], [387, 30, "Volume 12", 104, 8],
    ])]);
    expect(result.referenceText?.split("\n")).toEqual(["1. First work.", "2. Second work.", "3. Third work.", "4. Final work."]);
    expect(result.text.indexOf("Thanks for contributing.")).toBeLessThan(result.text.indexOf("References"));
  });

  it("splits an inset numbered bibliography with a mixed footer and rejoins broken DOIs", () => {
    const result = reflowPdfReferences([page(9, [
      [198, 740, "References", 90, 12],
      [202, 705, "8.", 8, 8], [220, 705, "First work. doi: 10.", 150, 8], [220, 695, "1234/first.", 110, 8],
      [202, 675, "9. Second work. https://doi.org/10.1234/j.", 230, 8], [220, 665, "example.1234", 120, 8],
      [198, 640, "10. Third work. https://doi.", 210, 8], [220, 630, "org/10.1234/ref.123", 140, 8],
      [220, 620, "456 PMID: 123", 100, 8],
      [35, 35, "Review Quarterly, May 2020", 145, 8], [545, 35, "9 / 9", 30, 8],
    ])]);
    expect(result.referenceText?.split("\n")).toEqual([
      "8. First work. doi: 10.1234/first.", "9. Second work. https://doi.org/10.1234/j.example.1234",
      "10. Third work. https://doi.org/10.1234/ref.123456 PMID: 123",
    ]);
  });

  it("reads down each column when the PDF interleaves left-column prose with right-column entries", () => {
    const result = reflowPdfReferences([page(1, [
      [40, 730, "Conclusion"], [320, 730, "References", 80, 13],
      [40, 715, "First body sentence."], [320, 715, "Adams and Beck. First title,"],
      [40, 703, "Body discussion continues."], [332, 703, "2013. Example Journal."],
      [40, 685, "Last body sentence."], [320, 685, "Cruz and Doe. Next title,"],
      [332, 673, "2021. Example Review."], [295, 34, "19", 10],
    ])]);
    const section = extractReferenceSection(result.text)!;
    expect(result.text.slice(0, section.start)).toContain("Last body sentence.");
    expect(result.referenceText?.split("\n")).toEqual([
      "Adams and Beck. First title, 2013. Example Journal.",
      "Cruz and Doe. Next title, 2021. Example Review.",
    ]);
  });

  it("joins dates across physical lines and pages and excludes running matter and the appendix", () => {
    const result = reflowPdfReferences([
      page(1, [[40, 766, "Journal header"], [40, 720, "References"], [40, 680, "[4] First entry."],
        [40, 650, "[8] Agency. Policy (2024-09-"], [60, 637, "26)[2026-12-03]. https:"], [290, 26, "1", 8]]),
      page(2, [[40, 766, "Journal header"], [60, 720, "//example.org/policy."], [40, 700, "[11] A further entry."],
        [40, 660, "Appendix A: Methods"], [40, 645, "Details of the analysis."], [290, 26, "2", 8]]),
    ]);
    expect(result.referenceText?.split("\n")).toEqual([
      "[4] First entry.", "[8] Agency. Policy (2024-09-26)[2026-12-03]. https://example.org/policy.", "[11] A further entry.",
    ]);
    expect(result.text).toContain("[第 2 页]");
    expect(result.text).toContain("Journal header");
    expect(result.text).toContain("Details of the analysis.");
  });

  it("stops at a separately typeset section after a complete numbered list and keeps its figures in the manuscript", () => {
    const result = reflowPdfReferences([
      page(1, [[40, 760, "References", 65, 12], [40, 730, "[1] First citation."], [40, 700, "[2] Second citation."]]),
      page(2, [[40, 750, "Experimental Materials", 120, 12], [70, 680, "Figure A shows a plot."], [70, 665, "Other notes."]]),
    ]);
    expect(result.referenceText).toBe("[1] First citation.\n[2] Second citation.");
    expect(result.referenceEnd).toEqual({ page: 2, firstFollowingLine: "Experimental Materials" });
    expect(result.text).toContain("Experimental Materials\nFigure A shows a plot.");
  });

  it("keeps a final unnumbered reference whose indented continuation occupies the next page", () => {
    const result = reflowPdfReferences([
      page(1, [[40, 710, "References"], [40, 680, "Adams. First work."], [52, 668, "Example Journal."],
        [40, 645, "Li. Another long work"], [52, 633, "on paper records,"]]),
      page(2, [[52, 715, "Example Review 12,"], [52, 703, "2020, pp. 22–30."]]),
    ]);
    expect(result.referenceText?.split("\n")).toEqual([
      "Adams. First work. Example Journal.", "Li. Another long work on paper records, Example Review 12, 2020, pp. 22–30.",
    ]);
  });

  it("handles graphic labels drawn above an unnumbered supplement title on a new page", () => {
    const result = reflowPdfReferences([
      page(1, [[40, 740, "References", 65, 12], [40, 710, "[1] First citation."], [40, 680, "[2] Last citation."]]),
      page(2, [[40, 710, "Additional Results", 120, 12], [40, 715, "Panel Group", 125, 16],
        [60, 650, "First figure labels."], [40, 400, "Figure 1: Summary of outcomes."]]),
    ]);
    expect(result.referenceText).toBe("[1] First citation.\n[2] Last citation.");
    expect(result.text).toContain("Figure 1: Summary of outcomes.");
  });

  it("retains a bottom footnote outside the entries when references continue on the next page", () => {
    const result = reflowPdfReferences([
      page(1, [[40, 730, "References"], [40, 125, "[16] Smith. A study."], [40, 100, "[17] Chen. Another work."],
        [51, 80, "5", 3, 6], [55, 76, "Additional data are online.", 175, 9], [55, 65, "Second line of the note.", 130, 9],
        [294, 32, "11", 10]]),
      page(2, [[40, 725, "[18] Xu. A new publication."], [40, 700, "[19] Li. The final paper."]]),
    ]);
    expect(result.referenceText?.split("\n")).toEqual([
      "[16] Smith. A study.", "[17] Chen. Another work.", "[18] Xu. A new publication.", "[19] Li. The final paper.",
    ]);
    expect(result.text).toContain("Additional data are online.\nSecond line of the note.");
  });

  it("keeps the original marked stream when bibliography geometry is unavailable on a continuation page", () => {
    const second = "[2] preserved marked text.";
    const result = reflowPdfReferences([page(1, [[40, 760, "References"], [40, 735, "[1] Original."]]), { number: 2, text: second }]);
    expect(result.referenceText).toBeUndefined();
    expect(result.text).toBe("[第 1 页]\nReferences\n[1] Original.\n\n[第 2 页]\n" + second);
  });

  it("keeps ordinary works containing a boundary word and cuts an actual notes heading", () => {
    const result = extractReferenceSection("正文\n参考文献：\n[3] Wang. Notes on publication. 2024.\nFootnotes\n1. Comment.");
    expect(result?.text).toBe("[3] Wang. Notes on publication. 2024.");
    expect("正文\n参考文献：\n[3] Wang. Notes on publication. 2024.\nFootnotes\n1. Comment.".slice(0, result!.start).trim()).toBe("正文");
  });

  it("keeps upper-right Chinese prose (20-26 chars/line) out of two-column CNKI references and handles spaced Chinese headings", () => {
    const result = reflowPdfReferences([page(1, [
      [45, 730, "左栏正文第一行实验结果与对比分析内容如下。", 210, 10],
      [320, 730, "右栏正文第一行实验表明所提方法显著提升精度。", 210, 10],
      [45, 705, "左栏正文第二行进一步验证了模型的鲁棒性。", 210, 10],
      [320, 705, "右栏正文第二行在多个公开数据集上取得最优效果。", 210, 10],
      [45, 680, "左栏正文第三行总结了本文的主要贡献与局限。", 210, 10],
      [320, 680, "右栏正文第三行最后讨论了未来可拓展的研究方向。", 210, 10],
      [45, 640, "参\u3000考\u3000文\u3000献", 90, 11],
      [45, 615, "[1] 张三. 中文期刊第一条文献[J]. 计算机学报, 2022.", 210, 8],
      [320, 615, "[3] 王五. 中文期刊第三条文献[J]. 软件学报, 2023.", 210, 8],
      [45, 595, "[2] 李四. 中文期刊第二条文献[J]. 自动化学报, 2022.", 210, 8],
      [320, 595, "[4] 赵六. 中文期刊第四条文献[J]. 情报学报, 2024.", 210, 8],
      [320, 560, "致 谢", 60, 11],
      [320, 540, "感谢国家自然科学基金资助。", 180, 9],
    ])]);
    expect(result.referenceText?.split("\n")).toEqual([
      "[1] 张三. 中文期刊第一条文献[J]. 计算机学报, 2022.",
      "[2] 李四. 中文期刊第二条文献[J]. 自动化学报, 2022.",
      "[3] 王五. 中文期刊第三条文献[J]. 软件学报, 2023.",
      "[4] 赵六. 中文期刊第四条文献[J]. 情报学报, 2024.",
    ]);
    expect(result.referenceText).not.toContain("右栏正文");
    expect(result.referenceText).not.toContain("感谢国家自然科学基金");
    const section = extractReferenceSection(result.text)!;
    expect(result.text.slice(0, section.start)).toContain("右栏正文第三行");
    expect(result.text.slice(0, section.start)).not.toContain("参考文献");
  });
});
