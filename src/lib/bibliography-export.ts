// 参考文献体检汇总可视化指标与多格式批量导出（GB/T 7714 / APA / BibTeX / RIS）纯逻辑模块。
// 与 report.ts / bibtex.ts 共享同一条红线：只对数据库确认是同一篇且字段完整的记录执行重写或结构化导出；
// 相近候选、查无此文、待人工或记录不全的条目明确标注为人工复核，绝不猜测替写。
import { ATTENTION_VERDICTS } from "./report-constants";
import { localDate } from "./report-html";
import { buildStandardList, rewritableRecord, standardEntries, type CitationStyle } from "./report";
import { healthScore, VERDICT_META, VERDICT_ORDER } from "./verdict-meta";
import { printedReferenceNumber } from "./verify/extract";
import type { Author, ParsedRef, RefResult, Verdict, WorkRecord } from "./verify/types";

export { ATTENTION_VERDICTS };

export type ScoreTone = "jade" | "amber" | "seal" | "slate";

export interface IntegritySegment {
  verdict: Verdict;
  label: string;
  stamp: string;
  color: string;
  count: number;
  ratio: number;
  percent: number;
}

export interface ExportBreakdown {
  /** 已核实且按数据库规范重写的条目数 */
  verifiedRewritable: number;
  /** 原引文信息有误，但已确认同一篇并可按数据库自动修正的条目数 */
  autoFixable: number;
  /** 已撤稿或关注声明（虽可按库格式化，但强烈提示替换/审慎核查） */
  flaggedRewritable: number;
  /** 保留原文并附人工复核标注的条目数 */
  manualReview: number;
  /** 可导出到 BibTeX / RIS 的数据库确认条目总数 */
  rewritableTotal: number;
}

export interface IntegritySummary {
  total: number;
  done: number;
  finished: boolean;
  counts: Partial<Record<Verdict, number>>;
  flagged: number;
  nearMatch: number;
  verified: number;
  unverifiable: number;
  pendingCount: number;
  score: number | undefined;
  scoreTone: ScoreTone;
  gradeLabel: string;
  segments: IntegritySegment[];
  exportBreakdown: ExportBreakdown;
}

export function buildIntegritySummary(
  refs: ParsedRef[],
  results: Map<number, RefResult>,
  complete: boolean,
): IntegritySummary {
  const counts: Partial<Record<Verdict, number>> = {};
  let verifiedRewritable = 0;
  let autoFixable = 0;
  let flaggedRewritable = 0;
  let manualReview = 0;

  for (const ref of refs) {
    const r = results.get(ref.index);
    if (r) counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
    const rec = rewritableRecord(r);
    if (r && rec) {
      if (r.verdict === "verified") verifiedRewritable++;
      else if (r.verdict === "mismatch") autoFixable++;
      else flaggedRewritable++;
    } else {
      manualReview++;
    }
  }

  const total = refs.length;
  const done = results.size;
  const finished = complete && done === total && !counts.error;
  const flagged = ATTENTION_VERDICTS.reduce((sum, v) => sum + (counts[v] ?? 0), 0);
  const nearMatch = counts.near_match ?? 0;
  const verified = counts.verified ?? 0;
  const unverifiable = counts.unverifiable ?? 0;
  const pendingCount = Math.max(0, total - done);
  const score = healthScore(counts);

  let scoreTone: ScoreTone = "slate";
  if (score !== undefined) {
    if ((counts.retracted ?? 0) > 0 || (counts.not_found ?? 0) > 0 || score < 60) {
      scoreTone = "seal";
    } else if (score < 85 || (counts.mismatch ?? 0) > 0 || (counts.concern ?? 0) > 0) {
      scoreTone = "amber";
    } else {
      scoreTone = "jade";
    }
  }

  let gradeLabel = "等待核验结果";
  if (done > 0 && (!complete || done < total)) {
    gradeLabel = "核查实时推进中";
  } else if (done > 0) {
    if ((counts.retracted ?? 0) > 0) gradeLabel = "含已撤稿文献 · 须优先替换";
    else if ((counts.not_found ?? 0) > 0) gradeLabel = "含疑似不存在文献 · 须核实";
    else if ((counts.mismatch ?? 0) > 0 || (counts.concern ?? 0) > 0) gradeLabel = "存在字段偏差 · 可一键修正";
    else if (score === 100 && nearMatch === 0) gradeLabel = "可核验条目全部一致";
    else if (nearMatch > 0) gradeLabel = "含相近候选 · 待人工复核";
    else gradeLabel = "以待人工核验条目为主";
  }

  const segments: IntegritySegment[] = [];
  if (total > 0) {
    for (const verdict of VERDICT_ORDER) {
      const count = counts[verdict] ?? 0;
      if (!count) continue;
      segments.push({
        verdict,
        label: VERDICT_META[verdict].label,
        stamp: VERDICT_META[verdict].stamp,
        color: VERDICT_META[verdict].color,
        count,
        ratio: count / total,
        percent: Math.round((count * 100) / total),
      });
    }
  }

  return {
    total,
    done,
    finished,
    counts,
    flagged,
    nearMatch,
    verified,
    unverifiable,
    pendingCount,
    score,
    scoreTone,
    gradeLabel,
    segments,
    exportBreakdown: {
      verifiedRewritable,
      autoFixable,
      flaggedRewritable,
      manualReview,
      rewritableTotal: verifiedRewritable + autoFixable + flaggedRewritable,
    },
  };
}

