import type { ClaimResult } from "./types";

/** Shared by NDJSON and history readers. Old records without a part map are still valid. */
export function validReviewedParts(result: Pick<ClaimResult, "parts" | "verdict" | "claim" | "citations">): boolean {
  const { parts, verdict, claim, citations } = result;
  if (parts === undefined) return true;
  if (verdict !== "partially_supported" || !Array.isArray(parts) || parts.length < 2 || parts.length > 16) return false;
  let cursor = 0;
  let positive = 0;
  for (const part of parts) {
    if (!part || !Number.isInteger(part.start) || !Number.isInteger(part.end) ||
        part.start < cursor || part.end <= part.start || part.end > claim.length ||
        !["supported", "contradicted", "insufficient_evidence"].includes(part.verdict) ||
        typeof part.reason !== "string" || !part.reason.trim() || part.reason.length > 2000 ||
        !Array.isArray(part.citationIndexes) || part.citationIndexes.length > 8 ||
        (!part.citationIndexes.length && part.verdict !== "insufficient_evidence") ||
        new Set(part.citationIndexes).size !== part.citationIndexes.length ||
        !part.citationIndexes.every((i: number) => Number.isInteger(i) && i >= 0 && i < citations.length)) return false;
    if (part.verdict === "supported") positive++;
    cursor = part.end;
  }
  return positive > 0 && positive < parts.length;
}
