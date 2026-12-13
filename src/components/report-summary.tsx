"use client";

import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { buildCorrectedTextFile, buildIntegritySummary, buildRis, type IntegritySummary, type ScoreTone } from "@/lib/bibliography-export";
import { buildBibtex } from "@/lib/bibtex";
import { inkDrop, scrollBehavior, useCountUp, useGlide } from "@/lib/motion";
import { buildReportMarkdown, buildStandardList, standardEntries, type CitationStyle } from "@/lib/report";
import { ATTENTION_VERDICTS, type Filter } from "@/lib/report-constants";
import { localDate, reportHtml, saveFile } from "@/lib/report-html";
import { VERDICT_META, VERDICT_ORDER } from "@/lib/verdict-meta";
import type { ParsedRef, RefResult, Verdict } from "@/lib/verify/types";
import { TrialRecord } from "./trial-record";
import { IconCheck, IconCopy, IconDownload, IconList } from "./icons";

export type { Filter };
/** 需要处理：确认有问题的条目。相近候选没有确认哪里写错，不算在内，单独提示人工核对 */
export const ATTENTION: Verdict[] = ATTENTION_VERDICTS;

const ghost =
  "ink inline-flex h-9 items-center gap-1.5 rounded-full border border-rule bg-card px-3.5 text-[13.5px] text-ink transition hover:border-ink/30 hover:bg-paper/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal disabled:cursor-not-allowed disabled:opacity-40";

const primaryAction =
  "ink inline-flex h-9 items-center gap-1.5 rounded-full border border-seal/45 bg-seal/[0.06] px-3.5 text-[13.5px] font-semibold text-seal transition hover:border-seal hover:bg-seal hover:text-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal disabled:cursor-not-allowed disabled:border-rule disabled:bg-card disabled:text-ink-faint disabled:opacity-45";

const TONE_COLOR: Record<ScoreTone, string> = {
  jade: "var(--color-jade)",
  amber: "var(--color-amber)",
  seal: "var(--color-seal)",
  slate: "var(--color-slate)",
};

/** 宣纸印章风引用健康度环形仪表（纯内联 SVG，零图表库依赖） */
function IntegrityRing({ summary, running }: { summary: IntegritySummary; running: boolean }) {
  const radius = 30;
  const circumference = 2 * Math.PI * radius;
  const hasScore = summary.score !== undefined;
  const progressRatio = hasScore
    ? summary.score! / 100
    : summary.total > 0
      ? summary.done / summary.total
      : 0;
  const shownScore = useCountUp(hasScore ? summary.score! : 0);
  const offset = circumference * (1 - Math.max(0, Math.min(1, progressRatio)));
  const strokeColor = hasScore ? TONE_COLOR[summary.scoreTone] : "var(--color-slate)";
  const formulaHint = hasScore
    ? `引用健康度 ${summary.score} 分 = (已核实 + 0.5 × 信息有误) ÷ 可核验已判定条数；相近候选、待人工与出错不计入分母`
    : "当前以待人工或相近候选为主，暂不计算健康度分值";

  return (
    <div
      className="relative flex size-[76px] shrink-0 items-center justify-center"
      title={formulaHint}
      role="img"
      aria-label={hasScore ? `引用健康度 ${summary.score} 分` : running ? `核查进度 ${summary.done} / ${summary.total}` : "引用健康度待人工复核"}
    >
      <svg viewBox="0 0 80 80" className="size-full overflow-visible" aria-hidden>
        <circle cx="40" cy="40" r="37" fill="none" stroke="var(--color-rule)" strokeWidth="1" strokeDasharray="2 3" opacity="0.85" />
        <circle cx="40" cy="40" r={radius} fill="none" stroke="var(--color-paper-deep)" strokeWidth="6" />
        <circle
          cx="40"
          cy="40"
          r={radius}
          fill="none"
          stroke={strokeColor}
          strokeWidth="6"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform="rotate(-90 40 40)"
          className="transition-[stroke-dashoffset,stroke] duration-700 ease-expo"
        />
      </svg>
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center leading-none">
        {hasScore ? (
          <>
            <span className="font-serif text-[21px] font-bold tabular" style={{ color: strokeColor }}>
              {shownScore}
            </span>
            <span className="mt-0.5 text-[10px] tracking-[0.06em] text-ink-faint">健康度</span>
          </>
        ) : (
          <>
            <span className="font-serif text-[18px] font-bold tabular text-ink-faint">
              {running && summary.total > 0 ? `${Math.round((summary.done * 100) / summary.total)}%` : "—"}
            </span>
            <span className="mt-0.5 text-[10px] tracking-[0.06em] text-ink-faint">{running ? "进度" : "待复核"}</span>
          </>
        )}
      </div>
    </div>
  );
}

