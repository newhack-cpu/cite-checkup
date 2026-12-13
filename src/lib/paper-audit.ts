// 整篇论文双维联合审计（书目真实性 + 正文论断有据性）的纯逻辑模块：
// 1. 段落行内引注切片（供“红笔批注视图”在论文正文中直接渲染可点击彩色印章标号）；
// 2. 自动筛选高优先级待核查论断句（供“一键联合审计”编排）；
// 3. 生成可打印的双维联合审计报告（Markdown → reportHtml）。
import { CLAIM_LABELS, claimScopeLabel } from "./claim-report";
import type { CitationContext, ClaimResult } from "./claims/types";
import { citationScopeForRef, splitManuscriptParagraphs, type InTextCitation } from "./documents/in-text";
import { auditManuscriptConsistency, type ManuscriptConsistencyReport } from "./documents/manuscript-consistency";
import { localTime } from "./report-html";
import { VERDICT_META } from "./verdict-meta";
import { printedReferenceNumber } from "./verify/extract";
import type { ParsedRef, RefResult, Verdict } from "./verify/types";

interface CitationGroup {
  key: string;
  citation: InTextCitation;
  claim: string;
  markers: string[];
  refIndices: number[];
  scope: "clause" | "sentence";
}

export interface AuditCandidate extends CitationGroup {
  doi: string;
  refIndex: number;
  context?: CitationContext;
}

export interface AuditedClaim {
  result: ClaimResult;
  doi: string;
  refIndex: number;
}

export function referenceLabel(ref: ParsedRef): string {
  const number = printedReferenceNumber(ref);
  return number === undefined ? `第 ${ref.index} 条` : `[${number}]`;
}

/** Co-citations for the same assertion share one automatic check; distinct assertions keep independent results. */
export function citationAuditGroups(citation: InTextCitation): CitationGroup[] {
  const whole = { key: citation.id, citation, claim: citation.cleanClaim, scope: "sentence" as const, markers: citation.markers, refIndices: citation.refIndices };
  if (!citation.markerRefIndices || citation.markers.length < 2) return [whole];
  const groups = new Map<string, CitationGroup>();
  for (const marker of citation.markers) {
    const refs = citation.markerRefIndices[marker];
    if (!refs?.length) return [whole];
    const { claim, scope } = citationScopeForRef(citation, refs[0], marker);
    const key = scope === "clause" ? `${citation.id}:${claim}` : citation.id;
    const group = groups.get(key);
    if (group) {
      group.markers.push(marker);
      group.refIndices = [...new Set([...group.refIndices, ...refs])];
    } else groups.set(key, { key, citation, claim, scope, markers: [marker], refIndices: [...refs] });
  }
  return groups.size ? [...groups.values()] : [whole];
}

export function citingContext(citation: InTextCitation, ref: ParsedRef, marker?: string): CitationContext | undefined {
  const actual = marker ?? citation.markers.find((m) => citation.markerRefIndices?.[m]?.includes(ref.index));
  if (actual && citation.sentence.includes(actual)) return { sentence: citation.sentence, marker: actual, reference: referenceLabel(ref) };
}

export type InlineSegment =
  | { kind: "text"; text: string }
  | { kind: "citation"; text: string; citationId: string; refIndices: number[] };

const QUANT_CUE = /(?:\d+(?:\.\d+)?\s*%|[一二三四五六七八九十]+成|一半|显著|提高|下降|高于|低于|超过|倍|因果|证明|导致|首次|唯一|\b(?:percent|doubled|increased|decreased|outperformed|significantly)\b)/i;

/**
 * 返回可安全带入“论断证据核查”的 DOI：
 * - 尚未体检时暂允许引文自带 DOI；
 * - 确认匹配同一篇文献（matchStatus === "confirmed"）时使用数据库确认的 match.doi；
 * - 若已确认查无此文、仅为未确认相近候选、或 DOI 字段不符/错指他文，则禁止自动带入该 DOI。
 */
