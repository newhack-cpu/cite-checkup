import type { ClaimResult } from "./types";

/** A request without a judgment must stay distinguishable from an evidence-insufficient verdict. */
export function incompleteClaim(claim: string, explanation = ""): ClaimResult {
  return {
    status: "incomplete", claim, verdict: null, explanation, citations: [], chunks: [], source: null,
    coverage: { scope: "none", totalChunks: 0, retrievedChunks: 0, retrievedChars: 0, method: "bm25-en-zh-v1" },
    warnings: [], model: null,
  };
}