/** 结论占比内联 SVG 分段条（支持进行中斜纹与逐段悬停提示） */
function IntegritySvgBar({ summary }: { summary: IntegritySummary }) {
  const hatchId = useId();
  const width = 1000;
  const height = 12;
  const gap = summary.segments.length + (summary.pendingCount > 0 ? 1 : 0) > 1 ? 4 : 0;

  const { rects, endX } = summary.segments.reduce<{
    rects: { key: Verdict; x: number; w: number; color: string; title: string }[];
    endX: number;
  }>(
    (acc, seg) => {
      const rawW = seg.ratio * width;
      const x = acc.endX;
      return {
        rects: [
          ...acc.rects,
          {
            key: seg.verdict,
            x,
            w: Math.max(6, rawW - gap),
            color: seg.color,
            title: `${seg.label} ${seg.count} 条（${seg.percent}%）`,
          },
        ],
        endX: x + rawW,
      };
    },
    { rects: [], endX: 0 },
  );

  const pendingW = summary.pendingCount > 0 ? Math.max(0, width - endX) : 0;
  const ariaSummary = summary.segments.length
    ? `引用体检结论分布：共 ${summary.total} 条，${summary.segments.map((s) => `${s.label} ${s.count} 条`).join("、")}${summary.pendingCount > 0 ? `，另有 ${summary.pendingCount} 条核查中` : ""}`
    : `引用体检进度：已完成 ${summary.done} / ${summary.total} 条`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={ariaSummary}
      className="h-3 w-full overflow-hidden rounded-full bg-paper-deep"
    >
      <defs>
        <pattern id={hatchId} width="12" height="12" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
          <line x1="0" y1="0" x2="0" y2="12" stroke="rgb(29 26 22 / 0.14)" strokeWidth="3" />
        </pattern>
      </defs>
      <rect x="0" y="0" width={width} height={height} rx="6" fill="var(--color-paper-deep)" />
      {rects.map((seg) => (
        <rect key={seg.key} x={seg.x} y="0" width={Math.min(seg.w, width - seg.x)} height={height} rx="4" fill={seg.color}>
          <title>{seg.title}</title>
        </rect>
      ))}
      {pendingW > 0 && (
        <rect x={endX} y="0" width={pendingW} height={height} rx="4" fill={`url(#${hatchId})`}>
          <title>核查中 {summary.pendingCount} 条</title>
        </rect>
      )}
    </svg>
  );
}

