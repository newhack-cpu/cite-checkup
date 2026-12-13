import { overlapRange, type Comparison } from "./overlap";
import { record } from "./request";
import type { ClaimResult, ClaimVerdict, OverlapWitness } from "./types";

const operators: [RegExp, Comparison][] = [
  [/(?:\b(?:at least|no fewer than|not less than)|至少|最少|不低于|不少于)(?:有|为)?\s*$/iu, "gte"],
  [/(?:\b(?:at most|no more than|not more than)|至多|最多|不高于|不超过)(?:有|为)?\s*$/iu, "lte"],
  [/(?:\b(?:more than|over)|超过|多于|大于)\s*$/iu, "gt"],
  [/(?:\b(?:fewer than|less than)|低于|少于|小于)\s*$/iu, "lt"],
  [/(?:\bexactly|恰好|刚好|正好)(?:有|为)?\s*$/iu, "eq"],
];

function plainCount(text: string, start: number, end: number): boolean {
  const before = text.slice(0, start);
  const after = text.slice(end);
  return !/[a-z\d]$/iu.test(before) &&
    !/(?:[+\/−–~≈<>±=-]|\d[.,，]|约|近|第|百分之|大概|超过|至少|最多|多于|至多|不到|少于|[<>≤≥]|\b(?:about|nearly|approximately|over|under|at least|at most))\s*$/iu.test(before) &&
    !/^(?:[a-z\d]|\s*(?:[.,，]\s*\d|[\/%％‰倍万亿年月日时点:：~–−±-]|人次|个百分点|余|多[名人位个]|\bpercent(?:age)?\b))/iu.test(after);
}

/** Stay conservative about negations, ranges, multiple thresholds and denominators. */
export function countConstraint(claim: string) {
  const numbers = [...claim.matchAll(/\d+/g)];
  if (numbers.length !== 1) return;
  const { index, 0: token } = numbers[0];
  // A negation of the assertion is unsafe. A subsequent exclusive clause
  // belongs to the second set, and is handled as A excluding B.
  const normalized = claim.slice(0, index) + claim.slice(index).replace(
    /\bbut\s+(?:did\s+)?not\s+(?!(?:at least|at most|only|less than|more than)\b)/iu, "except ");
  if (/否认|并非|没有达到|\b(?:not (?!less than|more than)|neither|never|cannot)\b/iu.test(normalized)) return;
  const prefix = claim.slice(0, index);
  if (/^0\d/u.test(token) || Number(token) > 1_000_000_000 ||
      !plainCount(claim.slice(index), 0, token.length)) return;
  const comparison = operators.find(([regex]) => regex.test(prefix))?.[1];
  if (comparison) return { comparison, target: Number(token) };
}

function countOffset(line: string, value: number, fragment: string): number {
  // Match digits against the original sentence too: a truncated fragment must
  // not turn 125, 25.4, an approximation, or a percentage into a group of 25.
  const at = line.indexOf(fragment);
  if (at < 0 || line.indexOf(fragment, at + 1) >= 0) return -1;
  const tokens = [...fragment.matchAll(/\d+/g)].filter(m => m[0] === String(value));
  if (tokens.length !== 1) return -1;
  const start = at + tokens[0].index;
  return plainCount(line, start, start + String(value).length) ? start : -1;
}

const fields = ["total", "left", "right"] as const;

/** Also useful for marginal bounds where the total population is unknown. */
export function pinnedCount(term: unknown, lines: string[]) {
  if (!record(term) || Object.keys(term).length !== 2 ||
      typeof term.value !== "number" || !Number.isSafeInteger(term.value) || term.value < 0 || term.value > 1_000_000_000 ||
      typeof term.quote !== "string" || term.quote.trim().length < 4 || term.quote.length > 240 ||
      !/\p{L}/u.test(term.quote)) return;
  const { value, quote } = term;
  const offsets = lines.map(text => countOffset(text, value, quote));
  const index = offsets.findIndex(n => n >= 0);
  if (index < 0) return;
  return { index, offset: offsets[index], value, quote };
}

export function locateOperands(value: unknown, lines: string[]) {
  if (!record(value) || Object.keys(value).length !== fields.length) return;
  const seen = new Set<string>();
  const indexes: number[] = [];
  for (const key of fields) {
    const term = pinnedCount(value[key], lines);
    if (!term || seen.has(term.index + ":" + term.offset)) return;
    seen.add(term.index + ":" + term.offset);
    indexes.push(term.index);
  }
  const witness = value as unknown as OverlapWitness;
  const { total, left, right } = witness;
  if (!overlapRange(total.value, left.value, right.value, "eq", 0)) return;
  return { witness, indexes };
}

const relationVerdict: Record<string, ClaimVerdict> = {
  entailed: "supported", impossible: "contradicted", undetermined: "insufficient_evidence",
};

export function countProof(claim: string, value: unknown, lines: string[]) {
  const constraint = countConstraint(claim);
  if (!constraint) return;
  const located = locateOperands(value, lines);
  if (!located) return;
  const { total, left, right } = located.witness;
  const bounds = overlapRange(total.value, left.value, right.value, constraint.comparison, constraint.target);
  if (!bounds) return;
  return { ...located, ...constraint, ...bounds, verdict: relationVerdict[bounds.relation] };
}

/** Do not display computations after a scope downgrade, missing citation, or stale history import. */
export function countNote(result: Pick<ClaimResult, "claim" | "verdict" | "status" | "overlap" | "citations">) {
  if (!result.overlap || result.status !== "complete") return;
  const proof = countProof(result.claim, result.overlap, result.citations.map(c => c.quote));
  if (!proof || proof.verdict !== result.verdict) return;
  const { total, left, right } = proof.witness;
  const lower = "max(0, " + left.value + " + " + right.value + " − " + total.value + ") = " + proof.min;
  const upper = "min(" + left.value + ", " + right.value + ") = " + proof.max;
  const sign = { gt: ">", gte: "≥", eq: "=", lte: "≤", lt: "<" }[proof.comparison];
  const conclusion = { entailed: "区间内所有数值都满足", impossible: "区间内没有数值满足", undetermined: "仅凭区间无法确定是否满足" }[proof.relation];
  return { ...proof, lower, upper, conclusion: conclusion + "「交集 " + sign + " " + proof.target + "」。",
    reminder: "计算假定两组来自同一总体，且组内已去重。分组含义由模型提取，请对照引句确认。" };
}
