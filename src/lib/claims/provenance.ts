import type { ClaimInput, ClaimResult } from "./types";
import { normalizeDoi } from "./request";
import { normalizeEvidence } from "./retrieval";

/** Browser check on top of the server's judgment validation. Chunk ids repeat across
 * articles. Bind offsets to this payload and, for pasted material, to the submitted text. */
export function matchesEvidence(input: ClaimInput, result: ClaimResult): boolean {
  if (result.status !== "complete" || !result.source || !result.verdict || input.claim.trim() !== result.claim) return false;
  const { source, chunks, citations, coverage } = result;
  if (!source.id || !Number.isSafeInteger(source.totalChars) || source.totalChars < 1 ||
      coverage.scope !== source.scope || coverage.retrievedChunks !== chunks.length || chunks.length > 6 ||
      coverage.retrievedChars !== chunks.reduce((sum, chunk) => sum + chunk.text.length, 0)) return false;
  const text = input.evidenceText ? normalizeEvidence(input.evidenceText) : undefined;
  if (input.doi) {
    const doi = normalizeDoi(input.doi);
    if (text || !doi || source.doi !== doi || source.scope === "user_provided_text" || source.kind === "user_provided") return false;
    if (source.scope === "abstract" ? !source.kind.endsWith("_abstract") : !source.kind.endsWith("_fulltext")) return false;
  } else if (!text || text.length !== source.totalChars || source.scope !== "user_provided_text" ||
    source.kind !== "user_provided" || source.doi) return false;
  if (new Set(chunks.map(k => k.id)).size !== chunks.length || chunks.some(k =>
    k.sourceId !== source.id || !k.id || !Number.isSafeInteger(k.start) || !Number.isSafeInteger(k.end) ||
    k.start < 0 || k.end > source.totalChars || k.end <= k.start || k.end - k.start !== k.text.length ||
    (text !== undefined && text.slice(k.start, k.end) !== k.text))) return false;
  if (!citations.length && result.verdict !== "insufficient_evidence") return false;
  return citations.every(c => {
    const k = chunks.find(item => item.id === c.chunkId);
    return k && c.sourceId === k.sourceId && c.quote.trim() && Number.isSafeInteger(c.start) && Number.isSafeInteger(c.end) &&
      c.start >= k.start && c.end <= k.end && c.end > c.start && k.text.slice(c.start - k.start, c.end - k.start) === c.quote;
  });
}