export function ReportSummary({
  refs,
  results,
  running,
  complete,
  elapsedMs,
  freshRun = false,
  filter,
  onFilter,
}: {
  refs: ParsedRef[];
  results: Map<number, RefResult>;
  running: boolean;
  complete: boolean;
  elapsedMs: number;
  freshRun?: boolean;
  filter: Filter;
  onFilter: (f: Filter) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const [standardOpen, setStandardOpen] = useState(false);
  const [style, setStyle] = useState<CitationStyle>("gbt");
  const [standardCopied, setStandardCopied] = useState(false);
  const filterRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const summary = useMemo(() => buildIntegritySummary(refs, results, complete), [refs, results, complete]);
  const { counts, done, total, finished, flagged, nearMatch: near, verified, exportBreakdown } = summary;

  // 主数字直接说结果：进行中是已出结论的条数，完成后有问题就是“需要处理”的条数，没有问题就是已核实的条数
  const headline = running || !complete
    ? { value: done, label: `/ ${total} 条已出结论`, color: "var(--color-ink)" }
    : flagged > 0
      ? { value: flagged, label: "条需要处理", color: "var(--color-seal)" }
      : { value: verified, label: verified === total ? "条全部核实" : "条已核实", color: "var(--color-jade)" };
  const shown = useCountUp(headline.value);
  const [glideRef, pillRef] = useGlide<HTMLDivElement>();

  // 规范参考文献只在体检完成后给；重新体检时自动收起
  const showStandard = standardOpen && finished;
  const entries = useMemo(() => (showStandard ? standardEntries(refs, results, style) : []), [showStandard, refs, results, style]);
  const risExport = useMemo(() => (showStandard ? buildRis(refs, results) : null), [showStandard, refs, results]);
  const rewritten = exportBreakdown.rewritableTotal;
  const activeColor = filter === "all" ? "var(--color-ink)" : filter === "attention" ? "var(--color-seal)" : VERDICT_META[filter].color;

  const filterOrder: Filter[] = [
    "all",
    ...(flagged > 0 ? (["attention"] as const) : []),
    ...VERDICT_ORDER.filter((v) => counts[v]),
  ];

  // 默认给可直接打开、打印的网页；需要纯文本的另给 Markdown
  function download(format: "html" | "md") {
    const markdown = buildReportMarkdown(refs, results, complete);
    const name = `引用体检报告-${localDate()}`;
    if (format === "md") saveFile(markdown, "text/markdown;charset=utf-8", `${name}.md`);
    else saveFile(reportHtml(markdown, "引用体检报告"), "text/html;charset=utf-8", `${name}.html`);
  }

  async function copyCorrectedBibliography(target: "top" | "drawer") {
    try {
      await navigator.clipboard.writeText(buildStandardList(refs, results, style));
      setCopyError(false);
      if (target === "top") {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } else {
        setStandardCopied(true);
        setTimeout(() => setStandardCopied(false), 2000);
      }
    } catch {
      setCopyError(true);
    }
  }

  function downloadCorrectedText(targetStyle: CitationStyle) {
    const suffix = targetStyle === "gbt" ? "GBT7714" : "APA7";
    saveFile(
      buildCorrectedTextFile(refs, results, targetStyle),
      "text/plain;charset=utf-8",
      `引用体检-已修正规范引文-${suffix}-${localDate()}.txt`,
    );
  }

  function downloadRis() {
    const ris = risExport ?? buildRis(refs, results);
    if (!ris.exported) return;
    saveFile(ris.text, "application/x-research-info-systems;charset=utf-8", `引用体检-参考文献-${localDate()}.ris`);
  }

  return (
    <>
      <section data-tour="summary" className="card enter p-5 sm:p-7">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
          <div className="flex min-w-0 items-center gap-4 sm:gap-5">
            <IntegrityRing summary={summary} running={running} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
                <span className="text-ink-faint">
                  {running ? "正在核查" : finished ? "体检完成" : complete ? "核查完成，有条目没出结论" : "核查未完成"}
                </span>
                {done > 0 && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] font-medium"
                    style={{
                      color: TONE_COLOR[summary.scoreTone],
                      backgroundColor: `color-mix(in srgb, ${TONE_COLOR[summary.scoreTone]} 9%, var(--color-card))`,
                    }}
                  >
                    <span aria-hidden className="size-1.5 rounded-full" style={{ background: TONE_COLOR[summary.scoreTone] }} />
                    {summary.gradeLabel}
                  </span>
                )}
              </div>
              <p className="mt-1.5 flex flex-wrap items-baseline gap-x-2">
                <span className="font-serif text-[40px] font-bold leading-none tabular transition-colors duration-500 sm:text-[44px]" style={{ color: headline.color }}>
                  {shown}
                </span>
                <span className="text-[15px] text-ink-soft">{headline.label}</span>
                {!running && complete && flagged > 0 && <span className="text-[14px] text-ink-faint">· 共 {total} 条</span>}
              </p>
              <p className="mt-2 text-[13px] leading-6 text-ink-faint">
                已完成 <span className="font-semibold tabular text-ink-soft">{done}</span> / {total} 条 · 用时 <span className="tabular">{(elapsedMs / 1000).toFixed(1)}</span> 秒
                {!running && near > 0 && <span style={{ color: VERDICT_META.near_match.color }}> · {near} 条相近候选待核对</span>}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!finished}
              onPointerDown={(e) => inkDrop(e, "rgb(184 50 42 / 0.18)")}
              onClick={() => void copyCorrectedBibliography("top")}
              className={primaryAction}
              title={`一键复制合并后的 ${style === "gbt" ? "GB/T 7714" : "APA 第 7 版"} 规范引文：已确认条目用数据库记录重写修正，其余保留原文并附【…】人工复核提示`}
            >
              {copied ? <IconCheck className="text-[15px]" /> : <IconCopy className="text-[15px]" />}
              {copied ? `已复制（重写 ${rewritten} 条）` : "复制全部已修正规范引文"}
            </button>
            <button
              type="button"
              disabled={!finished}
              aria-expanded={showStandard}
              aria-controls="standard-list"
              onPointerDown={(e) => inkDrop(e, "rgb(184 50 42 / 0.18)")}
              onClick={() => setStandardOpen((open) => !open)}
              className={`${ghost} ${showStandard ? "border-seal/45 text-seal" : ""}`}
              title="预览并批量导出 GB/T 7714、APA 第 7 版、BibTeX（.bib）与 RIS（.ris）"
            >
              <IconList className="text-[15px]" />
              规范引文与导出
            </button>
            <button type="button" onClick={() => download("html")} onPointerDown={(e) => inkDrop(e, "rgb(184 50 42 / 0.18)")} disabled={running} title="网页格式，双击用浏览器打开，可直接打印或另存为 PDF" className={ghost}>
              <IconDownload className="text-[15px]" />
              下载核查报告
            </button>
            <button
              type="button"
              onClick={() => download("md")}
              disabled={running}
              className="rounded-sm px-1.5 py-1 text-[12.5px] text-ink-faint underline decoration-dotted underline-offset-4 transition hover:text-seal focus-visible:outline-2 focus-visible:outline-seal disabled:opacity-40"
            >
              Markdown 版
            </button>
          </div>
        </div>
        {!finished && !running && <p className="mt-3 text-[12.5px] leading-6 text-ink-faint">本次核查未全部完成，暂不提供批量修正与规范引文导出。</p>}
        {copyError && <p role="alert" className="mt-2 text-[13px] text-seal">浏览器未允许复制，请使用导出按钮下载文件或核查报告。</p>}

        {/* 引用健康度分布仪表条（内联 SVG）+ 可点击的结论拆解 */}
        <div className="mt-5 space-y-2.5">
          <IntegritySvgBar summary={summary} />
          {summary.segments.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 text-[12.5px]">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {summary.segments.map((seg) => (
                  <button
                    key={seg.verdict}
                    type="button"
                    onClick={() => onFilter(filter === seg.verdict ? "all" : seg.verdict)}
                    title={`点击筛选「${seg.label}」条目`}
                    className={`inline-flex items-center gap-1.5 rounded-full px-1.5 py-0.5 transition hover:bg-paper-deep/70 focus-visible:outline-2 focus-visible:outline-seal ${filter === seg.verdict ? "bg-paper-deep/90 font-semibold text-ink" : "text-ink-soft"}`}
                  >
                    <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: seg.color }} />
                    <span>{seg.label}</span>
                    <span className="font-mono text-[12px] tabular text-ink">{seg.count}</span>
                    <span className="font-mono text-[11px] tabular text-ink-faint">({seg.percent}%)</span>
                  </button>
                ))}
              </div>
              {finished && (
                <p className="text-[12px] text-ink-faint">
                  可自动规范重写 <b className="font-semibold tabular text-jade">{rewritten}</b> 条
                  {exportBreakdown.autoFixable > 0 && <>（含自动修正误写 <b className="font-semibold tabular text-amber">{exportBreakdown.autoFixable}</b> 条）</>}
                  {" · "}待人工复核 <b className="font-semibold tabular text-ink-soft">{exportBreakdown.manualReview}</b> 条
                </p>
              )}
            </div>
          )}
        </div>

        {/* 批量已修正规范参考文献预览与多格式导出抽屉 */}
        <div id="standard-list" className="collapsible" data-open={showStandard} inert={!showStandard}>
          <div>
            <div className="mt-5 rounded-2xl border border-rule bg-paper/50 p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 max-w-xl">
                  <h3 className="font-serif text-[16px] font-bold text-ink">已修正规范参考文献 · 一键批量导出</h3>
                  <p className="mt-1 text-[12.5px] leading-6 text-ink-faint">
                    合并已核实与按数据库修正的规范条目；疑似不存在、相近候选与待人工条目保留原文并在末尾附【…】复核提醒，不替作者编造。
                  </p>
                </div>
                <div role="radiogroup" aria-label="引文格式" className="inline-grid shrink-0 grid-cols-2 rounded-full border border-rule bg-paper-deep/70 p-1 text-[13px]">
                  {([["gbt", "GB/T 7714"], ["apa", "APA 第 7 版"]] as const).map(([value, text]) => (
                    <label key={value} className={`cursor-pointer whitespace-nowrap rounded-full px-3.5 py-1.5 text-center transition duration-300 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-seal ${style === value ? "bg-card font-semibold text-ink shadow-[0_1px_2px_rgb(40_28_14/0.12)]" : "text-ink-soft hover:text-ink"}`}>
                      <input type="radio" name="citation-style" checked={style === value} onChange={() => { setStyle(value); setStandardCopied(false); }} className="sr-only" />
                      {text}
                    </label>
                  ))}
                </div>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2 text-[12px]">
                <span className="inline-flex items-center gap-1 rounded-full border border-jade/25 bg-jade/[0.06] px-2.5 py-0.5 text-jade">
                  数据库规范重写 <b className="font-mono tabular">{rewritten}</b> 条
                </span>
                {exportBreakdown.autoFixable > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber/30 bg-amber/[0.07] px-2.5 py-0.5 text-amber">
                    自动修正误写 <b className="font-mono tabular">{exportBreakdown.autoFixable}</b> 条
                  </span>
                )}
                {exportBreakdown.manualReview > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-seal/25 bg-seal/[0.05] px-2.5 py-0.5 text-seal">
                    保留原文待人工复核 <b className="font-mono tabular">{exportBreakdown.manualReview}</b> 条
                  </span>
                )}
                {style === "apa" && <span className="text-ink-faint">· APA 按第一作者排序，不编号</span>}
              </div>

              {/* 列表可能比框高、要滚动：能用键盘聚焦后滚动 */}
              <ol tabIndex={0} aria-label="已修正规范参考文献列表" className="mt-3 max-h-80 space-y-2 overflow-y-auto rounded-xl border border-hair bg-card px-4 py-3 font-serif text-[14px] leading-7 text-ink focus-visible:outline-2 focus-visible:outline-seal">
                {entries.map((e) => (
                  <li key={e.index} className={`break-words ${e.rewritten ? "" : "text-ink-soft"}`}>
                    {style === "gbt" && e.number !== undefined && <span className="mr-1.5 font-mono text-[12.5px] tabular text-ink-faint">[{e.number}]</span>}
                    {e.rewritten && e.verdict === "mismatch" && (
                      <span className="mr-1.5 inline-block rounded bg-jade/12 px-1.5 py-px align-baseline font-sans text-[11px] font-semibold leading-5 text-jade">
                        已修正
                      </span>
                    )}
                    {e.text}
                    {e.note && <span className={`ml-1 font-sans text-[12.5px] ${e.verdict === "verified" ? "text-ink-faint" : "text-seal"}`}>【{e.note}】</span>}
                  </li>
                ))}
              </ol>

              <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onPointerDown={(e) => inkDrop(e, "rgb(184 50 42 / 0.18)")}
                    onClick={() => void copyCorrectedBibliography("drawer")}
                    className={primaryAction}
                  >
                    {standardCopied ? <IconCheck className="text-[15px]" /> : <IconCopy className="text-[15px]" />}
                    {standardCopied ? "已复制全部规范引文" : `复制全部（${style === "gbt" ? "GB/T 7714" : "APA"}）`}
                  </button>
                  <button
                    type="button"
                    onPointerDown={(e) => inkDrop(e, "rgb(184 50 42 / 0.18)")}
                    onClick={() => downloadCorrectedText("gbt")}
                    className={ghost}
                    title="下载合并后的 GB/T 7714 纯文本清单（含人工复核标注）"
                  >
                    <IconDownload className="text-[15px]" />
                    GB/T 7714
                  </button>
                  <button
                    type="button"
                    onPointerDown={(e) => inkDrop(e, "rgb(184 50 42 / 0.18)")}
                    onClick={() => downloadCorrectedText("apa")}
                    className={ghost}
                    title="下载合并后的 APA 第 7 版纯文本清单（含人工复核标注）"
                  >
                    <IconDownload className="text-[15px]" />
                    APA 第 7 版
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={rewritten === 0}
                    onPointerDown={(e) => inkDrop(e, "rgb(184 50 42 / 0.18)")}
                    onClick={() => saveFile(buildBibtex(refs, results).text, "application/x-bibtex;charset=utf-8", `引用体检-参考文献-${localDate()}.bib`)}
                    className={ghost}
                    title="导入 Zotero、EndNote、JabRef 或 LaTeX：只导出数据库确认是同一篇的条目，其余条目在文件开头注明序号"
                  >
                    <IconDownload className="text-[15px]" />
                    BibTeX (.bib)
                  </button>
                  <button
                    type="button"
                    disabled={rewritten === 0}
                    onPointerDown={(e) => inkDrop(e, "rgb(184 50 42 / 0.18)")}
                    onClick={downloadRis}
                    className={ghost}
                    title="导入 EndNote、NoteExpress、Zotero 或 Mendeley：只导出数据库确认是同一篇的条目"
                  >
                    <IconDownload className="text-[15px]" />
                    RIS (.ris)
                  </button>
                </div>
              </div>

              {risExport && risExport.skippedLabels.length > 0 && (
                <p className="mt-2.5 text-[12px] leading-5 text-ink-faint">
                  BibTeX / RIS 仅导出数据库确认同一篇的 {risExport.exported} 条，已跳过待核对条目（{risExport.skippedLabels.join("、")}），避免未确认引文污染文献库。
                </p>
              )}
            </div>
          </div>
        </div>
        {freshRun && finished && !counts.error && <TrialRecord key={`${total}-${flagged}-${elapsedMs}`} total={total} flagged={flagged} elapsedMs={elapsedMs} />}
      </section>

      {/* 筛选：滚动时贴在页眉下面，当前项有一块滑动的高亮底 */}
      <div className="sticky z-20 -mx-2 px-2 py-2" style={{ top: "calc(var(--header-h) + 0.25rem)" }}>
        <div ref={glideRef} role="tablist" aria-label="按结论筛选" className="relative flex scroll-px-2 gap-1 overflow-x-auto rounded-[22px] border border-rule bg-card/85 p-1.5 shadow-[0_10px_30px_-24px_rgb(40_28_14/0.5)] backdrop-blur-md [scrollbar-width:none] sm:flex-wrap sm:overflow-visible [&::-webkit-scrollbar]:hidden">
          <span
            ref={pillRef}
            aria-hidden
            className="glide border"
            style={{ borderColor: `color-mix(in srgb, ${activeColor} 45%, transparent)`, background: `color-mix(in srgb, ${activeColor} 9%, var(--color-card))` }}
          />
          {filterOrder.map((key, idx) => {
            const isAll = key === "all";
            const isAttention = key === "attention";
            const color = isAll ? undefined : isAttention ? "var(--color-seal)" : VERDICT_META[key].color;
            return (
              <FilterChip
                key={key}
                buttonRef={(el) => {
                  filterRefs.current[idx] = el;
                }}
                active={filter === key}
                onClick={() => onFilter(key)}
                onKeyMove={(dir) => {
                  const target = dir === "home" ? 0 : dir === "end" ? filterOrder.length - 1 : (idx + dir + filterOrder.length) % filterOrder.length;
                  onFilter(filterOrder[target]);
                  filterRefs.current[target]?.focus();
                }}
                color={color}
                dot={!isAll && !isAttention}
              >
                {isAll ? (
                  <>全部 <span className="tabular text-ink-soft">{total}</span></>
                ) : isAttention ? (
                  <>需要处理 <span className="tabular">{flagged}</span></>
                ) : (
                  <>{VERDICT_META[key].stamp} <span className="tabular text-ink-soft">{counts[key]}</span></>
                )}
              </FilterChip>
            );
          })}
        </div>
      </div>
    </>
  );
}

