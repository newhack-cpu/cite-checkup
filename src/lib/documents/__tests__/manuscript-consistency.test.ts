import { describe, expect, it } from "vitest";
import { SAMPLE_MANUSCRIPT } from "../../samples";
import { parseReferenceList } from "../../verify/extract";
import type { ParsedRef } from "../../verify/types";
import { extractInTextCitations } from "../in-text";
import { auditManuscriptConsistency } from "../manuscript-consistency";

describe("auditManuscriptConsistency", () => {
  it("reports zero issues on a clean sequential manuscript", () => {
    const refs = parseReferenceList([
      "[1] Smith, A. (2020). Neural methods for citation auditing in academic writing. Nature, 580, 12-18. doi:10.1000/first",
      "[2] Chen, B. (2021). Automated verification of bibliographic metadata records. Science, 371, 44-49. doi:10.1000/second",
      "[3] Wang, C. (2022). Evidence alignment for scientific claim validation. PNAS, 119, 100-108. doi:10.1000/third",
    ].join("\n"));
    const body = [
      "Early work formalized automated citation auditing for academic manuscripts [1].",
      "Subsequent metadata studies extended cross-database matching [2], building on earlier findings [1].",
      "Recent pipelines also align claims against retrieved full text [2, 3].",
    ].join("\n\n");
    const citations = extractInTextCitations(body, refs);
    const report = auditManuscriptConsistency(body, citations, refs);

    expect(report.consistent).toBe(true);
    expect(report.totalIssues).toBe(0);
    expect(report.hasNumericStyle).toBe(true);
    expect(report.orphanInText).toEqual([]);
    expect(report.uncitedBibliography).toEqual([]);
    expect(report.outOfOrder).toEqual([]);
    expect(report.duplicateRefs).toEqual([]);
  });

  it("detects orphan in-text citations across single markers, lists, ranges, and sparse original numbering", () => {
    const refs = parseReferenceList([
      "[1] Smith, A. (2020). First study on academic verification. Nature, 10, 1-5.",
      "[2] Jones, B. (2021). Second study on bibliographic checking. Science, 11, 2-6.",
      "[4] Lee, C. (2022). Fourth study on claim grounding. Cell, 12, 3-7.",
    ].join("\n"));
    const body = [
      "Baseline methods were summarized in prior surveys [1-4] and extended in [14].",
      "Another section revisits [1, 9] and mentions [14] again, while scores lie in [0, 1] and [0-1].",
    ].join("\n\n");
    const citations = extractInTextCitations(body, refs);
    const report = auditManuscriptConsistency(body, citations, refs);

    expect(report.orphanInText.map((item) => [item.citedNumber, item.occurrences])).toEqual([
      [3, 1],
      [14, 2],
      [9, 1],
    ]);
    expect(report.orphanInText[0].marker).toBe("[1-4]");
    expect(report.orphanInText[1].marker).toBe("[14]");
    // Math intervals containing 0 must not be flagged as orphan citations
    expect(report.orphanInText.some((item) => item.citedNumber === 0)).toBe(false);
    // All 3 bibliography items [1], [2], [4] were cited cleanly
    expect(report.uncitedBibliography).toEqual([]);
  });

  it("honors sparse original reference numbers (printedNumber) and index fallback", () => {
    const sparse = parseReferenceList([
      "[10] Alpha, A. (2020). Tenth original reference in sparse excerpt. Nature, 1, 1-4.",
      "[12] Beta, B. (2021). Twelfth original reference in sparse excerpt. Science, 2, 5-8.",
    ].join("\n"));
    const body = "Prior protocols used method A [10], method B [11], and method C [12].";
    const citations = extractInTextCitations(body, sparse);
    const report = auditManuscriptConsistency(body, citations, sparse);

    expect(report.orphanInText.map((item) => item.citedNumber)).toEqual([11]);
    expect(report.uncitedBibliography).toEqual([]);
    expect(report.outOfOrder).toEqual([]);

    // Fallback to ParsedRef.index when refs carry no printedNumber in a numeric manuscript
    const unnumbered: ParsedRef[] = [
      { index: 1, raw: "Alpha (2020). Unnumbered first reference.", titleGuess: "Unnumbered first reference", year: 2020, kind: "journal", lang: "en" },
      { index: 2, raw: "Beta (2021). Unnumbered second reference.", titleGuess: "Unnumbered second reference", year: 2021, kind: "journal", lang: "en" },
    ];
    const fallbackReport = auditManuscriptConsistency("See [1] and missing [5].", [], unnumbered);
    expect(fallbackReport.orphanInText.map((item) => item.citedNumber)).toEqual([5]);
    // Body contains recognized numeric citations ([1], [5]) so unreferenced [2] is accurately flagged
    expect(fallbackReport.uncitedBibliography.map((item) => item.refIndex)).toEqual([2]);
    // Body with no recognized citations (only math interval [0, 1]) suppresses uncited warnings
    expect(auditManuscriptConsistency("Values lie in [0, 1] without any citations.", [], unnumbered).uncitedBibliography).toEqual([]);
  });

  it("detects uncited bibliography items only when citations.length > 0 and preserves long-thesis numeric coverage", () => {
    const refs = parseReferenceList([
      "[1] Smith, A. (2020). First cited study in literature review. Nature, 10, 1-5.",
      "[2] Jones, B. (2021). Second uncited study left in bibliography. Science, 11, 2-6.",
      "[3] Wang, C. (2022). Third uncited study left in bibliography. Cell, 12, 3-7.",
    ].join("\n"));

    // Empty citations -> uncited check stays silent
    expect(auditManuscriptConsistency("", [], refs).uncitedBibliography).toEqual([]);

    // Body cites only [1] -> [2] and [3] flagged
    const body = "Only the first benchmark study is discussed in the main text [1].";
    const citations = extractInTextCitations(body, refs);
    const report = auditManuscriptConsistency(body, citations, refs);
    expect(report.uncitedBibliography.map((item) => item.refIndex)).toEqual([2, 3]);
    expect(report.uncitedBibliography.map((item) => item.label)).toEqual(["[2]", "[3]"]);

    // Body with >60 citation sentences where [2] appears on sentence 65 must still count as cited
    const manySentences = Array.from({ length: 64 }, (_, i) => `Sentence number ${i + 1} reports a distinct finding [1].`);
    manySentences.push("The sixty-fifth sentence finally cites the second study [2].");
    const longBody = manySentences.join(" ");
    const cappedCitations = extractInTextCitations(longBody, refs);
    expect(cappedCitations.length).toBe(60);
    const longReport = auditManuscriptConsistency(longBody, cappedCitations, refs);
    expect(longReport.uncitedBibliography.map((item) => item.refIndex)).toEqual([3]);
  });

  it("detects out-of-order first appearance without false positives on re-citations or orphan numbers", () => {
    const refs = parseReferenceList([
      "[1] A. Author. First paper on neural architecture. 2020.",
      "[2] B. Author. Second paper on training schedules. 2020.",
      "[3] C. Author. Third paper on evaluation metrics. 2021.",
      "[4] D. Author. Fourth paper on dataset bias. 2021.",
      "[5] E. Author. Fifth paper on prompt robustness. 2022.",
    ].join("\n"));
    const body = [
      "Introduction cites [1], followed by an orphan typo [99], then [2] and [5].",
      "Later we revisit [1] and introduce [4] and [3] for the first time.",
    ].join("\n\n");
    const citations = extractInTextCitations(body, refs);
    const report = auditManuscriptConsistency(body, citations, refs);

    expect(report.orphanInText.map((item) => item.citedNumber)).toEqual([99]);
    // [2] after orphan [99] is NOT out of order; [4] and [3] first appearing after [5] ARE out of order; re-citing [1] is NOT out of order
    expect(report.outOfOrder.map((item) => [item.citedNumber, item.precededByNumber])).toEqual([
      [4, 5],
      [3, 5],
    ]);
    expect(report.outOfOrder[0].refIndex).toBe(4);
    expect(report.outOfOrder[0].precededByRefIndex).toBe(5);
  });

  it("exempts pure author-year manuscripts from numeric orphan and sequential-order checks while still auditing uncited and duplicates", () => {
    const refs = parseReferenceList([
      "Smith, J. (2020). Empirical evaluation of large language models in peer review. Nature, 580, 10-20. doi:10.1000/smith2020",
      "Jones, K. (2021). Uncited author-year study on citation standards. Science, 371, 30-40. doi:10.1000/jones2021",
      "Brown, L. (2022). Duplicate DOI entry for the first paper. Cell, 185, 50-60. doi:10.1000/smith2020",
    ].join("\n"));
    const body = "Prior empirical audits measured hallucination rates on a Likert scale [1, 5] (Smith, 2020) and later verified robustness (Brown, 2022).";
    const citations = extractInTextCitations(body, refs);
    const report = auditManuscriptConsistency(body, citations, refs);

    expect(report.hasNumericStyle).toBe(false);
    expect(report.orphanInText).toEqual([]);
    expect(report.outOfOrder).toEqual([]);
    expect(report.uncitedBibliography.map((item) => item.refIndex)).toEqual([2]);
    expect(report.duplicateRefs).toHaveLength(1);
    expect(report.duplicateRefs[0]).toMatchObject({
      firstRefIndex: 1,
      secondRefIndex: 3,
      reason: "same_doi",
      doi: "10.1000/smith2020",
    });
  });

  it("covers full-body author-year citations past 60 sentences and same-author-same-year / 2020a-2020b buckets", () => {
    const refs = parseReferenceList([
      "Adams, K. (2019). Baseline citation survey in academic publishing. Nature, 570, 1-5.",
      "Smith, J. (2020a). First disambiguated paper on hallucination detection. Nature, 580, 10-15.",
      "Smith, J. (2020b). Second disambiguated paper on retrieval grounding. Nature, 580, 16-22.",
      "Chen, R. (2021). First same-author same-year study on citation style. Science, 371, 30-35.",
      "Chen, L. (2021). Second same-author same-year study on review latency. Science, 371, 36-41.",
      "周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.",
      "Taylor, M. (2023). Truly uncited author-year bibliography entry. Cell, 186, 50-55.",
    ].join("\n"));

    // 1. Over 60 citing sentences: Adams (2019) + Smith (2020a) early; Chen (2021) bucket and 周志华（2016） past sentence 60
    const sentences = Array.from(
      { length: 63 },
      (_, i) => `Paragraph ${i + 1} discusses earlier evidence (Adams, 2019; Smith, 2020a).`,
    );
    sentences.push("Later discussion also compares Chen (2021) and 国内经典教材（周志华，2016）.");
    const longBody = sentences.join(" ");
    const capped = extractInTextCitations(longBody, refs);
    expect(capped.length).toBe(60);

    const partialReport = auditManuscriptConsistency(longBody, capped, refs);
    expect(partialReport.hasNumericStyle).toBe(false);
    // Smith 2020b (index 3) and Taylor 2023 (index 7) remain uncited; Chen 2021 bucket (4, 5) & 周志华 2016 (6) are covered
    expect(partialReport.uncitedBibliography.map((item) => item.refIndex)).toEqual([3, 7]);

    // 2. Compact suffix list "(Smith, 2020a, b)" covers both 2020a and 2020b
    const bothBody = "Combined evidence builds on Adams (2019), supports both hypotheses (Smith, 2020a, b; Chen, 2021), and cites 周志华（2016）.";
    const bothCites = extractInTextCitations(bothBody, refs);
    expect(bothCites.length).toBe(1);
    const bothReport = auditManuscriptConsistency(bothBody, bothCites, refs);
    expect(bothReport.uncitedBibliography.map((item) => item.refIndex)).toEqual([7]);
  });

  it("covers late author-year citations past 60 sentences in mixed numeric + author-year manuscripts", () => {
    const refs = parseReferenceList([
      "[1] Walters, W. H. (2023). Fabrication in ChatGPT citations. Scientific Reports, 13, 14045.",
      "[2] 周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.",
      "[3] Uncited, U. (2022). Never referenced anywhere in the manuscript. Nature, 600, 1-4.",
    ].join("\n"));
    const sentences = Array.from({ length: 63 }, (_, i) => `Sentence ${i + 1} builds on benchmark findings [1].`);
    sentences.push("Final section summarizes textbook theory（周志华，2016）。");
    const body = sentences.join(" ");
    const capped = extractInTextCitations(body, refs);
    expect(capped.length).toBe(60);

    const report = auditManuscriptConsistency(body, capped, refs);
    expect(report.hasNumericStyle).toBe(true);
    expect(report.uncitedBibliography.map((item) => item.refIndex)).toEqual([3]);
  });

  it("detects duplicate references by normalized DOI, exact title, and >=0.90 Jaccard title while respecting year and short-title guards", () => {
    const refs = parseReferenceList([
      "[1] Alpha, A. (2023). Fabrication and errors in the bibliographic citations generated by ChatGPT. Scientific Reports, 13, 14045. https://doi.org/10.1038/S41598-023-41032-5",
      "[2] Beta, B. (2023). Different wording completely. Nature, 600, 1-2. DOI: 10.1038/s41598-023-41032-5.",
      "[3] Gamma, C. (2023). Fabrication and errors in bibliographic citations generated by ChatGPT. Scientific Reports, 13, 14045.",
      "[4] Delta, D. (2020). Fabrication and errors in the bibliographic citations generated by ChatGPT. Preprint, 1, 1-9.",
      "[5] 周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.",
      "[6] 李航. 机器学习[M]. 北京: 清华大学出版社, 2016.",
      "[7] Epsilon, E. (2022). Part 1: Deep learning methods for medical image segmentation. IEEE TMI, 41, 10-20.",
      "[8] Zeta, Z. (2022). Part 2: Deep learning methods for medical image segmentation. IEEE TMI, 41, 21-30.",
    ].join("\n"));

    const report = auditManuscriptConsistency("", [], refs);

    // [1] & [2]: same normalized DOI (case & prefix normalized)
    expect(report.duplicateRefs).toContainEqual(expect.objectContaining({
      firstRefIndex: 1,
      secondRefIndex: 2,
      reason: "same_doi",
      doi: "10.1038/s41598-023-41032-5",
    }));
    // [1] & [3]: near-identical title (9/10 tokens -> Jaccard 0.90) + same year 2023
    expect(report.duplicateRefs).toContainEqual(expect.objectContaining({
      firstRefIndex: 1,
      secondRefIndex: 3,
      reason: "similar_title",
      similarity: 0.9,
    }));
    // [1] & [4] or [3] & [4]: different year (2023 vs 2020) -> NOT flagged
    expect(report.duplicateRefs.some((d) => d.secondRefIndex === 4)).toBe(false);
    // [5] & [6]: short title "机器学习" (len 4 < 12) -> NOT flagged
    expect(report.duplicateRefs.some((d) => d.firstRefIndex === 5 && d.secondRefIndex === 6)).toBe(false);
    // [7] & [8]: Part 1 vs Part 2 -> Jaccard < 0.90 -> NOT flagged
    expect(report.duplicateRefs.some((d) => d.firstRefIndex === 7 && d.secondRefIndex === 8)).toBe(false);
  });

  it("detects missing-year and Chinese duplicate titles as well as bracket-to-bracket ranges", () => {
    const refs = parseReferenceList([
      "[1] 金旭杨. 基于深度学习的工程图像识别与分类研究[J]. 工程学研究与实用, 2025.",
      "[2] 金旭杨. 基于深度学习的工程图像识别与分类研究[J]. 工程学研究与实用.",
      "[4] 王明. 学术论文引用核查系统设计与实现[J]. 软件学报, 2024.",
    ].join("\n"));
    const body = "已有研究对图像识别与引用核查进行了探索［１］–［４］。";
    const citations = extractInTextCitations(body, refs);
    const report = auditManuscriptConsistency(body, citations, refs);

    expect(report.orphanInText.map((item) => item.citedNumber)).toEqual([3]);
    expect(report.duplicateRefs).toHaveLength(1);
    expect(report.duplicateRefs[0]).toMatchObject({
      firstRefIndex: 1,
      secondRefIndex: 2,
      reason: "similar_title",
      similarity: 1,
    });
  });

  it("naturally flags uncited entries and the [1]/[8] duplicate title on SAMPLE_MANUSCRIPT with zero false order/orphan errors", () => {
    const refs = parseReferenceList(SAMPLE_MANUSCRIPT.references);
    const citations = extractInTextCitations(SAMPLE_MANUSCRIPT.body, refs);
    const report = auditManuscriptConsistency(SAMPLE_MANUSCRIPT.body, citations, refs);

    expect(report.hasNumericStyle).toBe(true);
    expect(report.orphanInText).toEqual([]);
    expect(report.outOfOrder).toEqual([]);
    expect(report.uncitedBibliography.map((item) => item.refIndex)).toEqual([2, 3, 7, 8, 10]);
    expect(report.duplicateRefs).toHaveLength(1);
    expect(report.duplicateRefs[0]).toMatchObject({
      firstRefIndex: 1,
      secondRefIndex: 8,
      firstLabel: "[1]",
      secondLabel: "[8]",
      reason: "similar_title",
      similarity: 1,
    });
    expect(report.totalIssues).toBe(6);
    expect(report.consistent).toBe(false);
  });

  it("does not allow math interval [0, 1] to mask an uncited [1] and supports Unicode hyphens in numeric ranges", () => {
    const refs = parseReferenceList([
      "[1] Smith, A. (2020). First truly uncited study. Nature, 10, 1-5.",
      "[2] Jones, B. (2021). Second cited study. Science, 11, 2-6.",
      "[3] Wang, C. (2022). Third cited study. Cell, 12, 3-7.",
      "[4] Chen, D. (2023). Fourth cited study. PNAS, 13, 4-8.",
    ].join("\n"));

    const intervalBody = "我们将特征值归一化到 [0, 1] 区间以加速模型收敛。实验设置参考已有研究[2]。";
    const intervalCites = extractInTextCitations(intervalBody, refs);
    expect(intervalCites).toHaveLength(1);
    const intervalReport = auditManuscriptConsistency(intervalBody, intervalCites, refs);
    expect(intervalReport.uncitedBibliography.map((item) => item.refIndex)).toEqual([1, 3, 4]);
    expect(intervalReport.orphanInText).toEqual([]);

    const unicodeBody = "综述系统比较了多项基线研究[2\u22124]，并延伸至缺失条目[2\u20105]。";
    const unicodeCites = extractInTextCitations(unicodeBody, refs);
    const unicodeReport = auditManuscriptConsistency(unicodeBody, unicodeCites, refs);
    expect(unicodeReport.uncitedBibliography.map((item) => item.refIndex)).toEqual([1]);
    expect(unicodeReport.orphanInText.map((item) => item.citedNumber)).toEqual([5]);
  });

  it("accurately audits Chinese author-year citations past 60 sentences (张三和李四, 2023年, 王 伟, 顿号)", () => {
    const refs = parseReferenceList([
      "张三, 李四. 基于图神经网络的推荐方法[J]. 计算机学报, 2022.",
      "李四. 从未被正文引用的独立论文[J]. 软件学报, 2022.",
      "王 伟, 赵敏. 引用核查系统研究[J]. 情报学报, 2023.",
      "周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.",
    ].join("\n"));
    const sentences = Array.from({ length: 62 }, (_, i) => `第 ${i + 1} 句延续了张三和李四(2022)的分析框架。`);
    sentences.push("结论部分综合了经典教材与最新框架（周志华，2016、王伟等，2023年）。");
    const body = sentences.join(" ");
    const citations = extractInTextCitations(body, refs);
    expect(citations).toHaveLength(60);

    const report = auditManuscriptConsistency(body, citations, refs);
    expect(report.hasNumericStyle).toBe(false);
    // [1] 张三和李四, [3] 王 伟, [4] 周志华 all cited; [2] 李四 remains truly uncited
    expect(report.uncitedBibliography.map((item) => item.refIndex)).toEqual([2]);
  });

  it("never flags distinct DOIs, series/part pairs, or distinct-author generic theses as duplicates", () => {
    const refs = parseReferenceList([
      "[1] Alpha, A. (2023). Identical title with distinct DOI records in study. Nature, 610, 10-20. doi:10.1000/paper-a",
      "[2] Alpha, A. (2023). Identical title with distinct DOI records in study. Nature, 610, 10-20. doi:10.1000/paper-b",
      "[3] 张三. 中国宏观经济结构转型的长期演变研究(一)[J]. 经济研究, 2022, 57(1): 10-20.",
      "[4] 张三. 中国宏观经济结构转型的长期演变研究(二)[J]. 经济研究, 2022, 57(2): 21-35.",
      "[5] 李四. 人工智能治理体系与政策评估研究（上）[J]. 管理世界, 2023, 39(3): 1-15.",
      "[6] 李四. 人工智能治理体系与政策评估研究（下）[J]. 管理世界, 2023, 39(4): 16-30.",
      "[7] Smith, J. (2022). Deep learning architectures for medical image segmentation: Part I. IEEE TMI, 41(1), 1-10.",
      "[8] Smith, J. (2022). Deep learning architectures for medical image segmentation: Part II. IEEE TMI, 41(2), 11-20.",
      "[9] Chen, K. (2022). Foundations of statistical learning theory I. JMLR, 23, 1-30.",
      "[10] Chen, K. (2022). Foundations of statistical learning theory II. JMLR, 23, 31-60.",
      "[11] 王明. 基于深度学习的遥感图像语义分割方法研究[D]. 北京: 清华大学, 2022.",
      "[12] 赵雷. 基于深度学习的遥感图像语义分割方法研究[D]. 上海: 复旦大学, 2022.",
      "[13] 周涛. 人工智能在高等教育中的应用现状与趋势分析[J]. 中国高教研究, 2023.",
      "[14] 吴敏. 人工智能在高等教育中的应用现状与趋势分析[J]. 高等教育研究, 2023.",
    ].join("\n"));

    const report = auditManuscriptConsistency("", [], refs);
    expect(report.duplicateRefs).toEqual([]);
  });

  it("suppresses false orphan citations for other batches when totalImportedRefs exceeds current batch refs.length", () => {
    const batch1 = parseReferenceList(
      Array.from({ length: 80 }, (_, i) => `[${i + 1}] Author${i + 1}, A. (2023). Study number ${i + 1} on citation checking. Journal, 1, 1-5.`).join("\n"),
    );
    const batch2 = parseReferenceList(
      Array.from({ length: 15 }, (_, i) => `[${i + 81}] Author${i + 81}, B. (2023). Study number ${i + 81} on citation checking. Journal, 2, 1-5.`).join("\n"),
    );
    const body = "正文依次引用了第一批文献[1-3]、第二批文献[81, 85, 95]，以及确实漏列的编号[99]。";

    const cites1 = extractInTextCitations(body, batch1);
    const report1 = auditManuscriptConsistency(body, cites1, batch1, { totalImportedRefs: 95 });
    expect(report1.partialBatch).toBe(true);
    expect(report1.orphanInText.map((item) => item.citedNumber)).toEqual([99]);

    const cites2 = extractInTextCitations(body, batch2);
    const report2 = auditManuscriptConsistency(body, cites2, batch2, { totalImportedRefs: 95 });
    expect(report2.partialBatch).toBe(true);
    expect(report2.orphanInText.map((item) => item.citedNumber)).toEqual([99]);
    // Within batch 2, [81], [85], [95] were cited; the remaining 12 entries are uncited
    expect(report2.uncitedBibliography).toHaveLength(12);

    // Without partialBatch (totalImportedRefs omitted), [81], [85], [95], [99] are all flagged
    const fullReport = auditManuscriptConsistency(body, cites1, batch1);
    expect(fullReport.partialBatch).toBeUndefined();
    expect(fullReport.orphanInText.map((item) => item.citedNumber)).toEqual([81, 85, 95, 99]);
  });

  it("P1 #5: reports all 15 uncited refs in Batch 2 [81]..[95] when body only cites Batch 1 [1]..[80]", () => {
    const batch2 = parseReferenceList(
      Array.from({ length: 15 }, (_, i) => `[${i + 81}] Author${i + 81}, B. (2023). Uncited batch two study ${i + 81}. Journal, 2, 1-5.`).join("\n"),
    );
    const body = "本文正文只引用了第一批参考文献[1-10]、[11-20]与[75-80]，从未提及后续编号。";
    const cites2 = extractInTextCitations(body, batch2);
    expect(cites2).toEqual([]);

    const report2 = auditManuscriptConsistency(body, cites2, batch2, { totalImportedRefs: 95 });
    expect(report2.partialBatch).toBe(true);
    expect(report2.hasNumericStyle).toBe(true);
    expect(report2.orphanInText).toEqual([]);
    expect(report2.uncitedBibliography).toHaveLength(15);
    expect(report2.uncitedBibliography.map((item) => item.printedNumber)).toEqual(
      Array.from({ length: 15 }, (_, i) => i + 81),
    );
    expect(report2.consistent).toBe(false);

    // Author-year Batch 2: body cites Batch 1 "(Smith, 2020)" while Batch 2 has 0 cited refs
    const ayBatch2 = parseReferenceList([
      "Zulu, Z. (2023). Uncited author-year reference one. Nature, 1, 1-5.",
      "Yankee, Y. (2023). Uncited author-year reference two. Science, 2, 6-10.",
    ].join("\n"));
    const ayBody = "Prior work established the baseline model (Smith, 2020) and confirmed generalization（张三，2022）。";
    const ayCites2 = extractInTextCitations(ayBody, ayBatch2);
    expect(ayCites2).toEqual([]);
    const ayReport2 = auditManuscriptConsistency(ayBody, ayCites2, ayBatch2, { totalImportedRefs: 82 });
    expect(ayReport2.hasNumericStyle).toBe(false);
    expect(ayReport2.uncitedBibliography.map((item) => item.refIndex)).toEqual([1, 2]);
  });

  it("P2 #2: handles particle surnames without false uncited warnings and recognizes Chinese 顿号 coauthors in Batch-2 author-year mode", () => {
    // 1. Particle surnames cited narratively and parenthetically must NOT be flagged uncited
    const particleRefs = parseReferenceList([
      "van der Waals, J. D. (1873). Over de continuiteit van den gas- en vloeistoftoestand. Leiden.",
      "De La Cruz, M. (2021). Coastal ecosystem resilience under warming. Nature Ecology, 5, 10-20.",
      "Uncited, U. (2022). Never mentioned in body text. Journal, 1, 1-5.",
    ].join("\n"));
    const particleBody = "Classic thermodynamics builds on van der Waals (1873), while coastal studies follow recent surveys (De La Cruz, 2021).";
    const particleCites = extractInTextCitations(particleBody, particleRefs);
    const particleReport = auditManuscriptConsistency(particleBody, particleCites, particleRefs);
    expect(particleReport.hasNumericStyle).toBe(false);
    expect(particleReport.uncitedBibliography.map((item) => item.refIndex)).toEqual([3]);

    // 2. Batch-2 author-year where body ONLY cites Chinese 顿号 coauthors （张三、李四，2022）
    const zhBatch2 = parseReferenceList([
      "王五. 从未被正文引用的第二批中文论文[J]. 情报学报, 2023.",
      "赵六. 另一篇未引用的第二批中文论文[J]. 软件学报, 2023.",
    ].join("\n"));
    const zhDunhaoBody = "前期工作提出了一种高效图注意力模型（张三、李四，2022），并验证了其收敛性。";
    const zhCites2 = extractInTextCitations(zhDunhaoBody, zhBatch2);
    expect(zhCites2).toEqual([]);
    const zhReport2 = auditManuscriptConsistency(zhDunhaoBody, zhCites2, zhBatch2, { totalImportedRefs: 82 });
    expect(zhReport2.hasNumericStyle).toBe(false);
    expect(zhReport2.uncitedBibliography.map((item) => item.refIndex)).toEqual([1, 2]);

    // 3. Batch-2 author-year where body ONLY cites particle surname (De La Cruz, 2021) or van der Waals (1873)
    const particleBatch2 = parseReferenceList([
      "Zulu, Z. (2023). Uncited batch two entry. Nature, 1, 1-5.",
    ].join("\n"));
    const batch2Report = auditManuscriptConsistency(
      "Prior work derived the state equation in van der Waals (1873).",
      [],
      particleBatch2,
      { totalImportedRefs: 81 },
    );
    expect(batch2Report.hasNumericStyle).toBe(false);
    expect(batch2Report.uncitedBibliography.map((item) => item.refIndex)).toEqual([1]);
  });
});
