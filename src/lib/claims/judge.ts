import { cleanToolArguments } from "../tool-args";
import { ClaimError } from "./errors";
import { equivalentRatio } from "./quantity";
import { record } from "./request";
import type { ClaimCitation, ClaimVerdict, EvidenceChunk, ReviewedPart } from "./types";

const VERDICTS = new Set<ClaimVerdict>(["supported", "partially_supported", "contradicted", "insufficient_evidence"]);
const validationMessages = {
  tool_envelope: "模型未返回单个完整的指定工具调用",
  argument_json: "模型工具参数不是有效的 JSON",
  missing_verdict: "模型工具参数缺少判定类别",
  missing_citations: "模型工具参数缺少引文列表",
  argument_shape: "模型工具参数的字段或取值不符合要求",
  inconsistent_review: "逐项复核对适用条件和判定类别给出了互相冲突的答案",
  citation_source: "模型引句的来源或片段编号与召回材料不符",
  citation_quote: "模型未提供所需引句，或引句无法在指定片段定位",
};

export class JudgmentValidationError extends ClaimError {
  constructor(readonly reason: keyof typeof validationMessages) {
    super("INVALID_MODEL_RESPONSE", `${validationMessages[reason]}，本次核查未完成`);
  }
}

/** One atomic proposition with a located alternative spelling of the same ratio can
 * proceed to an independent scope check. Nothing is released as supported here. */
export class RatioReviewRequired extends ClaimError {
  constructor(readonly finding: ReturnType<typeof validateJudgment>,
    readonly expressions: NonNullable<ReturnType<typeof equivalentRatio>>) {
    super("INVALID_MODEL_RESPONSE", "两次判断对数量表达的支持程度存在分歧，需要确认比较对象与适用条件");
  }
}

const invalid = (reason: keyof typeof validationMessages = "argument_shape") => new JudgmentValidationError(reason);

function onlyKeys(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw invalid();
}

// Some completed tools repeat the exact citation objects under "calls". Accept only
// a redundant copy alongside the canonical field. Never recover citations from it.
function echoesCitations(echo: unknown, citations: unknown): boolean {
  if (!Array.isArray(echo) || !Array.isArray(citations) || echo.length !== citations.length || echo.length > 8) return false;
  return echo.every((entry, i) => {
    const original = citations[i];
    return record(entry) && record(original) && Object.keys(entry).length === 3 &&
      ["sourceId", "chunkId", "quote"].every(key => Object.hasOwn(entry, key) && entry[key] === original[key]);
  });
}

/**
 * 在片段里定位引句，返回原文中的起止位置。先逐字匹配；不行再忽略空白比对——
 * PDF 文字每行末尾都有换行，模型引用时常写成空格（2026-10-16 arXiv 实测 4 次里 4 次如此）。
 * 忽略空白时字符仍须按顺序完全一致，返回的引句取原文那一段，而不是模型写的版本。
 */
function locateQuote(text: string, quote: string): { at: number; end: number } | undefined {
  const exact = text.indexOf(quote);
  if (exact >= 0) return { at: exact, end: exact + quote.length };
  const needle = quote.replace(/\s+/g, "");
  if (needle.length < 8) return undefined;
  // 导入时插入的页标记“[第 n 页]”和紧跟其后的页码行不是原文内容：跨页的句子，模型引用时会略过它们
  const ignored = new Uint8Array(text.length);
  for (const m of text.matchAll(/\[第 \d+ 页\]\n(?:\d{1,4}(?=\n))?/g)) ignored.fill(1, m.index, m.index + m[0].length);
  let skeleton = "";
  const index: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (ignored[i] || /\s/.test(text[i])) continue;
    skeleton += text[i];
    index.push(i);
  }
  const found = skeleton.indexOf(needle);
  return found < 0 ? undefined : { at: index[found], end: index[found + needle.length - 1] + 1 };
}