export function trustedClaimDoi(ref: ParsedRef | undefined, result: RefResult | undefined): string | undefined {
  if (!ref) return undefined;
  if (!result) return ref.doi;
  if (result.index !== ref.index || result.raw !== ref.raw || result.matchStatus === "candidate") return undefined;
  if (["not_found", "near_match", "unverifiable", "error"].includes(result.verdict)) return undefined;
  const doiCheck = result.fields.find((f) => f.field === "doi");
  if (result.matchStatus === "confirmed") {
    const registered = result.match?.doi;
    if (doiCheck?.status === "mismatch" && registered?.toLowerCase() === (doiCheck.cited || ref.doi)?.toLowerCase()) return undefined;
    return registered;
  }
  if (doiCheck?.status === "mismatch" || result.verdict === "mismatch") return undefined;
  return result.match?.doi || ref.doi;
}

/**
 * 为“一键联合审计”挑选最值得优先核查的若干条正文含引注论断：
 * 要求关联文献存在可信 DOI 且未被判为“疑似不存在”或 DOI 错指他文，优先含具体数值/强断言及已核实文献。
 */
export function selectAuditClaims(
  citations: InTextCitation[],
  refs: ParsedRef[],
  results: Map<number, RefResult>,
  limit = 3,
  audits?: ReadonlyMap<string, AuditedClaim>,
): AuditCandidate[] {
  const refMap = new Map(refs.map((r) => [r.index, r]));
  const scored: { candidate: AuditCandidate; score: number; order: number; retry: boolean }[] = [];

  citations.flatMap(citationAuditGroups).forEach((group, order) => {
    const candidates = group.refIndices
      .map((idx) => {
        const ref = refMap.get(idx);
        const res = results.get(idx);
        const doi = res && trustedClaimDoi(ref, res);
        return { idx, ref, res, doi };
      })
      .filter((item): item is { idx: number; ref: ParsedRef; res: RefResult; doi: string } =>
        Boolean(item.ref && item.res && item.doi),
      );
    if (!candidates.length) return;
    const previous = audits?.get(group.key);
    const sameSource = previous?.result.claim === group.claim &&
      candidates.some((c) => c.idx === previous.refIndex && c.doi.toLowerCase() === previous.doi.toLowerCase());
    if (sameSource && previous?.result.status === "complete") return;
    // 优先选已核实且有 DOI 的关联文献
    const best = candidates.find((c) => c.res?.verdict === "verified") ?? candidates[0];
    let score = 0;
    if (QUANT_CUE.test(group.claim)) score += 3;
    if (best.res?.verdict === "verified") score += 2;
    if (group.refIndices.length === 1) score += 1;
    const marker = group.markers.find((m) => group.citation.markerRefIndices?.[m]?.includes(best.idx));
    const context = group.scope === "clause" ? citingContext(group.citation, best.ref, marker) : undefined;
    scored.push({ candidate: { ...group, doi: best.doi, refIndex: best.idx, context }, score, order, retry: sameSource === true });
  });

  return scored
    .sort((a, b) => Number(a.retry) - Number(b.retry) || b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

/**
 * 将论文正文按段落切分，并把段落中与已识别引注句匹配的标记（如 [1]、[4]、（周志华，2016））
 * 拆成行内可交互片段，保留原始段落排版与顺序。
 */
export function splitAnnotatedParagraphs(
  bodyText: string,
  citations: InTextCitation[],
): { paragraphIndex: number; text: string; segments: InlineSegment[]; citationIds: string[] }[] {
  const paragraphs = splitManuscriptParagraphs(bodyText);

  return paragraphs.map((para, paragraphIndex) => {
    const paraCites = citations.filter((c) => c.paragraphIndex === paragraphIndex);
    if (!paraCites.length) {
      return { paragraphIndex, text: para, segments: [{ kind: "text", text: para }], citationIds: [] };
    }

    // 在段落中定位每个引注句及其引注标记，按起始位置排序且不重叠
    const hits: { start: number; end: number; text: string; citationId: string; refIndices: number[] }[] = [];
    let sentenceCursor = 0;
    for (const cite of paraCites) {
      const sentence = cite.sentence.replace(/…$/, "");
      const sentenceStart = para.indexOf(sentence, sentenceCursor);
      if (sentenceStart < 0) continue;
      sentenceCursor = sentenceStart + sentence.length;
      // 按标记长度降序匹配，防止同句前方的 "[1]" 误抢占 "[1]-[3]" 内部子串
      const sortedMarkers = [...cite.markers].sort((a, b) => b.length - a.length);
      for (const marker of sortedMarkers) {
        if (!marker) continue;
        for (let offset = sentence.indexOf(marker); offset >= 0; offset = sentence.indexOf(marker, offset + marker.length)) {
          const at = sentenceStart + offset;
          const end = at + marker.length;
          if (hits.some((hit) => end > hit.start && at < hit.end)) continue;
          hits.push({ start: at, end, text: marker, citationId: cite.id, refIndices: cite.markerRefIndices?.[marker] ?? cite.refIndices });
        }
      }
    }
    hits.sort((a, b) => a.start - b.start);

    const segments: InlineSegment[] = [];
    let cursor = 0;
    for (const hit of hits) {
      if (hit.start > cursor) segments.push({ kind: "text", text: para.slice(cursor, hit.start) });
      segments.push({ kind: "citation", text: hit.text, citationId: hit.citationId, refIndices: hit.refIndices });
      cursor = hit.end;
    }
    if (cursor < para.length) segments.push({ kind: "text", text: para.slice(cursor) });

    return {
      paragraphIndex,
      text: para,
      segments,
      citationIds: paraCites.map((c) => c.id),
    };
  });
}

const safe = (s: string) => s.replace(/\r?\n/g, " ").replace(/[\\`*_{}[\]<>#|]/g, "\\$&");

/** 构造安全的原始 DOI 链接：保留 `_` 等合法 URL 字符（不转义为 `\_`），仅对空白与危险字符做百分号编码且不重复编码已有的 `%XX`。 */
function safeDoiUrl(doi: string): string {
  const clean = doi.trim().replace(/\s+/g, "");
  const encoded = clean.replace(/%(?![0-9a-fA-F]{2})|[^A-Za-z0-9\-._~:/?#@!$&()*+,;=%]/g, (ch) =>
    encodeURIComponent(ch),
  );
  return `https://doi.org/${encoded}`;
}

export interface PaperAuditReportInput {
  title: string;
  body?: string;
  refs: ParsedRef[];
  results: Map<number, RefResult>;
  citations: InTextCitation[];
  claimAudits: Map<string, AuditedClaim>;
  agentConfirmedCount?: number;
  consistency?: ManuscriptConsistencyReport;
  totalImportedRefs?: number;
}

/** 生成整篇论文双维联合审计报告（参考文献真实性 + 正文论断有据性 + 双向交叉体检） */
export function buildPaperAuditReport({
  title,
  body,
  refs,
  results,
  citations,
  claimAudits,
  agentConfirmedCount = 0,
  consistency,
  totalImportedRefs,
}: PaperAuditReportInput): string {
  const counts: Record<Verdict, number> = {
    verified: 0, mismatch: 0, near_match: 0, not_found: 0, retracted: 0, concern: 0, unverifiable: 0, error: 0,
  };
  for (const ref of refs) {
    const r = results.get(ref.index);
    if (r) counts[r.verdict]++;
  }
  const attentionCount = counts.mismatch + counts.not_found + counts.retracted + counts.concern + counts.near_match;

  const refMap = new Map(refs.map((ref) => [ref.index, ref]));
  const pending = selectAuditClaims(citations, refs, results, Infinity, claimAudits);
  const pendingIds = new Set(pending.map((c) => c.key));
  const groups = citations.flatMap(citationAuditGroups);
  const completedClaims = groups.flatMap((group) => {
    const result = claimAudits.get(group.key)?.result;
    return result?.status === "complete" && result.verdict ? [result] : [];
  });
  const needsSource = groups.length - completedClaims.length - pending.length;
  const unit = groups.some((g) => g.scope === "clause") ? "项" : "句";
  const checkedRefs = Object.values(counts).reduce((sum, n) => sum + n, 0) - counts.error;
  const claimCounts = {
    supported: completedClaims.filter((c) => c.verdict === "supported").length,
    partially_supported: completedClaims.filter((c) => c.verdict === "partially_supported").length,
    contradicted: completedClaims.filter((c) => c.verdict === "contradicted").length,
    insufficient_evidence: completedClaims.filter((c) => c.verdict === "insufficient_evidence").length,
  };

  const consistencyReport = consistency ?? auditManuscriptConsistency(
    body ?? citations.map((c) => c.sentence).join("\n"),
    citations,
    refs,
    totalImportedRefs !== undefined ? { totalImportedRefs } : undefined,
  );

  const lines: string[] = [
    `# 论文引用双维联合审计报告`,
    "",
    `论文标题 / 来源：${safe(title)}`,
    `生成时间：${localTime()}`,
    "",
    "## 一、双维诊断总览",
    "",
    `- **参考文献书目核验**：共 ${refs.length} 条，已返回判断 ${checkedRefs} 条，未完成 ${refs.length - checkedRefs} 条。已核实 ${counts.verified} 条，需重点处理 ${attentionCount} 条（信息有误 ${counts.mismatch}、疑似不存在 ${counts.not_found}、已撤稿 ${counts.retracted}、关注声明 ${counts.concern}、相近候选 ${counts.near_match}），待人工 ${counts.unverifiable} 条。`,
    ...(agentConfirmedCount > 0 ? [`- **AI 检索 Agent 补查**：自动补查并经规则确认 ${agentConfirmedCount} 条文献。`] : []),
    `- **正文引注关联**：自动提取 ${citations.length} 句含引注正文，共 ${groups.length} 项待核论断，已完成论断证据核查 ${completedClaims.length} ${unit}（证据支持 ${claimCounts.supported}、部分支持 ${claimCounts.partially_supported}、与证据矛盾 ${claimCounts.contradicted}、证据不足 ${claimCounts.insufficient_evidence}）。`,
    consistencyReport.consistent
      ? "- **正文与文末双向交叉体检**：正文与文末双向一致（未检出正文漏列、文末未引用、顺序编码乱序或重复著录）。"
      : `- **正文与文末双向交叉体检**：检出 ${consistencyReport.totalIssues} 项结构一致性问题（正文漏列 ${consistencyReport.orphanInText.length}、文末未引用 ${consistencyReport.uncitedBibliography.length}、顺序乱序 ${consistencyReport.outOfOrder.length}、疑似重复著录 ${consistencyReport.duplicateRefs.length}）。`,
    `- **后续复核**：${pending.length} ${unit}可继续自动核查，${needsSource} ${unit}需先核验书目或补充原文。每项判断只覆盖列出的论断和实际核查来源。`,
    "",
    "## 二、正文引注与论断核查明细",
    "",
  ];

  for (const cite of citations) {
    const badges = cite.refIndices
      .map((idx) => {
        const res = results.get(idx);
        const ref = refMap.get(idx);
        return `${ref ? referenceLabel(ref) : "未定位"} ${res ? VERDICT_META[res.verdict].label : "未核验"}`;
      })
      .join("；");
    lines.push(`### ${safe(cite.markers.join(" "))} · ${badges}`, "", `> ${safe(cite.sentence)}`, "");
    for (const group of citationAuditGroups(cite)) {
      if (group.scope === "clause") lines.push(`- **引注对应分句**（${safe(group.markers.join(" "))}）：${safe(group.claim)}`);
      const checked = claimAudits.get(group.key);
      if (checked) {
        const audit = checked.result;
        const ref = refMap.get(checked.refIndex);
        lines.push(`- **本句核查来源**：${ref ? referenceLabel(ref) : ""} ${safeDoiUrl(checked.doi)}`);
        const verdictText = audit.status === "complete" && audit.verdict ? CLAIM_LABELS[audit.verdict] : "未完成";
        lines.push(`- **论断证据核查**：${verdictText}（范围：${claimScopeLabel(audit)}）`);
        lines.push(`- **核查说明**：${safe(audit.explanation)}`);
        if (audit.parts) for (const part of audit.parts) {
          const links = part.citationIndexes.map(i => `引句 ${i + 1}`).join("、");
          lines.push(`- **${CLAIM_LABELS[part.verdict]}** ${safe(audit.claim.slice(part.start, part.end))}（${links || "暂无直接引句"}）`);
        }
        for (const [i, q] of audit.citations.slice(0, audit.parts ? 8 : 2).entries()) {
          lines.push(`- **原文引句** ${i + 1}（${safe(q.chunkId)}，位置 ${q.start + 1}–${q.end}）：“${safe(q.quote)}”`);
        }
        lines.push("");
      } else {
        lines.push(pendingIds.has(group.key) ? "- **待核查**：可在工作台继续下一批。" : "- **待补来源**：先核验关联书目，或在论断核查台提供这篇文献的原文。", "");
      }
    }
  }

  lines.push("## 三、需重点处理的参考文献条目", "");
  const problems = refs
    .map((r) => ({ ref: r, res: results.get(r.index) }))
    .filter((item): item is { ref: ParsedRef; res: RefResult } =>
      Boolean(item.res) && ["mismatch", "not_found", "retracted", "concern", "near_match"].includes(item.res!.verdict),
    );
  if (!problems.length) {
    lines.push("已返回的书目判断中没有标为重点异常的条目。", "");
  } else {
    for (const { ref, res } of problems) {
      lines.push(`- **${referenceLabel(ref)} ${VERDICT_META[res.verdict].label}**：${safe(ref.raw)}`);
      lines.push(`  - 结论：${safe(res.summary)}`);
      for (const issue of res.issues) lines.push(`  - 问题：${safe(issue)}`);
      if (res.suggestion) lines.push(`  - 规范参考写法：${safe(res.suggestion)}`);
    }
    lines.push("");
  }

  lines.push("## 四、正文与文末双向交叉体检", "");
  if (consistencyReport.partialBatch) {
    lines.push("注：当前仅核验整篇原稿参考文献的其中一批，以下双向交叉体检结果仅覆盖本批次条目（其他批次编号不计作漏列）。", "");
  }
  if (consistencyReport.consistent) {
    lines.push("正文引注与文末参考文献双向一致，未检出漏列、未引用、首次出现顺序乱序或重复著录。", "");
  } else {
    if (consistencyReport.orphanInText.length > 0) {
      lines.push("### 孤立正文引注（正文引用但文末漏列）", "");
      for (const item of consistencyReport.orphanInText) {
        lines.push(`- **[${item.citedNumber}]**（正文原标 ${safe(item.marker)}，出现 ${item.occurrences} 次）：${safe(item.excerpt)}`);
      }
      lines.push("");
    }
    if (consistencyReport.uncitedBibliography.length > 0) {
      lines.push("### 文末未引用条目（参考文献列了但正文从未引用）", "");
      for (const item of consistencyReport.uncitedBibliography) {
        lines.push(`- **${item.label}**：${safe(item.preview)}`);
      }
      lines.push("");
    }
    if (consistencyReport.outOfOrder.length > 0) {
      lines.push("### 首次出现顺序乱序（GB/T 7714 顺序编码违例）", "");
      for (const item of consistencyReport.outOfOrder) {
        lines.push(`- **[${item.citedNumber}]** 首次出现晚于 **[${item.precededByNumber}]**（${safe(item.marker)}）：${safe(item.excerpt)}`);
      }
      lines.push("");
    }
    if (consistencyReport.duplicateRefs.length > 0) {
      lines.push("### 疑似重复著录", "");
      for (const item of consistencyReport.duplicateRefs) {
        const reason = item.reason === "same_doi"
          ? `同 DOI：${safe(item.doi ?? "")}`
          : item.similarity === 1
            ? "归一化题名完全一致"
            : `归一化题名相似度 ${Math.round((item.similarity ?? 0) * 100)}%`;
        lines.push(`- **${item.firstLabel} ↔ ${item.secondLabel}**（${reason}）：${safe(item.titlePreview)}`);
      }
      lines.push("");
    }
  }

  lines.push("注：本报告整合了确定性书目核验与受约束 AI 证据分析，所有“待人工”“相近候选”及论断核查结论均需作者与指导教师人工复核。", "");
  return lines.join("\n");
}
