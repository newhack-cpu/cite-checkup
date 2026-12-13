import { describe, expect, it } from "vitest";
import { buildCorrectedTextFile, buildIntegritySummary, buildRis } from "../bibliography-export";
import { parseReference } from "../verify/extract";
import type { RefResult, Verdict, WorkRecord } from "../verify/types";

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

const cvpr: WorkRecord = {
  source: "crossref",
  doi: "10.1109/CVPR.2016.90",
  title: "Deep Residual Learning for Image Recognition",
  authors: [{ family: "He", given: "Kaiming" }, { family: "Zhang", given: "Xiangyu" }],
  year: 2016,
  venue: "2016 IEEE Conference on Computer Vision and Pattern Recognition (CVPR)",
  pages: "770–778",
  type: "proceedings-article",
};

const zhWork: WorkRecord = {
  source: "web",
  site: "知网",
  title: "深度学习研究综述",
  authors: [{ family: "张", given: "三" }, { family: "中国科学院" }],
  year: 2024,
  venue: "计算机学报",
  volume: "47",
  issue: "2",
  pages: "101",
  url: "https://example.cn/zh",
  type: "journal-article",
};

function mkResult(index: number, raw: string, verdict: Verdict, match?: WorkRecord, extra: Partial<RefResult> = {}): RefResult {
  return {
    index,
    raw,
    parsed: parseReference(raw, index),
    verdict,
    confidence: match ? 0.96 : 0,
    summary: "",
    issues: [],
    notes: [],
    fields: [],
    steps: [],
    match,
    matchStatus: match ? "confirmed" : undefined,
    suggestion: match ? "formatted" : undefined,
    ...extra,
  };
}

describe("buildIntegritySummary", () => {
  const refs = [
    parseReference("[1] He K. Deep Residual Learning. CVPR, 2016.", 1),
    parseReference("[2] Hochreiter S. LSTM. Neural Networks, 1997.", 2),
    parseReference("[3] Smith J. Made up. 2021.", 3),
    parseReference("[4] Wakefield A. Lancet, 1998.", 4),
    parseReference("[5] Zhou Z. Machine Learning, 2016.", 5),
    parseReference("[6] Near candidate. 2020.", 6),
  ];

  it("computes honest health score, breakdown segments, and export stats", () => {
    const results = new Map<number, RefResult>([
      [1, mkResult(1, refs[0].raw, "verified", cvpr)],
      [2, mkResult(2, refs[1].raw, "mismatch", lstm)],
      [3, mkResult(3, refs[2].raw, "not_found")],
      [4, mkResult(4, refs[3].raw, "retracted", zhWork)],
      [5, mkResult(5, refs[4].raw, "unverifiable")],
      [6, mkResult(6, refs[5].raw, "near_match", lstm, { matchStatus: "candidate" })],
    ]);

    const summary = buildIntegritySummary(refs, results, true);
    expect(summary.total).toBe(6);
    expect(summary.done).toBe(6);
    expect(summary.finished).toBe(true);
    // (1 verified + 0.5 * 1 mismatch) / (1 + 1 + 1 not_found + 1 retracted) = 1.5 / 4 = 38%
    expect(summary.score).toBe(38);
    expect(summary.scoreTone).toBe("seal");
    expect(summary.gradeLabel).toContain("已撤稿");
    expect(summary.flagged).toBe(3); // mismatch + not_found + retracted
    expect(summary.nearMatch).toBe(1);
    expect(summary.exportBreakdown).toEqual({
      verifiedRewritable: 1,
      autoFixable: 1,
      flaggedRewritable: 1,
      manualReview: 3, // not_found + unverifiable + candidate near_match
      rewritableTotal: 3,
    });
    expect(summary.segments.reduce((s, seg) => s + seg.count, 0)).toBe(6);
  });

  it("returns jade 100% tone when all verifiable citations pass without alerts", () => {
    const subRefs = refs.slice(0, 2);
    const results = new Map<number, RefResult>([
      [1, mkResult(1, subRefs[0].raw, "verified", cvpr)],
      [2, mkResult(2, subRefs[1].raw, "unverifiable")],
    ]);
    const summary = buildIntegritySummary(subRefs, results, true);
    expect(summary.score).toBe(100);
    expect(summary.scoreTone).toBe("jade");
    expect(summary.gradeLabel).toContain("全部一致");
  });

  it("handles in-progress runs with pending count", () => {
    const results = new Map<number, RefResult>([[1, mkResult(1, refs[0].raw, "verified", cvpr)]]);
    const summary = buildIntegritySummary(refs, results, false);
    expect(summary.finished).toBe(false);
    expect(summary.pendingCount).toBe(5);
    expect(summary.gradeLabel).toBe("核查实时推进中");
  });
});