export function validateJudgment(value: unknown, chunks: EvidenceChunk[], originalClaim?: string): { verdict: ClaimVerdict; explanation: string; citations: ClaimCitation[] } {
  if (!record(value)) throw invalid();
  const validVerdict = typeof value.verdict === "string" && VERDICTS.has(value.verdict as ClaimVerdict);
  const explanation = value.explanation;
  const validExplanation = typeof explanation === "string" && !!explanation.trim() && explanation.length <= 2_000;
  // A missing citation list is a malformed submission, even when some other field is
  // present. Never convert such fields into citations or reuse this verdict.
  if (validVerdict && validExplanation && !Object.hasOwn(value, "citations")) throw invalid("missing_citations");
  // A model sometimes echoes its input claim alongside its arguments. Only an exact,
  // redundant echo is harmless. Never pass it to the caller or use it to assess the evidence.
  const keys = ["verdict", "explanation", "citations"];
  if (originalClaim !== undefined && value.claim === originalClaim) keys.push("claim");
  if (originalClaim !== undefined && echoesCitations(value.calls, value.citations)) keys.push("calls");
  onlyKeys(value, keys);
  const missingVerdict = !Object.hasOwn(value, "verdict");
  if ((!missingVerdict && !validVerdict) || !validExplanation ||
      !Array.isArray(value.citations) || value.citations.length > 8) throw invalid();
  let citations: ClaimCitation[] = [];
  for (const citation of value.citations) {
    if (!record(citation)) throw invalid();
    onlyKeys(citation, ["sourceId", "chunkId", "quote"]);
    if (typeof citation.sourceId !== "string" || typeof citation.chunkId !== "string") throw invalid("citation_source");
    const chunk = chunks.find((entry) => entry.id === citation.chunkId && entry.sourceId === citation.sourceId);
    if (!chunk) throw invalid("citation_source");
    if (typeof citation.quote !== "string" || citation.quote.trim().length < 8 || citation.quote.length > 1_200) throw invalid("citation_quote");
    const located = locateQuote(chunk.text, citation.quote);
    if (!located) throw invalid("citation_quote");
    const start = chunk.start + located.at;
    const end = chunk.start + located.end;
    // 相邻片段重叠 160 字符，模型可能从两个片段引同一句：按原文位置去重，保留范围更大的那条
    if (citations.some((c) => c.sourceId === chunk.sourceId && c.start <= start && end <= c.end)) continue;
    citations = citations.filter((c) => !(c.sourceId === chunk.sourceId && start <= c.start && c.end <= end));
    citations.push({ sourceId: chunk.sourceId, chunkId: chunk.id, quote: chunk.text.slice(located.at, located.end), start, end });
  }
  if (missingVerdict) throw invalid("missing_verdict");
  if (value.verdict !== "insufficient_evidence" && citations.length === 0) throw invalid("citation_quote");
  // 模型偶尔把说明里的引号多转义一层（\"Even with ...\"），只在说明文字里还原；引句仍须与原文逐字一致
  return { verdict: value.verdict as ClaimVerdict, explanation: explanation.replace(/\\"/g, "\"").trim(), citations };
}

type Judgment = ReturnType<typeof validateJudgment>;
export type MissingPartReview = { initial: Judgment; boundaries: {start: number; end: number}[] };

const conditionalClause = /(?:时|后|前|期间|情况下|条件下|之中|当中|中|的话)\s*$|^\s*(?:为了|若|当|如果|假如|只[有要]在|由于|\b(?:when|if|while|after|before|during|among|given|in|for|to)\b)/iu;
const researchAction = /考察|检验|检测|测试|试验了|分析了|评估|调查|比较|招募|纳入|收集|追踪|随访|记录|测量|测定|标注|校准|取样|采样|复测|(?:开展|实施|进行|做了)[^，,；;。.!?]{0,30}(?:实验|试验|分析|观察)|\b(?:tested|examined|compared|measured|analy[sz]ed|conducted|performed|enrolled|recorded|assigned|followed|annotated|calibrated|sampled|retested)\b/iu;

/** An additive action or a reference back to a reported value can follow an
 * independently asserted observation. These boundaries only select a review. */
