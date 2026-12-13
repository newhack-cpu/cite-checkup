import { expect, it } from "vitest";
import { validReviewedParts } from "../claims/parts";
import { buildClaimReport } from "../claim-report";
import { incompleteClaim } from "../claims/result";
import type { ClaimResult } from "../claims/types";

const result: ClaimResult = {
  ...incompleteClaim("记录了气温，且测量了湿度。"),
  status: "complete", verdict: "partially_supported",
  citations: [{ sourceId: "s", chunkId: "c1", quote: "实验连续记录了气温。", start: 0, end: 10 }],
  parts: [
    { start: 0, end: 5, reason: "有温度读数。", verdict: "supported", citationIndexes: [0] },
    { start: 7, end: 12, reason: "未涉及湿度。", verdict: "insufficient_evidence", citationIndexes: [] },
  ],
};

it("keeps evidence links and uncertain parts separate in the exported report", () => {
  expect(validReviewedParts(result)).toBe(true);
  expect(buildClaimReport(result)).toContain("有温度读数。（引句 1）");
  expect(buildClaimReport(result)).toContain("未涉及湿度。（暂无直接引句）");
  expect(validReviewedParts({ ...result, parts: undefined })).toBe(true);
});
it.each([{ start: -1 }, { end: 2000 }, { reason: 5 }, { citationIndexes: [3] },
  { citationIndexes: [] }, { citationIndexes: [0, 0] }, { verdict: "unrelated" }])("rejects a broken map %j", change => {
  const parts = result.parts!.map((part, i) => i === 0 ? { ...part, ...change } : part);
  expect(validReviewedParts({ ...result, parts } as ClaimResult)).toBe(false);
});