function FilterChip({
  buttonRef,
  active,
  onClick,
  onKeyMove,
  color,
  dot = false,
  children,
}: {
  buttonRef?: (el: HTMLButtonElement | null) => void;
  active: boolean;
  onClick: () => void;
  onKeyMove: (dir: -1 | 1 | "home" | "end") => void;
  color?: string;
  dot?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      role="tab"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      data-glide-active={active}
      onClick={(event) => {
        onClick();
        // 手机上筛选横向滑动：点中的一项滚到看得见的位置
        event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest", behavior: scrollBehavior() });
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight") { event.preventDefault(); onKeyMove(1); }
        else if (event.key === "ArrowLeft") { event.preventDefault(); onKeyMove(-1); }
        else if (event.key === "Home") { event.preventDefault(); onKeyMove("home"); }
        else if (event.key === "End") { event.preventDefault(); onKeyMove("end"); }
      }}
      className={`relative z-[1] inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-[13px] transition-colors duration-300 focus-visible:outline-2 focus-visible:outline-seal ${active ? "font-semibold" : "text-ink-soft hover:text-ink"}`}
      style={active ? { color: color ?? "var(--color-ink)" } : undefined}
    >
      {dot && <span aria-hidden className="size-2 rounded-full" style={{ background: color }} />}
      {children}
    </button>
  );
}