export function continuationBoundaries(claim: string, explanation = "") {
  const prose = claim.replace(/“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"/gu, m => " ".repeat(m.length));
  const separator = /[，,；;。]\s*|\.(?=\s|$)\s*|\s+and\s+/giu;
  const additionalAction = /^(?:(?:[\p{Script=Han}]{1,12})?(?:也|还|另行|另外|同时)(?!是)|(?:the (?:authors|team|investigators|researchers)|they|we)\s+(?:also|additionally|further)\b)/iu;
  const refersToValue = /^(?:而?(?:这个|这一|该|此|上述|以上|其)(?:项)?(?:分数|得分|成绩|数值|值|结果|读数|估计值?|比例|数据)|(?:this|that|the (?:reported|observed|recorded))\s+(?:score|value|result|estimate|figure|reading|percentage)\b)/iu;
  // The initial explanation can flag a missed clause, but the independent
  // reviewer only receives the claim and retrieved passages.
  const acknowledgesPart = /(?<![不未])支持[^。；;！？]{0,55}(?:这一?部分|前半[句段]|第一[项点])|(?:前半[句段]|第一[项点]|前一分句)[^。；;！？]{0,25}(?:有据|有依据|得到支持)|\bsupports? (?:only )?the first (?:part|clause|assertion)\b/iu.test(explanation);
  const boundaries = [];
  let previous = 0;
  for (const separatorMatch of prose.matchAll(separator)) {
    const start = separatorMatch.index, end = start + separatorMatch[0].length;
    const left = prose.slice(previous, start).trim();
    previous = end;
    if (!left || conditionalClause.test(left)) continue;
    const right = prose.slice(end).replace(/^and\s+/iu, "").split(/[，,；;。]|\.(?=\s|$)/u)[0];
    // A measured total followed by “of whom N …” is separable. A population
    // that only scopes one outcome was filtered above.
    const partOfCount = /(?:\d+\s*(?:名|人|位|个|份|组|次|户)|\b\d+\s+[a-z])/iu.test(left) &&
      /^(?:其中(?:有|的)?\s*\d+(?:名|人|位|个|份|组|次|户)|(?:of whom|of which|including)\s+\d+\b)/iu.test(right);
    if (partOfCount || (/[\d零〇一二三四五六七八九十百千万]/u.test(left) && refersToValue.test(right))) boundaries.push({start, end, kind: "reported_value" as const});
    else if (additionalAction.test(right) || (acknowledgesPart && researchAction.test(right))) boundaries.push({start, end, kind: "additional_action" as const});
  }
  return boundaries;
}

/** Only request a second look at a cited omission when the claim itself coordinates an
 * asserted research action and another predicate. A method mentioned in a condition or
 * quotation, or an observation mentioned solely in the evidence, cannot trigger an upgrade. */
export function researchActionBoundaries(claim: string) {
  const prose = claim.replace(/“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"/gu, m => " ".repeat(m.length));
  const boundary = /[，,；;]?\s*(?:而且|并且|同时还)|[，；;,]\s*(?=并?(?:发现|观察到|报告称|测得|证实|显示))|(?:[,;]\s*|\s+)and\s+(?=(?:also\s+)?(?:found|observed|reported|measured|showed|used|all|the|they|it|those|these)\b)/giu;
  const boundaries = [];
  for (const match of prose.matchAll(boundary)) {
    const start = match.index, end = start + match[0].length;
    const left = prose.slice(0, start).split(/[，,；;。.!?]/u).at(-1)!.trim();
    const right = prose.slice(end).split(/[，,；;。.!?]/u)[0].trim();
    if (left && right && !conditionalClause.test(left) && researchAction.test(left)) boundaries.push({start, end});
  }
  return boundaries;
}

const SYMMETRIC_OR_JOINT_BOTH = /\b(?:between|among|comparing|compare|compared|correlat\w*|associat\w*|interaction|difference|ratio|product|sum|together|jointly|combined|simultaneously)\b/i;

/** A correlative coordination ("both A and B", "既…又/也…") asserts two separable items under a shared predicate. */
export function coordinatedItemBoundaries(claim: string) {
  const prose = claim.replace(/“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"/gu, m => " ".repeat(m.length));
  const boundaries: { start: number; end: number }[] = [];
  // A single threshold for a joint population must not be split into two
  // weaker claims about the marginal populations.
  if (/(?:至少|至多|最多|最少|恰好|正好|超过|少于)(?:有)?\d+[名人位个户][^。；]{0,30}既|\b(?:at least|at most|more than|fewer than|exactly)\s+\d+[^.;]{0,60}\bboth\b/iu.test(prose)) return boundaries;
  for (const m of prose.matchAll(/\bboth\s+([^,.;!?]{2,80}?)\s+and\s+([^,.;!?]{2,80})/giu)) {
    const prefix = prose.slice(0, m.index).split(/[,.;!?]/u).at(-1) ?? "";
    if (conditionalClause.test(prefix) || SYMMETRIC_OR_JOINT_BOTH.test(prefix) || SYMMETRIC_OR_JOINT_BOTH.test(m[0])) continue;
    const afterFirst = m.index + m[0].indexOf(m[1]) + m[1].length;
    const andMatch = /\s+and\s+/i.exec(prose.slice(afterFirst));
    if (andMatch) boundaries.push({ start: afterFirst + andMatch.index, end: afterFirst + andMatch.index + andMatch[0].length });
  }
  for (const m of prose.matchAll(/既([^，,；;。.!?]{2,40})([，,、]?\s*(?:也|又))([^，,；;。.!?]{2,40})/gu)) {
    const prefix = prose.slice(0, m.index).split(/[，,；;。.!?]/u).at(-1) ?? "";
    if (conditionalClause.test(prefix)) continue;
    const sepStart = m.index + 1 + m[1].length;
    boundaries.push({ start: sepStart, end: sepStart + m[2].length });
  }
  return boundaries;
}

/** Independently stated findings can also be two full sentences. Only use a
 * separator to request review. Decimal points and abbreviations do not qualify. */
export function sentenceBoundaries(claim: string) {
  const prose = claim.replace(/“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"/gu, m => " ".repeat(m.length));
  const ends = [...prose.matchAll(/。[\t ]*|\.\s+(?=[A-Z\u3400-\u9fff])/gu)];
  const boundaries: { start: number; end: number }[] = [];
  const predicate = /(?:包括|涉及|达到|来自|参加|参与|使用|采用|规定|显示|报告|发现|选择|提升|降低|上升|下降|提高|超过|观察|获得|完成|纳入|属于|[有为是了])|\b(?:is|are|was|were|had|has|have|did|found|showed|took|earned|saw|made|included|involved|came|grew|fell|could|would|[a-z]{3,}ed)\b/iu;
  for (const [i, sep] of ends.entries()) {
    const start = sep.index, end = start + sep[0].length;
    const prev = ends[i - 1];
    const left = prose.slice(prev ? prev.index + prev[0].length : 0, start).trim();
    const right = prose.slice(end, ends[i + 1]?.index).trim();
    if (left.length < 7 || right.length < 7 || /\b(?:Dr|Mr|Mrs|Ms|Prof|Fig|e\.g|i\.e|al|vs|No|[A-Z])$/iu.test(left)) continue;
    if (predicate.test(left) && predicate.test(right)) boundaries.push({ start, end });
  }
  return boundaries;
}

export function missingPartReview(claim: string, initial: Judgment): MissingPartReview | undefined {
  if (initial.verdict !== "insufficient_evidence" || !initial.citations.length) return;
  const boundaries = [...researchActionBoundaries(claim), ...continuationBoundaries(claim, initial.explanation),
    ...coordinatedItemBoundaries(claim), ...sentenceBoundaries(claim)];
  return boundaries.length ? {initial, boundaries} : undefined;
}

const MAX_CITATIONS = 8;
const MAX_EXPLANATION_CHARS = 2_000;

function truncateSafe(text: string, cap: number): string {
  if (cap <= 0) return "";
  if (text.length <= cap) return text;
  if (cap === 1) return "…";
  let cut = cap - 1;
  // Do not split a UTF-16 surrogate pair.
  if (/^[\uDC00-\uDFFF]$/.test(text[cut] ?? "")) cut--;
  if (cut <= 0) return "…";
  return `${text.slice(0, cut).trimEnd()}…`;
}

/**
 * Join multiple per-part explanations within `maxChars`.
 * Short entries stay intact; only overly long entries are fairly trimmed with "…",
 * ensuring every part/check remains represented and the total never exceeds `maxChars`.
 */
export function joinBoundedExplanations(entries: string[], separator: string, maxChars: number): string {
  if (entries.length === 0 || maxChars <= 0) return "";
  const joined = entries.join(separator);
  if (joined.length <= maxChars) return joined;
  const sepTotal = separator.length * (entries.length - 1);
  if (maxChars < sepTotal + entries.length) return truncateSafe(joined, maxChars);
  const available = maxChars - sepTotal;
  const caps = new Array<number>(entries.length).fill(0);
  let remaining = entries.map((_, i) => i);
  let budget = available;
  while (remaining.length > 0) {
    const share = Math.floor(budget / remaining.length);
    const fits = remaining.filter((i) => entries[i].length <= share);
    if (fits.length === 0) {
      let extra = budget - share * remaining.length;
      for (const i of remaining) {
        caps[i] = share + (extra > 0 ? 1 : 0);
        if (extra > 0) extra--;
      }
      break;
    }
    for (const i of fits) {
      caps[i] = entries[i].length;
      budget -= entries[i].length;
    }
    const fitSet = new Set(fits);
    remaining = remaining.filter((i) => !fitSet.has(i));
  }
  return entries.map((entry, i) => truncateSafe(entry, caps[i])).join(separator);
}

function appendUniqueCitation(selected: ClaimCitation[], candidate: ClaimCitation): boolean {
  if (selected.some((c) => c.sourceId === candidate.sourceId && c.start <= candidate.start && candidate.end <= c.end)) {
    return false;
  }
  const kept = selected.filter((c) => !(c.sourceId === candidate.sourceId && candidate.start <= c.start && c.end <= candidate.end));
  if (kept.length >= MAX_CITATIONS) return false;
  selected.length = 0;
  selected.push(...kept, candidate);
  return true;
}

function selectBalancedCitations(parts: { verdict: ClaimVerdict; citations: ClaimCitation[] }[]): ClaimCitation[] {
  const all: ClaimCitation[] = [];
  let overflowed = false;
  for (const part of parts) {
    for (const c of part.citations) {
      if (all.some((existing) => existing.sourceId === c.sourceId && existing.start <= c.start && c.end <= existing.end)) continue;
      const filtered = all.filter((existing) => !(existing.sourceId === c.sourceId && c.start <= existing.start && existing.end <= c.end));
      if (filtered.length >= MAX_CITATIONS) {
        overflowed = true;
        break;
      }
      all.length = 0;
      all.push(...filtered, c);
    }
    if (overflowed) break;
  }
  if (!overflowed) return all;

  const selected: ClaimCitation[] = [];
  const tiers = [
    parts.filter((part) => part.verdict === "supported" || part.verdict === "contradicted"),
    parts.filter((part) => part.verdict !== "supported" && part.verdict !== "contradicted"),
  ];
  for (const tier of tiers) {
    const cursors = tier.map(() => 0);
    let progressed = true;
    while (selected.length < MAX_CITATIONS && progressed) {
      progressed = false;
      for (let i = 0; i < tier.length && selected.length < MAX_CITATIONS; i++) {
        const list = tier[i].citations;
        while (cursors[i] < list.length) {
          const candidate = list[cursors[i]++];
          if (appendUniqueCitation(selected, candidate)) {
            progressed = true;
            break;
          }
        }
      }
    }
  }
  return selected;
}

/** The reviewer supplies a partition of the original claim. Only punctuation, whitespace and
 * additive conjunctions may be left between spans. Dropping a qualifier would change the claim. */
export function validatePartialReview(value: unknown, claim: string, chunks: EvidenceChunk[], missing?: MissingPartReview): Judgment & { parts?: ReviewedPart[] } {
  if (!record(value)) throw invalid();
  onlyKeys(value, ["parts"]);
  if (!Array.isArray(value.parts) || !value.parts.length || value.parts.length > 16) throw invalid();
  const parts: (Judgment & { role?: string; claimText: string; start: number; end: number })[] = [];
  let cursor = 0;
  const punctuation = /^[\s,.!?;:，。！？；：、]*$/u;
  const joiner = /^(?:[\s,.!?;:，。！？；：、]*(?:而且|并且|此外|以及|且)[\s,.!?;:，。！？；：、]*|[\s,.!?;:]+and(?: also)?[\s,.!?;:]+)$/iu;
  for (const part of value.parts) {
    if (!record(part)) throw invalid();
    onlyKeys(part, ["claimText", "role", "sameConditions", "verdict", "reason", "citations"]);
    if ((part.role !== undefined || missing) && !["subject_identification", "defining_detail", "independent_finding"].some(role => role === part.role)) throw invalid();
    if (typeof part.claimText !== "string" || !/[\p{L}\p{N}]/u.test(part.claimText) ||
        typeof part.sameConditions !== "boolean" || part.verdict === "partially_supported") throw invalid();
    if (!part.sameConditions && part.verdict !== "insufficient_evidence") throw invalid("inconsistent_review");
    const at = claim.indexOf(part.claimText, cursor);
    const gap = claim.slice(cursor, at);
    if (at < 0 || !(punctuation.test(gap) || (parts.length > 0 && joiner.test(gap)))) throw invalid();
    cursor = at + part.claimText.length;
    parts.push({ ...validateJudgment({ verdict: part.verdict, explanation: part.reason, citations: part.citations }, chunks),
      claimText: part.claimText, role: part.role as string | undefined, start: at, end: cursor });
  }
  if (!punctuation.test(claim.slice(cursor))) throw invalid();
  if (missing) {
    // Keep a valid insufficient finding unless the review establishes an actual
    // proposition on one side and identifies a separately unestablished one on the other.
    // The first answer's prose is never supplied as evidence to the reviewer.
    const [left, right] = parts;
    const independent = parts.length === 2 && parts.every(part => part.role === "independent_finding" && part.verdict !== "contradicted");
    if (!independent || left.verdict === right.verdict ||
        !missing.boundaries.some(b => left.end <= b.end && right.start >= b.start)) return missing.initial;
  }
  // A family membership can introduce the entity whose specification is being checked.
  // Collapse only this narrow two-span case, grounded in an overlapping passage. Two
  // independent findings remain separate even when their evidence is the very same sentence.
  const [identity, detail] = parts;
  const definesOneSubject = parts.length === 2 && identity.role === "subject_identification" && detail.role === "defining_detail" &&
    identity.verdict === "supported" && detail.verdict === "contradicted" &&
    /(?:属于|是[^。；;]*(?:一种|一类|之一|变体|变种|子类|成员)|\b(?:(?:is|was|as) an?|belongs? to)\b)/iu.test(identity.claimText) &&
    /^(?:[\s,，、]*(?:且|并且|并|而)?(?:需|要|用|采|仅|只|含|有|具|其|由|拟合)|[\s,;]*(?:with|which|that|requiring|using|having|and (?:requires|uses|has|fits))\b)/iu.test(detail.claimText) &&
    identity.citations.some(a => detail.citations.some(b => a.sourceId === b.sourceId && a.start < b.end && b.start < a.end));
  const supported = definesOneSubject ? [] : parts.filter(part => part.verdict === "supported");
  if (supported.length === parts.length) {
    if (parts.length === 1) {
      const { verdict, explanation, citations } = parts[0];
      const finding = { verdict, explanation, citations };
      const expressions = equivalentRatio(claim, finding.citations.map(c => c.quote));
      if (expressions) throw new RatioReviewRequired(finding, expressions);
    }
    throw new ClaimError("INVALID_MODEL_RESPONSE", "初判与逐项复核对是否完全支持存在分歧，本次核查未完成");
  }
  const conflicts = parts.filter(part => part.verdict === "contradicted");
  const verdict = supported.length ? "partially_supported" : conflicts.length ? "contradicted" : "insufficient_evidence";
  const labels = { supported: "有证据支持", contradicted: "与证据矛盾", insufficient_evidence: "证据不足", partially_supported: "部分支持" };
  const explained = definesOneSubject ? [detail] : parts;
  const explanationEntries = explained.length === 1 ? [explained[0].explanation] : explained.map(part => `【${labels[part.verdict]}】${part.explanation}`);
  const explanation = joinBoundedExplanations(explanationEntries, "\n", MAX_EXPLANATION_CHARS);
  // Only direct conflicts may supply citations for the subsequent contradiction-scope check.
  const relevant = verdict === "contradicted" ? conflicts : parts;
  const citations = selectBalancedCitations(relevant).map(({ sourceId, chunkId, quote }) => ({ sourceId, chunkId, quote }));
  const checked = validateJudgment({ verdict, explanation, citations }, chunks);
  if (verdict !== "partially_supported") return checked;
  // Keep only verbatim spans validated above. Never infer links from generated prose or proximity.
  const mapped: ReviewedPart[] = [];
  for (const part of parts) {
    if (part.verdict === "partially_supported") return checked;
    const citationIndexes = checked.citations.flatMap((c, i) => part.citations.some(original =>
      c.sourceId === original.sourceId && c.start <= original.start && c.end >= original.end &&
      c.quote.slice(original.start - c.start, original.end - c.start) === original.quote
    ) ? [i] : []);
    // A capped aggregate may omit a part's only quote. In that case retain the original report.
    if (!citationIndexes.length && part.verdict !== "insufficient_evidence") return checked;
    mapped.push({ start: part.start, end: part.end, verdict: part.verdict, reason: part.explanation, citationIndexes });
  }
  return { ...checked, parts: mapped };
}

export function completionArguments(
  value: unknown,
  toolName = "judge_claim",
  options: { allowCompatToolCall?: boolean } = {},
): unknown {
  if (!record(value) || !Array.isArray(value.choices) || value.choices.length !== 1 || !record(value.choices[0])) throw invalid("tool_envelope");
  const choice = value.choices[0];
  const allowCompat = Boolean(options.allowCompatToolCall);
  const validFinish = choice.finish_reason === "tool_calls" ||
    (allowCompat && choice.finish_reason === "stop" && record(choice.message) && Array.isArray(choice.message.tool_calls) && choice.message.tool_calls.length === 1);
  if (!validFinish || !record(choice.message) || choice.message.role !== "assistant" || !Array.isArray(choice.message.tool_calls) || choice.message.tool_calls.length !== 1) throw invalid("tool_envelope");
  const call = choice.message.tool_calls[0];
  if (!record(call) || call.type !== "function") throw invalid("tool_envelope");
  const validId = allowCompat
    ? call.id === undefined || typeof call.id === "string"
    : typeof call.id === "string" && call.id.length > 0;
  if (!validId || !record(call.function) || call.function.name !== toolName || typeof call.function.arguments !== "string" || call.function.arguments.length > 24_000) throw invalid("tool_envelope");
  let args: unknown;
  try { args = JSON.parse(call.function.arguments); } catch { throw invalid("argument_json"); }
  // Some complete calls use {"call": {…}} as their sole argument envelope. Unwrap only
  // this one object, after the API tool name is verified. The ordinary schema still applies.
  if (record(args) && Object.keys(args).length === 1 && record(args.call)) return args.call;
  return cleanToolArguments(args, toolName);
}
