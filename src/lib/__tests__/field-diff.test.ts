import { describe, expect, it } from "vitest";
import { diffFieldValues } from "../field-diff";

describe("diffFieldValues", () => {
  it("pinpoints the mismatched word in a journal name (Neural Networks vs Neural Computation)", () => {
    const diff = diffFieldValues("venue", "Neural Networks", "Neural Computation");
    expect(diff.granular).toBe(true);
    expect(diff.citedSpans).toEqual([
      { text: "Neural ", changed: false },
      { text: "Networks", changed: true },
    ]);
    expect(diff.actualSpans).toEqual([
      { text: "Neural ", changed: false },
      { text: "Computation", changed: true },
    ]);
  });

  it("highlights the entire value when two author lists are completely unrelated", () => {
    const diff = diffFieldValues("authors", "Smith, J., & Brown, K.", "Walters, W. H., & Wilder, E. I.");
    expect(diff.granular).toBe(false);
    expect(diff.citedSpans).toEqual([{ text: "Smith, J., & Brown, K.", changed: true }]);
    expect(diff.actualSpans).toEqual([{ text: "Walters, W. H., & Wilder, E. I.", changed: true }]);
  });

  it("always highlights year and DOI as whole units instead of splitting digits", () => {
    const yearDiff = diffFieldValues("year", "2019", "2015");
    expect(yearDiff.granular).toBe(false);
    expect(yearDiff.citedSpans).toEqual([{ text: "2019", changed: true }]);
    expect(yearDiff.actualSpans).toEqual([{ text: "2015", changed: true }]);

    const doiDiff = diffFieldValues("doi", "10.1038/s41558-021-01234-5", "10.1038/nature14539");
    expect(doiDiff.granular).toBe(false);
    expect(doiDiff.citedSpans).toEqual([{ text: "10.1038/s41558-021-01234-5", changed: true }]);
    expect(doiDiff.actualSpans).toEqual([{ text: "10.1038/nature14539", changed: true }]);
  });

  it("pinpoints Chinese character edits in CJK titles cleanly", () => {
    const diff = diffFieldValues("title", "基于深度学习的图像分类研究", "基于深度学习的医学图像分割研究");
    expect(diff.granular).toBe(true);
    expect(diff.citedSpans).toEqual([
      { text: "基于深度学习的图像分", changed: false },
      { text: "类", changed: true },
      { text: "研究", changed: false },
    ]);
    expect(diff.actualSpans).toEqual([
      { text: "基于深度学习的", changed: false },
      { text: "医学", changed: true },
      { text: "图像分", changed: false },
      { text: "割", changed: true },
      { text: "研究", changed: false },
    ]);
  });

  it("handles missing cited or actual values gracefully", () => {
    const onlyCited = diffFieldValues("doi", "10.9999/fake", undefined);
    expect(onlyCited.granular).toBe(false);
    expect(onlyCited.citedSpans).toEqual([{ text: "10.9999/fake", changed: true }]);
    expect(onlyCited.actualSpans).toEqual([]);
  });

  it("falls back to whole highlight when strings only differ in casing on a mismatch", () => {
    const diff = diffFieldValues("venue", "nature", "Nature");
    expect(diff.granular).toBe(false);
    expect(diff.citedSpans).toEqual([{ text: "nature", changed: true }]);
    expect(diff.actualSpans).toEqual([{ text: "Nature", changed: true }]);
  });
});
