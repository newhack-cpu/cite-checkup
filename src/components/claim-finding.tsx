import { useState, type ReactNode } from "react";
import type { ClaimResult, ClaimVerdict } from "@/lib/claims/types";
import { CLAIM_LABELS, METHOD_LABEL, claimScopeLabel } from "@/lib/claim-report";
import { scrollBehavior } from "@/lib/motion";
import { IconChevron } from "./icons";
import { EvidenceReader } from "./claim-evidence";
import { ratioGap, ratioNote } from "@/lib/claims/ratio-note";
import { countNote } from "@/lib/claims/count-proof";
import { OverlapExplorer } from "./overlap-explorer";

const COLORS: Record<ClaimVerdict, string> = { supported: "var(--color-jade)", partially_supported: "var(--color-amber)", contradicted: "var(--color-seal)", insufficient_evidence: "var(--color-slate)" };

interface FindingProps {
  result: ClaimResult;
  title: string;
  idPrefix: string;
  actions?: ReactNode;
  onProvideText?: () => void;
}

const ROUTINE_WARNING_PREFIXES = [
  "本结果为 AI 对论断与召回文本关系的辅助判断",
  "仅检查本次指定来源",
  "DOI 模式读取了该文的开放获取全文",
  "DOI 模式未找到开放获取全文",
  "本功能未独立完成撤稿状态核验",
  "证据正文由用户提供",
];

function isRoutineWarning(warning: string): boolean {
  return ROUTINE_WARNING_PREFIXES.some((prefix) => warning.startsWith(prefix));
}

