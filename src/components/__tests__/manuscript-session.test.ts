import { describe, expect, it } from "vitest";
import { parseReferenceList } from "@/lib/verify/extract";
import { resolveManuscriptBaseline, shouldDetachManuscript } from "../manuscript-session";

function buildDistinctThesisLines(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const n = String(i + 1).padStart(3, "0");
    return `[${i + 1}] 张研究员${n}, 李教授${n}. 学位论文实证研究专题第${n}项分析[J]. 计算机研究与发展, 2023, 60(1): ${i + 1}-${i + 12}. doi:10.1000/distinct-ref-${n}`;
  });
}

describe("manuscript-session — large-thesis batch edits, cross-paper detachment & trimmed preview baseline", () => {
  const thesis95Lines = buildDistinctThesisLines(95);
  const thesis95Text = thesis95Lines.join("\n");
  const thesis95Refs = parseReferenceList(thesis95Text);

  const unrelatedPaperText = [
    "[1] LeCun Y, Bengio Y, Hinton G. Deep learning[J]. Nature, 2015, 521(7553): 436-444. doi:10.1038/nature14539",
    "[2] Hochreiter S, Schmidhuber J. Long short-term memory[J]. Neural Computation, 1997, 9(8): 1735-1780. doi:10.1162/neco.1997.9.8.1735",
    "[3] He K, Zhang X, Ren S, Sun J. Deep residual learning for image recognition[C]. CVPR, 2016: 770-778. doi:10.1109/CVPR.2016.90",
    "[4] Krizhevsky A, Sutskever I. ImageNet classification with deep convolutional neural networks[C]. NeurIPS, 2012. doi:10.1145/3065386",
  ].join("\n");
  const unrelatedPaperRefs = parseReferenceList(unrelatedPaperText);

  it("preserves manuscript attachment on a 1-digit DOI edit inside 95-ref Batch 2 ([81]..[95])", () => {
    const batch2Lines = thesis95Lines.slice(80);
    const editedBatch2Text = batch2Lines
      .join("\n")
      .replace("10.1000/distinct-ref-084", "10.1000/distinct-ref-984");
    const editedBatch2Refs = parseReferenceList(editedBatch2Text);

    // 14 of 15 entries match (foreignRatio = 1/15 = 0.067 <= 0.25, matched = 14 >= 2)
    expect(
      shouldDetachManuscript({
        baselineRefs: thesis95Refs,
        baselineText: thesis95Text,
        nextRefs: editedBatch2Refs,
        nextText: editedBatch2Text,
        substantialPaste: false,
      }),
    ).toBe(false);

    // Line-level fallback (before extract module loads) also keeps Batch 2 attached on minor edit
    expect(
      shouldDetachManuscript({
        baselineText: thesis95Text,
        nextText: editedBatch2Text,
        substantialPaste: false,
      }),
    ).toBe(false);

    // Up to 25% edited entries in Batch 2 (3 of 15 = 20%) stays attached; 4 of 15 (26.7%) detaches
    const threeEditedText = batch2Lines
      .join("\n")
      .replace("10.1000/distinct-ref-084", "10.1000/distinct-ref-984")
      .replace("10.1000/distinct-ref-085", "10.1000/distinct-ref-985")
      .replace("10.1000/distinct-ref-086", "10.1000/distinct-ref-986");
    expect(
      shouldDetachManuscript({
        baselineRefs: thesis95Refs,
        baselineText: thesis95Text,
        nextRefs: parseReferenceList(threeEditedText),
        nextText: threeEditedText,
        substantialPaste: false,
      }),
    ).toBe(false);

    const fourEditedText = threeEditedText.replace("10.1000/distinct-ref-087", "10.1000/distinct-ref-987");
    expect(
      shouldDetachManuscript({
        baselineRefs: thesis95Refs,
        baselineText: thesis95Text,
        nextRefs: parseReferenceList(fourEditedText),
        nextText: fourEditedText,
        substantialPaste: false,
      }),
    ).toBe(true);
  });

  it("preserves manuscript attachment on a 1-digit DOI edit inside Batch 1 of a >160-ref thesis", () => {
    const thesis170Lines = buildDistinctThesisLines(170);
    const thesis170Text = thesis170Lines.join("\n");
    const thesis170Refs = parseReferenceList(thesis170Text);

    const editedBatch1Text = thesis170Lines
      .slice(0, 80)
      .join("\n")
      .replace("10.1000/distinct-ref-012", "10.1000/distinct-ref-912");

    expect(
      shouldDetachManuscript({
        baselineRefs: thesis170Refs,
        baselineText: thesis170Text,
        nextRefs: parseReferenceList(editedBatch1Text),
        nextText: editedBatch1Text,
        substantialPaste: false,
      }),
    ).toBe(false);
  });

  it("strictly detaches unrelated cross-paper pastes even on a 95-ref thesis baseline", () => {
    // Purely foreign paper paste
    expect(
      shouldDetachManuscript({
        baselineRefs: thesis95Refs,
        baselineText: thesis95Text,
        nextRefs: unrelatedPaperRefs,
        nextText: unrelatedPaperText,
        substantialPaste: true,
      }),
    ).toBe(true);

    // Different paper that shares 1-2 overlapping citations out of 5 (>25% foreign) still detaches
    const mostlyForeignText = [thesis95Lines[0], thesis95Lines[1], ...unrelatedPaperText.split("\n").slice(0, 3)].join("\n");
    expect(
      shouldDetachManuscript({
        baselineRefs: thesis95Refs,
        baselineText: thesis95Text,
        nextRefs: parseReferenceList(mostlyForeignText),
        nextText: mostlyForeignText,
        substantialPaste: true,
      }),
    ).toBe(true);

    // Short 2-ref paste with only 1 match (50% foreign and matched < min(2, 2)) must detach
    const twoRefMixedText = [thesis95Lines[80], unrelatedPaperText.split("\n")[0]].join("\n");
    expect(
      shouldDetachManuscript({
        baselineRefs: thesis95Refs,
        baselineText: thesis95Text,
        nextRefs: parseReferenceList(twoRefMixedText),
        nextText: twoRefMixedText,
        substantialPaste: false,
      }),
    ).toBe(true);

    // Single foreign entry must detach
    const singleForeign = unrelatedPaperText.split("\n")[0];
    expect(
      shouldDetachManuscript({
        baselineRefs: thesis95Refs,
        baselineText: thesis95Text,
        nextRefs: parseReferenceList(singleForeign),
        nextText: singleForeign,
        substantialPaste: false,
      }),
    ).toBe(true);
  });

  it("preserves full thesis sourceRefs baseline when preview is trimmed before confirming import", () => {
    const batch1Text = thesis95Lines.slice(0, 80).join("\n");
    const baseline = resolveManuscriptBaseline(batch1Text, thesis95Text, parseReferenceList);

    expect(baseline.previewRefs).toHaveLength(80);
    expect(baseline.sourceRefs).toHaveLength(95);
    expect(baseline.totalImportedRefs).toBe(95);
    expect(baseline.sourceText).toBe(thesis95Text);

    // Switching #refs to Batch 2 ([81]..[95]) later keeps manuscript attached (clean & with 1 DOI edit)
    const batch2Text = thesis95Lines.slice(80).join("\n");
    expect(
      shouldDetachManuscript({
        baselineRefs: baseline.sourceRefs,
        baselineText: baseline.sourceText,
        nextRefs: parseReferenceList(batch2Text),
        nextText: batch2Text,
        substantialPaste: true,
      }),
    ).toBe(false);

    const batch2Edited = batch2Text.replace("10.1000/distinct-ref-084", "10.1000/distinct-ref-984");
    expect(
      shouldDetachManuscript({
        baselineRefs: baseline.sourceRefs,
        baselineText: baseline.sourceText,
        nextRefs: parseReferenceList(batch2Edited),
        nextText: batch2Edited,
        substantialPaste: false,
      }),
    ).toBe(false);

    // Untrimmed preview keeps previewRefs as sourceRefs
    const untrimmed = resolveManuscriptBaseline(unrelatedPaperText, unrelatedPaperText, parseReferenceList);
    expect(untrimmed.sourceRefs).toHaveLength(4);
    expect(untrimmed.totalImportedRefs).toBe(4);
    expect(untrimmed.sourceText).toBe(unrelatedPaperText);
  });
});
