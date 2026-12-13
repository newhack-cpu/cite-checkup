import { canReuse, comparisonSummary, type ComparedSource } from "./claims/comparison";
import { matchesEvidence } from "./claims/provenance";
import { validateClaimInput } from "./claims/request";
import type { ClaimInput, ClaimResult } from "./claims/types";

// Local object identity also ties a finished edit to this exact comparison.
// Only the input returned by revisionInput goes to the server.
export type PairRevision = {
  readonly originals: readonly [ComparedSource, ComparedSource];
  readonly side: "A" | "B";
  readonly source: ComparedSource;
};

function verified({ input, result, prefiltered }: ComparedSource): boolean {
  if (prefiltered !== undefined && typeof prefiltered !== "boolean") return false;
  if (input.doi && prefiltered) return false;
  if (input.evidenceText && input.evidenceLabel && input.evidenceLabel.trim() !== result.source?.label) return false;
  return matchesEvidence(input, result);
}

/** Preserve the text that actually went over the wire, including any prefilter.
 * Never copy manuscript context, local notes, or the other column's data. */
export function revisionInput(selected: ComparedSource, draft: string): ClaimInput {
  if (!verified(selected)) throw new Error("请先重新核查所选来源。");
  const { claim, doi, evidenceText, evidenceLabel } = selected.input;
  if ((doi === undefined) === (evidenceText === undefined)) throw new Error("请选择单一 DOI 或一份原文。");
  const original = validateClaimInput(doi !== undefined ? { claim, doi } : { claim, evidenceText, evidenceLabel });
  const revised = validateClaimInput({ ...original, claim: draft });
  if (revised.claim === original.claim) throw new Error("请修改原句后再复核。");
  return revised;
}

export function beginRevision(a: ComparedSource, b: ComparedSource, side: PairRevision["side"], draft: string) {
  if ((side !== "A" && side !== "B") || !comparisonSummary(a, b)) throw new Error("请先完成两份原文的核查。");
  const chosen = side === "A" ? a : b;
  return Object.freeze({
    originals: Object.freeze([a, b] as const), side, controller: new AbortController(),
    input: Object.freeze(revisionInput(chosen, draft)), prefiltered: chosen.prefiltered ?? false,
  });
}

type Submission = ReturnType<typeof beginRevision>;

// Identical sentences can be sent twice. A late response belongs only to the
// submission that requested it, even when its payload matches a newer one.
export function acceptRevision(active: Submission | null, sent: Submission, result: ClaimResult): PairRevision | null {
  if (active !== sent || sent.controller.signal.aborted || result.status !== "complete") return null;
  const { originals, side, input, prefiltered } = sent;
  const edit = { originals, side, source: { input, result, prefiltered } };
  return revisionMatches(originals[0], originals[1], edit) ? edit : null;
}

/** A DOI may return a different coverage level. The report shows both scopes. */
export function revisionMatches(a: ComparedSource, b: ComparedSource, edit: PairRevision): boolean {
  try {
    if (edit.originals[0] !== a || edit.originals[1] !== b) return false;
    if ((edit.side !== "A" && edit.side !== "B") || !comparisonSummary(a, b)) return false;
    const selected = edit.side === "A" ? a : b;
    const { input, prefiltered } = edit.source;
    if ((selected.prefiltered ?? false) !== (prefiltered ?? false)) return false;
    const expected = revisionInput(selected, input.claim);
    if (Object.keys(input).some(key => !Object.hasOwn(expected, key))) return false;
    return input.evidenceText === selected.input.evidenceText && input.evidenceLabel === expected.evidenceLabel &&
      verified(edit.source) && canReuse(edit.source, expected);
  } catch {
    return false;
  }
}