export function ClaimFinding({ result, title, idPrefix, actions, onProvideText }: FindingProps) {
  const [showEvidence, setShowEvidence] = useState(true);
  const verdictColor = result.status === "complete" && result.verdict ? COLORS[result.verdict] : "var(--color-slate)";
  const keyWarnings = result.warnings.filter((w) => !isRoutineWarning(w));
  const routineWarnings = result.warnings.filter(isRoutineWarning);
  const ratio = result.status === "complete" ? ratioNote(result.claim, result.citations) : undefined;
  const count = countNote(result);
  const gap = ratioGap(result);
  return (
    <article id={`${idPrefix}-report`} className="min-w-0 scroll-mt-24 space-y-3" aria-label={title}>
      <section className="card enter overflow-hidden">
        <div className="h-1" style={{ background: verdictColor }} />
        <div className="p-5 sm:p-7">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-[13px] text-ink-faint">{title}</p>
              <h2 className="mt-1 font-serif text-[32px] font-bold leading-tight" style={{ color: verdictColor }}>{result.status === "complete" && result.verdict ? CLAIM_LABELS[result.verdict] : "核查未完成"}</h2>
            </div>
            {actions}
          </div>
          <p className="mt-5 break-words border-l-2 border-rule pl-4 font-serif text-[15.5px] leading-8">{result.claim}</p>
          {result.parts ? (
            <section aria-label="逐句证据对照" className="mt-5">
              <h3 className="font-serif text-[17px] font-bold">逐句证据对照</h3>
              <ol className="mt-2 divide-y divide-rule rounded-xl border border-rule bg-paper/50 px-4">
                {result.parts.map((part, index) => (
                  <li key={part.start} className="grid items-start gap-2 py-4 sm:grid-cols-[7.25rem_1fr] sm:gap-4">
                    <span className="flex items-center gap-2 text-sm font-semibold" style={{ color: COLORS[part.verdict] }}>
                      <span className="font-mono text-xs">{String(index + 1).padStart(2, "0")}</span>
                      {CLAIM_LABELS[part.verdict]}
                    </span>
                    <div className="min-w-0 break-words">
                      <p className="font-serif text-[15px] font-bold leading-6">{result.claim.slice(part.start, part.end)}</p>
                      <p className="mt-1 text-[14px] leading-6 text-ink-soft">{part.reason}</p>
                      {part.citationIndexes.length ? (
                        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
                          {part.citationIndexes.map(i => <a key={i} className="text-[13px] font-medium text-seal underline underline-offset-4" href={`#${idPrefix}-quote-${i}`}>
                            {part.verdict === "insufficient_evidence" ? "查看相关上下文" : "查看引句"} {i + 1}
                          </a>)}
                        </div>
                      ) : <p className="mt-1 text-[13px] text-ink-faint">暂无直接引句，可补充相关章节复核。</p>}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          ) : <p className="mt-4 whitespace-pre-line break-words text-[16px] leading-8 text-ink-soft">{result.explanation}</p>}
          {ratio && ratio.claimExpression !== ratio.evidenceExpression && (
            <aside className="mt-4 rounded-xl border border-jade/20 bg-jade/[0.04] px-4 py-3 text-[13px] leading-6 text-ink-soft" aria-label="比例复算">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <strong className="text-jade">比例复算</strong>
                <span>论断「{ratio.claimExpression}」</span><span aria-hidden>＝</span>
                <a href={`#${idPrefix}-quote-${ratio.citationIndex}`} className="underline underline-offset-4">引句 {ratio.citationIndex + 1}「{ratio.evidenceExpression}」</a>
                <span aria-hidden>＝</span><b className="font-mono text-base text-jade">{ratio.reducedFraction}</b>
              </div>
              <p>{ratio.reminder}</p>
            </aside>
          )}
          {gap && (
            <aside className="mt-4 rounded-xl border border-seal/20 bg-seal/[0.04] px-4 py-3 text-[13px] leading-6 text-ink-soft" aria-label="比例复算">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <strong className="text-seal">比例复算</strong>
                <span>论断 {gap.claimPercent}%</span>
                <a href={"#" + idPrefix + "-quote-" + gap.citationIndex} className="underline underline-offset-4">
                  引句 {gap.citationIndex + 1}「{gap.evidenceExpression}」为 {gap.evidencePercent}%
                </a>
                <b>{gap.label}</b>
              </div>
              <p>{gap.reminder}</p>
            </aside>
          )}
          {count && (
            <aside className="mt-4 rounded-xl border border-jade/20 bg-jade/[0.04] p-4 text-sm leading-6 text-ink-soft" aria-label="交集复算">
              <div className="flex flex-wrap items-baseline justify-between gap-1">
                <h3 className="font-serif text-base font-bold text-jade">交集复算</h3>
                <strong className="font-mono text-lg text-ink">{count.min} – {count.max}</strong>
              </div>
              <ul className="my-2 space-y-1">
                {([count.witness.total, count.witness.left, count.witness.right]).map((term, i) => (
                  <li key={i} className="break-words">
                    <b>{["总体", "第一组", "第二组"][i]} {term.value}</b> · <a className="underline underline-offset-4" href={"#" + idPrefix + "-quote-" + count.indexes[i]}>
                      引句 {count.indexes[i] + 1}「{term.quote}」
                    </a>
                  </li>
                ))}
              </ul>
              <div className="border-y border-jade/20 py-2 font-mono text-[13px] text-ink">
                <p>下界 {count.lower}</p><p>上界 {count.upper}</p>
              </div>
              <p className="mt-2 font-medium text-ink">{count.conclusion}</p>
              <p className="text-[13px]">{count.reminder}</p>
              <OverlapExplorer count={count} key={[count.comparison, count.target, count.witness.total.value, count.witness.left.value, count.witness.right.value].join("/")} />
            </aside>
          )}
          {result.chunks.length > 0 && <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 print:hidden">
            <button type="button" className="rounded-full border border-jade/30 px-3 py-2 text-[13px] font-semibold text-jade hover:bg-jade/5 focus-visible:outline-2"
              onClick={() => {
                setShowEvidence(true);
                requestAnimationFrame(() => {
                  const input = document.getElementById(idPrefix + "-find");
                  input?.focus({ preventScroll: true });
                  input?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
                });
              }}>在 {result.chunks.length} 个片段里查找</button>
            {result.status !== "complete" && <p className="text-[13px] text-ink-soft">可以先查原文中的数字和关键词，手动复核。</p>}
          </div>}
          {result.source?.scope === "abstract" && (
            <aside className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber/30 bg-amber/5 px-4 py-3">
              <div className="min-w-0 flex-1 basis-56 text-[14px] leading-6">
                <strong className="text-amber">仅查到摘要</strong>
                <p className="text-ink-soft">摘要可能省略样本、方法或分组数据。可导入原论文或粘贴相关段落，核查同一句话。</p>
              </div>
              {onProvideText && <button type="button" onClick={onProvideText} className="rounded-full border border-rule bg-white px-4 py-2 text-sm font-medium text-seal hover:border-seal">补充原文再核查</button>}
            </aside>
          )}
          <div className="mt-5 space-y-0.5 rounded-xl bg-paper/70 px-4 py-3 text-[12.5px] leading-7 text-ink-faint">
            <p>判断范围：{claimScopeLabel(result)}</p>
            {result.source && <p className="break-words">来源：{result.source.title ? `${result.source.title} · ${result.source.label}` : result.source.label}{result.source.doi && <> · <a className="break-all underline" href={`https://doi.org/${encodeURI(result.source.doi)}`} target="_blank" rel="noreferrer">{result.source.doi}</a></>}{result.source.scope === "full_text" && result.source.url && <> · <a className="break-all underline" href={result.source.url} target="_blank" rel="noreferrer">全文</a></>}</p>}
            {result.source?.authors?.length ? <details><summary className="cursor-pointer">来源署名（按原文顺序摘录）</summary><p className="break-words">{result.source.authors.join("、")}</p></details> : null}
            <p>检索到 {result.coverage.retrievedChunks} / {result.coverage.totalChunks} 个片段，{result.coverage.retrievedChars.toLocaleString()} 字符{METHOD_LABEL[result.coverage.method] ? ` · ${METHOD_LABEL[result.coverage.method]}` : ""}。</p>
            {result.coverage.embedding && <p>向量召回：本机运行 {result.coverage.embedding}，不调用外部接口</p>}
            {result.coverage.expansion?.length ? <p className="break-words">扩展检索词：{result.coverage.expansion.join("、")}</p> : null}
          </div>
          {keyWarnings.length > 0 && (
            <ul className="mt-4 space-y-1.5 rounded-xl border border-amber/25 bg-amber/[0.04] px-4 py-3 text-[13px] leading-6 text-amber">
              {keyWarnings.map((warning, index) => <li key={index}>注：{warning}</li>)}
            </ul>
          )}
          {routineWarnings.length > 0 && (
            <details className="group mt-3 text-[12.5px] leading-6 text-ink-faint">
              <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-full py-1 transition hover:text-ink-soft [&::-webkit-details-marker]:hidden">
                <span>核查边界与适用范围说明（{routineWarnings.length} 条）</span>
                <IconChevron className="text-[13px] transition-transform duration-300 group-open:rotate-180" />
              </summary>
              <ul className="mt-1.5 space-y-1 border-l border-rule pl-3 text-[12.5px] leading-6 text-ink-faint">
                {routineWarnings.map((warning, index) => <li key={index}>{warning}</li>)}
              </ul>
            </details>
          )}
        </div>
      </section>
      <section className="card enter p-5 sm:p-7">
        <h3 className="font-serif text-[18px] font-bold">判断引用的原文</h3>
        {result.citations.length ? <ol className="mt-4 space-y-4">{result.citations.map((citation, index) => <li id={`${idPrefix}-quote-${index}`} key={`${citation.chunkId}-${index}`} tabIndex={-1} className="scroll-mt-24 rounded-lg target:bg-seal/5 focus-visible:outline-seal">
          <p className="mb-1 text-[12px] font-semibold text-ink-faint">引句 {index + 1}</p>
          <blockquote className="break-words rounded-r-xl border-l-2 border-seal/60 bg-paper/60 px-4 py-3 text-[14.5px] leading-7 text-ink-soft">{citation.quote}</blockquote>
          <button type="button" className="mt-2 rounded-sm text-[12.5px] text-seal underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-seal" onClick={() => { setShowEvidence(true); requestAnimationFrame(() => document.getElementById(`${idPrefix}-${citation.chunkId}`)?.scrollIntoView({ behavior: scrollBehavior(), block: "center" })); }}>查看片段 {citation.chunkId} · 文本位置 {citation.start + 1}–{citation.end}</button>
        </li>)}</ol> : <p className="mt-3 text-[14px] leading-7 text-ink-faint">本次没有可用于判断的有效引句。证据不足不等于论断错误。</p>}
      </section>
      {result.chunks.length > 0 && <section className="card enter p-5 sm:p-7">
        <button type="button" aria-expanded={showEvidence} onClick={() => setShowEvidence(!showEvidence)} className="flex w-full items-center justify-between gap-3 rounded-lg text-left focus-visible:outline-2 focus-visible:outline-seal">
          <span className="font-serif text-[18px] font-bold">检索召回的证据片段</span>
          <span className="inline-flex items-center gap-1 text-[13px] text-ink-faint">{showEvidence ? "收起" : "展开"}<IconChevron className={`transition-transform duration-300 ${showEvidence ? "rotate-180" : ""}`} /></span>
        </button>
        <div className="collapsible" data-open={showEvidence} inert={!showEvidence}>
          <div style={{ overflow: "clip" }}><EvidenceReader result={result} idPrefix={idPrefix}
            key={JSON.stringify([idPrefix, result.claim, result.source?.retrievedAt])} /></div>
        </div>
      </section>}
    </article>
  );
}