/** 构造可供下载的规范参考文献纯文本文件（含清晰统计头与待人工核对标注） */
export function buildCorrectedTextFile(
  refs: ParsedRef[],
  results: Map<number, RefResult>,
  style: CitationStyle,
  date = localDate(),
): string {
  const entries = standardEntries(refs, results, style);
  const summary = buildIntegritySummary(refs, results, true);
  const styleLabel = style === "gbt" ? "GB/T 7714" : "APA 第 7 版";
  const { rewritableTotal, autoFixable, manualReview } = summary.exportBreakdown;
  const header = [
    `引用体检 · 已修正规范参考文献（${styleLabel} · ${date}）`,
    `共 ${entries.length} 条：数据库规范重写 ${rewritableTotal} 条（其中自动修正误写 ${autoFixable} 条），保留原文并标注待人工复核 ${manualReview} 条。`,
    "说明：带有【…】标注的条目需要作者人工核实、确认同一篇或替换后再正式提交。",
  ].join("\n");
  const body = buildStandardList(refs, results, style);
  return `${header}\n\n${body}\n`;
}

const isCjk = (s: string) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(s);
const cleanRis = (s: string) => s.replace(/\s+/g, " ").trim();

function risAuthor(a: Author): string {
  if (isCjk(a.family) || !a.given) {
    return cleanRis(a.family + (a.given && isCjk(a.family) ? a.given : ""));
  }
  return `${cleanRis(a.family)}, ${cleanRis(a.given)}`;
}

function risType(rec: WorkRecord): { ty: string; venueTag: string } {
  switch (rec.type) {
    case "proceedings-article":
    case "paper-conference":
    case "conference-paper":
      return { ty: "CONF", venueTag: "T2" };
    case "book":
    case "monograph":
    case "edited-book":
      return { ty: "BOOK", venueTag: "PB" };
    case "book-chapter":
      return { ty: "CHAP", venueTag: "T2" };
    case "dissertation":
      return { ty: "THES", venueTag: "PB" };
    case "posted-content":
    case "preprint":
      return { ty: "GEN", venueTag: "T2" };
    default:
      return { ty: "JOUR", venueTag: "JO" };
  }
}

function splitPages(pages: string): { sp: string; ep?: string } {
  const cleaned = cleanRis(pages);
  const parts = cleaned.split(/\s*[-–—]+\s*/).filter(Boolean);
  if (parts.length >= 2) return { sp: parts[0], ep: parts[parts.length - 1] };
  return { sp: cleaned };
}

export interface RisExport {
  text: string;
  exported: number;
  skipped: number[];
  skippedLabels: string[];
}

/**
 * 导出标准 RIS 文件（兼容 EndNote / Zotero / NoteExpress / Mendeley）：
 * 仅导出数据库确认是同一篇的条目，避免污染文献管理库；未确认条目在返回值中列出序号供界面提示。
 */
export function buildRis(refs: ParsedRef[], results: Map<number, RefResult>): RisExport {
  const records: string[] = [];
  const skippedRefs: ParsedRef[] = [];

  for (const ref of refs) {
    const r = results.get(ref.index);
    const rec = rewritableRecord(r);
    if (!r || !rec) {
      skippedRefs.push(ref);
      continue;
    }

    const { ty, venueTag } = risType(rec);
    const title = cleanRis(rec.subtitle ? `${rec.title}: ${rec.subtitle}` : rec.title);
    const lines: string[] = [`TY  - ${ty}`];
    if (title) lines.push(`TI  - ${title}`);
    for (const a of rec.authors) {
      const formatted = risAuthor(a);
      if (formatted) lines.push(`AU  - ${formatted}`);
    }
    if (rec.year) lines.push(`PY  - ${rec.year}`);
    if (rec.venue) lines.push(`${venueTag}  - ${cleanRis(rec.venue)}`);
    if (rec.volume) lines.push(`VL  - ${cleanRis(rec.volume)}`);
    if (rec.issue) lines.push(`IS  - ${cleanRis(rec.issue)}`);
    if (rec.pages) {
      const { sp, ep } = splitPages(rec.pages);
      if (sp) lines.push(`SP  - ${sp}`);
      if (ep) lines.push(`EP  - ${ep}`);
    }
    if (rec.doi) lines.push(`DO  - ${cleanRis(rec.doi)}`);
    else if (rec.url) lines.push(`UR  - ${cleanRis(rec.url)}`);

    if (r.verdict === "retracted") lines.push("N1  - 已撤稿 / 撤回，建议删除或替换");
    else if (r.verdict === "concern") lines.push("N1  - 期刊发布关注声明，请审慎核查");
    else if (r.verdict === "mismatch") lines.push("N1  - 已由引用体检依据数据库核验修正");

    lines.push("ER  - ");
    records.push(lines.join("\r\n"));
  }

  const skipped = skippedRefs.map((ref) => ref.index);
  const usePositions = skippedRefs.every((ref) => (printedReferenceNumber(ref) ?? ref.index) === ref.index);
  const skippedLabels = skippedRefs.map((ref) => {
    if (usePositions) return `[${ref.index}]`;
    const num = printedReferenceNumber(ref);
    return num === undefined ? `第 ${ref.index} 条` : `[${num}]`;
  });

  return {
    text: records.length ? `${records.join("\r\n\r\n")}\r\n` : "",
    exported: records.length,
    skipped,
    skippedLabels,
  };
}
