import type { ClaimInput, ClaimResult } from "./types";
import { normalizeDoi, validateClaimInput } from "./request";
import { runClientPrivacyPrefilter } from "./client-retrieval";
import { matchesEvidence } from "./provenance";

export interface ComparedSource {
  input: ClaimInput;
  result: ClaimResult;
  prefiltered?: boolean;
}

export interface ComparisonMaterial {
  mode: "doi" | "text";
  doi: string;
  text: string;
  label: string;
}

export function materialFrom(input?: ClaimInput): ComparisonMaterial {
  return { mode: input?.evidenceText !== undefined ? "text" : "doi", doi: input?.doi ?? "",
    text: input?.evidenceText ?? "", label: input?.evidenceLabel ?? "" };
}

export function prepareMaterial(claim: string, material: ComparisonMaterial, privacy: boolean): ClaimInput {
  if (material.mode === "doi") return validateClaimInput({ claim, doi: material.doi });
  const data = validateClaimInput({ claim, evidenceText: material.text, evidenceLabel: material.label });
  if (!privacy) return data;
  const selected = runClientPrivacyPrefilter(data.claim, material.text);
  if (!selected.selectedText.trim()) throw new Error("清洗后没有可发送的原文，请换一份材料。");
  return { ...data, evidenceText: selected.selectedText };
}

/** Compare identity before sending anything. Titles and filenames are never proof of independence. */
export function sameMaterial(a: ClaimInput, b: ClaimInput): boolean {
  if (a.doi && b.doi) {
    const doi = normalizeDoi(a.doi);
    return !!doi && doi === normalizeDoi(b.doi);
  }
  return !!a.evidenceText && !!b.evidenceText &&
    a.evidenceText.replace(/\s+/gu, " ").trim() === b.evidenceText.replace(/\s+/gu, " ").trim();
}

export function canReuse(side: ComparedSource | undefined, input: ClaimInput): side is ComparedSource {
  return !!side && side.input.claim.trim() === input.claim.trim() &&
    (side.input.doi || input.doi ? sameMaterial(side.input, input) : side.input.evidenceText === input.evidenceText) &&
    (side.input.evidenceLabel ?? "").trim() === (input.evidenceLabel ?? "").trim() &&
    matchesEvidence(input, side.result);
}

/** A completed column can only survive if no part of its form changed. A
 * passed-through excerpt may have already been prefiltered in the first panel. */
export function comparisonInput(claim: string, material: ComparisonMaterial, privacy: boolean, previous?: ComparedSource) {
  if (previous) {
    const current = prepareMaterial(claim, material, false);
    if (canReuse(previous, current) && (current.doi || !!previous.prefiltered === privacy)) return current;
  }
  return prepareMaterial(claim, material, privacy);
}

/** Do not pool or vote on verdicts. A disagreement may reflect different scopes or versions. */
export function comparisonSummary(a: ComparedSource, b: ComparedSource) {
  if (a.result.claim !== b.result.claim || !matchesEvidence(a.input, a.result) ||
      !matchesEvidence(b.input, b.result) || sameMaterial(a.input, b.input)) return null;
  const results = [a.result, b.result];
  const verdicts = results.map(r => r.verdict);
  const notes: string[] = [];
  if (results.some(r => r.source?.scope === "abstract")) notes.push("有一方或双方只核查了摘要，原文可能还有关键条件。");
  if (results.some(r => r.source?.scope === "user_provided_text")) notes.push("自备原文未核实出处，两份材料可能来自同一研究。");
  if (results.some(r => r.source?.kind === "arxiv_fulltext")) notes.push("预印本和正式版本的内容可能不同。");
  if (a.prefiltered || b.prefiltered) notes.push("有材料经过本地预筛，判断仅覆盖提交和召回的片段。");
  if (a.input.citationContext || b.input.citationContext) notes.push("原核查保留了稿件引注上下文。新增来源只接收论断和该来源的材料。");
  if (a.result.citations.some(x => b.result.citations.some(y => x.quote.trim() === y.quote.trim()))) {
    notes.push("两边引用了相同文字，请核对是否重复引用同一批数据。");
  }
  if (verdicts.includes("contradicted") && verdicts.includes("supported")) {
    return { heading: "两份判断相反", tip: "先核对研究对象、时间和分母是否一致，再看有无更正版本。请保留两处引句，暂缓写成确定结论。", notes, conflict: true };
  }
  if (verdicts.includes("insufficient_evidence")) {
    return { heading: verdicts.every(v => v === "insufficient_evidence") ? "两份材料都缺少关键证据" : "有一份材料证据不足",
      tip: "证据缺失不能反驳另一份材料。请补充相关方法、分组或结果段落。", notes, conflict: false };
  }
  if (verdicts.includes("partially_supported")) {
    return { heading: "需要逐句核对", tip: "只采用有对应引句的分句。不能把两个不同研究的局部结果拼成一个整体结论。", notes, conflict: false };
  }
  return verdicts[0] === "supported"
    ? { heading: "两份材料均支持这句话", tip: "请确认两份来源是否独立，并保留样本和适用范围。", notes, conflict: false }
    : { heading: "两份材料均与论断矛盾", tip: "检查原句中的数字、比较方向和条件，再修改论断重新核查。", notes, conflict: true };
}