describe("buildCorrectedTextFile", () => {
  it("merges database-corrected citations and clearly marks unverified items for manual review", () => {
    const refs = [
      parseReference("[1] Hochreiter S. LSTM. Neural Networks, 1997.", 1),
      parseReference("[2] Fake J. Nonexistent paper. 2022.", 2),
    ];
    const results = new Map<number, RefResult>([
      [1, mkResult(1, refs[0].raw, "mismatch", lstm)],
      [2, mkResult(2, refs[1].raw, "not_found")],
    ]);

    const gbt = buildCorrectedTextFile(refs, results, "gbt", "2026-12-06");
    expect(gbt).toContain("GB/T 7714 · 2026-12-06");
    expect(gbt).toContain("数据库规范重写 1 条（其中自动修正误写 1 条），保留原文并标注待人工复核 1 条");
    expect(gbt).toContain("Neural Computation");
    expect(gbt).toContain("【疑似不存在，请核实或删除】");

    const apa = buildCorrectedTextFile(refs, results, "apa", "2026-12-06");
    expect(apa).toContain("APA 第 7 版 · 2026-12-06");
    expect(apa).toContain("Hochreiter, S., & Schmidhuber, J. (1997). Long Short-Term Memory.");
    expect(apa).toContain("【疑似不存在，请核实或删除】");
  });
});

describe("buildRis", () => {
  it("exports confirmed records with valid RIS tags, page ranges, CJK authors, and warning notes while skipping unconfirmed items", () => {
    const refs = [
      parseReference("[1] Hochreiter S. LSTM. Neural Networks, 1997.", 1),
      parseReference("[2] He K. Deep Residual Learning. CVPR, 2016.", 2),
      parseReference("[3] 张三. 深度学习研究综述. 2024.", 3),
      parseReference("[4] Fake paper. 2022.", 4),
      parseReference("[5] Near candidate. 2020.", 5),
    ];
    const results = new Map<number, RefResult>([
      [1, mkResult(1, refs[0].raw, "mismatch", lstm)],
      [2, mkResult(2, refs[1].raw, "verified", cvpr)],
      [3, mkResult(3, refs[2].raw, "retracted", zhWork)],
      [4, mkResult(4, refs[3].raw, "not_found")],
      [5, mkResult(5, refs[4].raw, "near_match", lstm, { matchStatus: "candidate" })],
    ]);

    const ris = buildRis(refs, results);
    expect(ris.exported).toBe(3);
    expect(ris.skipped).toEqual([4, 5]);
    expect(ris.skippedLabels).toEqual(["[4]", "[5]"]);

    // Journal article (auto-corrected mismatch)
    expect(ris.text).toContain("TY  - JOUR\r\n");
    expect(ris.text).toContain("AU  - Hochreiter, Sepp\r\nAU  - Schmidhuber, Jürgen\r\n");
    expect(ris.text).toContain("JO  - Neural Computation\r\n");
    expect(ris.text).toContain("SP  - 1735\r\nEP  - 1780\r\n");
    expect(ris.text).toContain("DO  - 10.1162/neco.1997.9.8.1735\r\n");
    expect(ris.text).toContain("N1  - 已由引用体检依据数据库核验修正\r\n");

    // Conference article
    expect(ris.text).toContain("TY  - CONF\r\n");
    expect(ris.text).toContain("T2  - 2016 IEEE Conference on Computer Vision and Pattern Recognition (CVPR)\r\n");
    expect(ris.text).toContain("SP  - 770\r\nEP  - 778\r\n");

    // CJK retracted article with single page and URL fallback
    expect(ris.text).toContain("AU  - 张三\r\nAU  - 中国科学院\r\n");
    expect(ris.text).toContain("SP  - 101\r\n");
    expect(ris.text).not.toContain("EP  - 101");
    expect(ris.text).toContain("UR  - https://example.cn/zh\r\n");
    expect(ris.text).toContain("N1  - 已撤稿 / 撤回，建议删除或替换\r\n");
    expect(ris.text.endsWith("ER  - \r\n")).toBe(true);
  });

  it("sanitizes embedded newlines so untrusted metadata cannot inject RIS tags", () => {
    const refs = [parseReference("[1] Ref", 1)];
    const dirty: WorkRecord = { ...lstm, title: "Safe Title\r\nDO  - 10.9999/injected" };
    const ris = buildRis(refs, new Map([[1, mkResult(1, refs[0].raw, "verified", dirty)]]));
    expect(ris.text).toContain("TI  - Safe Title DO - 10.9999/injected\r\n");
    expect(ris.text.match(/^DO  -/gm)).toHaveLength(1);
  });

  it("returns empty text when no confirmed records exist", () => {
    const refs = [parseReference("[8] Unverified", 1, 8)];
    const ris = buildRis(refs, new Map([[1, mkResult(1, refs[0].raw, "unverifiable")]]));
    expect(ris.exported).toBe(0);
    expect(ris.text).toBe("");
    expect(ris.skippedLabels).toEqual(["[8]"]);
  });
});
