"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { agentSummary } from "@/lib/agent-stream";
import { diffFieldValues, type DiffSpan } from "@/lib/field-diff";
import { inkDrop } from "@/lib/motion";
import { referenceLabel, trustedClaimDoi } from "@/lib/paper-audit";
import { FIELD_LABEL, STEP_SOURCE, VERDICT_META } from "@/lib/verdict-meta";
import type { AgentTrace, CheckStep, FieldCheck, ParsedRef, RefResult } from "@/lib/verify/types";
import type { InTextCitation } from "@/lib/documents/in-text";
import { IconArrow, IconBook, IconCheck, IconChevron, IconCopy, IconSpark } from "./icons";
import { PendingStamp, Stamp } from "./seal";

const FIELD_MARK: Record<FieldCheck["status"], { sign: string; text: string; color: string }> = {
  match: { sign: "✓", text: "一致", color: "var(--color-jade)" },
  partial: { sign: "≈", text: "部分一致", color: "var(--color-amber)" },
  mismatch: { sign: "✗", text: "不符", color: "var(--color-seal)" },
  missing: { sign: "—", text: "未提供", color: "var(--color-ink-faint)" },
};

/** 已经在页面上显示过的结论（按对象记，重新体检或 AI 继续查会换成新对象）。换筛选条件时结果卡会重新挂载，靠它区分“刚查出来”和“又出现一次” */
const shown = new WeakSet<RefResult>();

function DoiLink({ doi, tone = "default" }: { doi: string; tone?: "default" | "jade" }) {
  return (
    <a
      href={`https://doi.org/${doi}`}
      target="_blank"
      rel="noreferrer"
      className={
        tone === "jade"
          ? "break-all font-mono text-[12.5px] font-semibold text-jade underline decoration-jade/45 decoration-1 underline-offset-4 hover:decoration-jade focus-visible:outline-2 focus-visible:outline-seal"
          : "break-all font-mono text-[12.5px] text-ink-soft underline decoration-rule decoration-1 underline-offset-4 hover:text-seal hover:decoration-seal focus-visible:outline-2 focus-visible:outline-seal"
      }
    >
      {doi}
    </a>
  );
}

function FieldValue({ field, value }: { field: FieldCheck["field"]; value?: string }) {
  if (!value) return <span className="text-ink-faint">—</span>;
  return field === "doi" ? <DoiLink doi={value} /> : <>{value}</>;
}

/** 词元级差异片段：原写错误用朱红删除线底色块，数据库规范值用玉绿高亮块 */
function DiffSpans({ spans, kind, mono = false }: { spans: DiffSpan[]; kind: "cited" | "actual"; mono?: boolean }) {
  if (!spans.length) return <span className="text-ink-faint">—</span>;
  return (
    <>
      {spans.map((span, idx) =>
        span.changed ? (
          kind === "cited" ? (
            <del
              key={idx}
              className={`rounded bg-seal/12 px-1 py-0.5 font-medium text-seal-deep line-through decoration-seal/85 decoration-[1.5px] ${mono ? "break-all font-mono text-[12.5px]" : ""}`}
            >
              {span.text}
            </del>
          ) : (
            <ins
              key={idx}
              className={`rounded bg-jade/12 px-1 py-0.5 font-semibold text-jade no-underline ${mono ? "break-all font-mono text-[12.5px]" : ""}`}
            >
              {span.text}
            </ins>
          )
        ) : (
          <span key={idx} className={mono ? "break-all font-mono text-[12.5px]" : undefined}>
            {span.text}
          </span>
        ),
      )}
    </>
  );
}

/** 收起状态下的精简差异条：即使折叠卡片，一眼也能看到哪项字段误写以及应改为什么 */
function CollapsedDiffStrip({ fields }: { fields: FieldCheck[] }) {
  const mismatches = fields.filter((f) => f.status === "mismatch" && (f.cited || f.actual));
  if (!mismatches.length) return null;
  return (
    <ul aria-label="错误字段速览" className="mt-2.5 flex flex-wrap gap-1.5">
      {mismatches.map((f) => {
        const diff = diffFieldValues(f.field, f.cited, f.actual);
        const mono = f.field === "doi";
        return (
          <li
            key={f.field}
            className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-lg border border-seal/20 bg-seal/[0.04] px-2 py-1 text-[12px] leading-5"
          >
            <span className="font-medium text-seal">{FIELD_LABEL[f.field]}</span>
            {f.cited && <DiffSpans spans={diff.citedSpans} kind="cited" mono={mono} />}
            {f.cited && f.actual && <span aria-hidden className="text-ink-faint">→</span>}
            {f.actual && <DiffSpans spans={diff.actualSpans} kind="actual" mono={mono} />}
          </li>
        );
      })}
    </ul>
  );
}

/** 比对表：卡片够宽时四列并排，中等宽度三列上下排，极窄屏（<18rem）字段与结论占首行、引用与库记各占整宽避免挤成细条 */
function FieldTable({ fields, aiFields = [] }: { fields: FieldCheck[]; aiFields?: FieldCheck["field"][] }) {
  const hasMismatch = fields.some((f) => f.status === "mismatch");
  const row = "grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 @2xs:grid-cols-[4.5rem_minmax(0,1fr)_auto] @2xs:gap-x-3 @lg:grid-cols-[5rem_minmax(0,1fr)_minmax(0,1fr)_5.25rem]";
  return (
    <div className="@container rounded-xl border border-hair bg-paper/50 px-3 py-1 text-[13.5px] @2xs:px-4">
      <div className={`${row} hidden border-b border-hair py-2 text-[12px] text-ink-faint @lg:grid`}>
        <span>字段</span>
        <span>引用中的写法{hasMismatch && <span className="ml-1 text-seal/80">（红线标误）</span>}</span>
        <span>数据库记录{hasMismatch && <span className="ml-1 text-jade/85">（玉绿标正）</span>}</span>
        <span className="text-right">比对</span>
      </div>
      {fields.map((f) => {
        const mark = FIELD_MARK[f.status];
        const isMismatch = f.status === "mismatch";
        const diff = isMismatch ? diffFieldValues(f.field, f.cited, f.actual) : null;
        return (
          <div
            key={f.field}
            data-field-status={f.status}
            className={`${row} gap-y-1.5 border-b border-hair py-2.5 leading-6 last:border-0 ${
              isMismatch ? "-mx-2 my-1 rounded-lg border-b-0 border-l-2 border-l-seal bg-seal/[0.045] px-2" : ""
            }`}
          >
            <span className={`col-start-1 row-start-1 ${isMismatch ? "font-semibold text-seal" : "text-ink-soft"}`}>
              {FIELD_LABEL[f.field]}
            </span>
            <span className="col-start-1 col-end-3 row-start-2 min-w-0 break-words text-ink-soft @2xs:col-start-2 @2xs:col-end-3 @2xs:row-start-1">
              <span
                className={`mr-1.5 text-[11px] @lg:hidden ${
                  isMismatch ? "rounded bg-seal/12 px-1 py-px font-semibold text-seal" : "text-ink-faint"
                }`}
              >
                {isMismatch ? "误写" : "引用"}
              </span>
              {isMismatch && diff ? (
                <>
                  <span className="sr-only">引用写法有误：</span>
                  <DiffSpans spans={diff.citedSpans} kind="cited" mono={f.field === "doi"} />
                </>
              ) : (
                <FieldValue field={f.field} value={f.cited} />
              )}
              {aiFields.includes(f.field) && f.cited && (
                <span
                  className="ml-1.5 whitespace-nowrap rounded border border-ink/20 px-1 text-[11px] text-ink-faint"
                  title="规则没解析出这一项，由 DeepSeek 从引文原文中逐字摘出，已核对确是原文片段"
                >
                  AI 摘出
                </span>
              )}
            </span>
            <span className="col-start-1 col-end-3 row-start-3 min-w-0 break-words text-ink @2xs:col-start-2 @2xs:col-end-3 @2xs:row-start-2 @lg:col-start-3 @lg:col-end-4 @lg:row-start-1">
              <span
                className={`mr-1.5 text-[11px] @lg:hidden ${
                  isMismatch ? "rounded bg-jade/12 px-1 py-px font-semibold text-jade" : "text-ink-faint"
                }`}
              >
                {isMismatch ? "库记" : "数据库"}
              </span>
              {isMismatch && diff ? (
                <>
                  <span className="sr-only">数据库规范记录：</span>
                  {f.field === "doi" && f.actual ? (
                    <ins className="rounded bg-jade/12 px-1 py-0.5 no-underline">
                      <DoiLink doi={f.actual} tone="jade" />
                    </ins>
                  ) : (
                    <DiffSpans spans={diff.actualSpans} kind="actual" />
                  )}
                </>
              ) : (
                <FieldValue field={f.field} value={f.actual} />
              )}
            </span>
            <span className="col-start-2 row-start-1 whitespace-nowrap text-right @2xs:col-start-3 @lg:col-start-4" style={{ color: mark.color }}>
              {isMismatch ? (
                <span className="inline-flex items-center gap-0.5 rounded-full bg-seal/10 px-2 py-0.5 text-[12px] font-semibold text-seal">
                  <span className="font-mono">{mark.sign}</span>
                  {mark.text}
                </span>
              ) : (
                <>
                  <span className="mr-1 font-mono">{mark.sign}</span>
                  {mark.text}
                </>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function Suggestion({ text, candidate = false }: { text: string; candidate?: boolean }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <div
      className={`relative rounded-xl border border-dashed px-4 py-3 pr-24 ${
        candidate ? "border-ink/20 bg-paper/50" : "border-jade/35 bg-jade/[0.035]"
      }`}
    >
      <p className={`mb-1 text-[12px] ${candidate ? "text-ink-faint" : "font-medium text-jade"}`}>
        {candidate ? "相近候选的写法 · 确认同一篇后再使用" : "按数据库记录生成的规范写法"}
      </p>
      <p className="break-words font-serif text-[14.5px] leading-7 text-ink">{text}</p>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setFailed(false);
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          } catch {
            setFailed(true);
          }
        }}
        className="absolute right-3 top-3 inline-flex items-center gap-1 rounded-full border border-rule bg-card px-2.5 py-1 text-[12px] text-ink-soft transition hover:border-seal/50 hover:text-seal focus-visible:outline-2 focus-visible:outline-seal"
      >
        {copied ? <IconCheck className="text-jade" /> : <IconCopy />}
        {copied ? "已复制" : "复制"}
      </button>
      {failed && <p role="alert" className="mt-2 text-xs text-seal">复制未获允许，请手动选择文字复制。</p>}
    </div>
  );
}

function Steps({ steps }: { steps: RefResult["steps"] }) {
  return (
    <ol className="relative ml-1.5 space-y-2 border-l border-rule pl-5">
      {steps.map((s, i) => {
        const ai = s.action === "agent_search" || s.action === "agent_note";
        return (
          <li key={i} className="relative text-[13px] leading-6 text-ink-soft">
            <span
              aria-hidden
              className="absolute -left-[25px] top-[9px] size-[9px] rounded-full border-2"
              style={{ borderColor: s.ok ? (ai ? "var(--color-seal)" : "var(--color-jade)") : "var(--color-ink-faint)", background: "var(--color-card)" }}
            />
            <span className={`mr-2 inline-block min-w-[4.5rem] font-mono text-[11.5px] ${ai ? "text-seal" : "text-ink-faint"}`}>{STEP_SOURCE[s.action]}</span>
            {s.reason && <span className="mr-1.5 font-kai text-[14px] text-ink-faint">「{s.reason}」</span>}
            {s.detail}
            {s.action !== "agent_note" && <span className="ml-2 font-mono text-[11.5px] text-ink-faint tabular">{s.ms ? `${s.ms}ms` : "缓存"}</span>}
          </li>
        );
      })}
    </ol>
  );
}

export interface AgentRunState {
  status: "running" | "failed";
  steps: CheckStep[];
  error?: string;
}

/** AI 检索：运行中实时显示每一步；结束后结论卡片换成规则复核的新结果 */
function AgentPanel({ state, onRun }: { state?: AgentRunState; onRun?: () => void }) {
  if (!state) return null;
  if (state.status === "failed") {
    return (
      <div role="alert" className="enter mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-seal/25 bg-seal/5 px-4 py-2.5 text-[13.5px] text-seal">
        <span>AI 检索未完成：{state.error ?? "请稍后重试"}</span>
        {onRun && (
          <button type="button" onClick={onRun} className="rounded-sm underline decoration-dotted underline-offset-4 hover:text-seal-deep focus-visible:outline-2 focus-visible:outline-seal">
            重试
          </button>
        )}
      </div>
    );
  }
  return (
    <div role="status" aria-live="polite" className="enter mt-3 rounded-xl border border-seal/20 bg-seal/[0.035] px-4 py-3">
      <p className="mb-2 flex items-center gap-1.5 text-[12.5px] text-seal">
        <IconSpark className="text-[14px]" />
        AI 检索中 · 模型规划检索，结论由规则复核
      </p>
      {state.steps.length > 0 && <Steps steps={state.steps} />}
      <p className="mt-2 font-kai text-[14.5px] text-ink-faint">
        {state.steps.length ? "正在规划下一步" : "正在读取核查记录、规划检索"}
        <span className="animate-blink">▍</span>
      </p>
    </div>
  );
}

function AgentOutcome({ agent }: { agent: AgentTrace }) {
  const confirmed = agent.outcome === "confirmed";
  const text = agentSummary(agent);
  return (
    <p className="mt-2 flex items-start gap-2 text-[13px] leading-6" style={{ color: confirmed ? "var(--color-jade)" : "var(--color-ink-faint)" }}>
      <span aria-hidden className="mt-[3px] shrink-0 rounded border border-current px-1 font-mono text-[10.5px] leading-4">AI</span>
      <span>
        {text}
        {confirmed && <span className="text-ink-faint">（追查前：{agent.before.summary}）</span>}
      </span>
    </p>
  );
}

export function ResultCard({
  refItem,
  result,
  stopped = false,
  agent,
  order = 0,
  linkedClaims = [],
  onCheckClaim,
}: {
  refItem: ParsedRef;
  result?: RefResult;
  stopped?: boolean;
  /** onRun 只在该条可以交给 AI 检索时提供 */
  agent?: { state?: AgentRunState; onRun?: () => void };
  /** 列表里的位置，用来错开入场 */
  order?: number;
  /** 正文中引用了该文献的句子（导入整篇论文或试用示例论文时存在） */
  linkedClaims?: InTextCitation[];
  /** 一键带着 DOI（及可选论断）跳转到“正文论断核查” */
  onCheckClaim?: (payload: { claim?: string; doi?: string; evidenceLabel?: string }) => void;
}) {
  const verdict = result?.verdict;
  // 相近候选也默认展开：要对照比对表才能判断是不是同一篇
  const problem = verdict === "mismatch" || verdict === "near_match" || verdict === "not_found" || verdict === "retracted" || verdict === "concern";
  const [open, setOpen] = useState<boolean | null>(null);
  const expanded = open ?? problem;
  const meta = verdict ? VERDICT_META[verdict] : undefined;
  const resolvedDoi = trustedClaimDoi(refItem, result);
  const evidenceLabel = (resolvedDoi && result?.match?.title) || refItem.titleGuess || refItem.raw.slice(0, 200);
  // 这条结论以前已经显示过：这张卡是换筛选条件后重新出现的，不是刚查出来的。快速出齐，印章不再落一次
  const [settled] = useState(() => !!result && shown.has(result));
  useEffect(() => {
    if (result) shown.add(result);
  }, [result]);

  return (
    <article
      id={`ref-card-${refItem.index}`}
      className={`card enter relative scroll-mt-24 overflow-hidden transition-shadow duration-500 hover:shadow-[0_1px_0_rgb(255_255_255/0.85)_inset,0_22px_44px_-26px_rgb(40_28_14/0.38)] ${settled ? "enter-quick" : ""}`}
      style={{ "--d": `${Math.min(order, 8) * 25}ms` } as CSSProperties}
      aria-busy={!result && !stopped}
    >
      {/* 左侧结论色条：出结论时由浅变成结论色 */}
      <span aria-hidden className="absolute inset-y-0 left-0 w-1 transition-colors duration-700" style={{ background: meta?.color ?? "var(--color-hair)" }} />

      <div className="grid gap-x-5 gap-y-2.5 p-4 pl-5 sm:grid-cols-[6.25rem_minmax(0,1fr)] sm:p-5 sm:pl-6">
        <div className="flex items-center gap-2.5 sm:flex-col sm:items-start sm:gap-2 sm:pt-0.5">
          <span className="font-mono text-[12px] text-ink-faint tabular">{referenceLabel(refItem)}</span>
          {verdict ? <Stamp verdict={verdict} still={settled} /> : stopped ? <Stamp verdict="error" /> : <PendingStamp />}
        </div>

        <div className="min-w-0">
          <p className="break-words font-serif text-[15px] leading-7 text-ink">{refItem.raw}</p>

          {result ? (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <p data-summary className="text-[14px] font-semibold leading-6" style={{ color: meta?.color }}>
                {result.summary}
              </p>
              {result.match?.source === "web" && result.match.url && /^https?:\/\//i.test(result.match.url) && (
                <a
                  href={result.match.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  title="联网检索在知网、万方、维普或期刊官网找到的论文页，可打开核对作者、刊名和卷期"
                  className="inline-flex min-h-7 items-center rounded-sm text-[12.5px] text-ink-faint underline decoration-dotted underline-offset-4 hover:text-seal focus-visible:outline-2 focus-visible:outline-seal"
                >
                  打开{(result.match.site ?? "来源").split("、")[0]}页面
                </a>
              )}
              <span className="ml-auto flex flex-wrap items-center gap-1">
                {linkedClaims.length > 0 && (
                  <span className="inline-flex h-7 items-center gap-1 rounded-full bg-paper-deep/80 px-2.5 text-[12px] text-ink-soft" title="导入论文正文中引用了该条文献的句子数">
                    <IconBook className="text-[13px] text-seal" />
                    正文引用 {linkedClaims.length} 处
                  </span>
                )}
                {onCheckClaim && resolvedDoi && (
                  <button
                    type="button"
                    onClick={() =>
                      onCheckClaim({
                        claim: linkedClaims[0]?.cleanClaim,
                        doi: resolvedDoi,
                        evidenceLabel,
                      })
                    }
                    title="带着此文献的 DOI（及关联正文句）跳转到“正文论断核查”"
                    className="inline-flex h-8 items-center gap-1 rounded-full border border-rule bg-card px-2.5 text-[12.5px] text-ink-soft transition hover:border-seal/50 hover:text-seal focus-visible:outline-2 focus-visible:outline-seal"
                  >
                    核查论断
                    <IconArrow className="text-[13px]" />
                  </button>
                )}
                {agent?.onRun && !agent.state && (
                  <button
                    type="button"
                    onClick={agent.onRun}
                    onPointerDown={(e) => inkDrop(e, "rgb(184 50 42 / 0.2)")}
                    title="由 DeepSeek 规划检索策略并调用数据库工具，找到的候选仍由规则逐字段比对"
                    className="ink inline-flex h-8 items-center gap-1.5 rounded-full border border-seal/40 px-3 text-[13px] text-seal transition hover:border-seal hover:bg-seal/5 focus-visible:outline-2 focus-visible:outline-seal"
                  >
                    <IconSpark className="text-[14px]" />
                    AI 继续查
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setOpen(!expanded)}
                  aria-expanded={expanded}
                  className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-[13px] text-ink-soft transition hover:bg-paper-deep/80 hover:text-ink focus-visible:outline-2 focus-visible:outline-seal"
                >
                  {expanded ? "收起" : "详情"}
                  <IconChevron className={`text-[14px] transition-transform duration-300 ${expanded ? "rotate-180" : ""}`} />
                </button>
              </span>
            </div>
          ) : (
            <p className="mt-2 text-[13.5px] text-ink-faint">
              {stopped ? "本条尚未完成核查，请重新提交；不能据此判断文献是否存在。" : <>正在查询 DOI 注册、比对元数据、检查撤稿记录<span className="animate-blink">▍</span></>}
            </p>
          )}

          {result && !expanded && <CollapsedDiffStrip fields={result.fields} />}
          {result?.agent && !agent?.state && <AgentOutcome agent={result.agent} />}
          <AgentPanel state={agent?.state} onRun={agent?.onRun} />

          {result && (
            // 收起时内容仍在页面里（为了平滑展开），用 inert 让读屏和键盘跳过
            <div className="collapsible" data-open={expanded} inert={!expanded}>
              <div>
                <div className="mt-4 space-y-4 border-t border-hair pt-4">
                  {result.issues.length > 0 && (
                    <ul className="space-y-1.5">
                      {result.issues.map((issue, i) => (
                        <li key={i} className="flex gap-2.5 text-[14px] leading-6 text-seal">
                          <span aria-hidden className="mt-[9px] size-1.5 shrink-0 rounded-full bg-seal" />
                          <span>{issue}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {result.notes.length > 0 && (
                    <ul className="space-y-1">
                      {result.notes.map((note, i) => (
                        <li key={i} className="text-[13px] leading-6 text-ink-faint">
                          注：{note}
                        </li>
                      ))}
                    </ul>
                  )}
                  {result.fields.length > 0 && <FieldTable fields={result.fields} aiFields={result.parsed.aiFields} />}
                  {linkedClaims.length > 0 && (
                    <div className="rounded-xl border border-hair bg-paper/55 px-4 py-3">
                      <p className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-ink-soft">
                        <IconBook className="text-[13.5px] text-seal" />
                        论文正文引用了这条文献（{linkedClaims.length} 处）
                      </p>
                      <ul className="space-y-2">
                        {linkedClaims.map((item) => (
                          <li key={item.id} className="flex flex-wrap items-start justify-between gap-2 text-[13px] leading-6 text-ink">
                            <span className="min-w-0 flex-1 break-words font-serif">“{item.sentence}”</span>
                            {onCheckClaim && (
                              <button
                                type="button"
                                onClick={() => onCheckClaim({ claim: item.cleanClaim, doi: resolvedDoi, evidenceLabel })}
                                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-seal/35 bg-card px-2.5 py-0.5 text-[12px] text-seal transition hover:border-seal hover:bg-seal/5 focus-visible:outline-2 focus-visible:outline-seal"
                              >
                                核查此句
                                <IconArrow className="text-[12px]" />
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {result.suggestion && <Suggestion text={result.suggestion} candidate={result.matchStatus === "candidate"} />}
                  {result.steps.length > 0 && (
                    <div>
                      <p className="mb-2 text-[12.5px] text-ink-faint">
                        核查过程 · 共 {result.steps.length} 步
                        {result.confidence > 0 && (
                          <span title="基于匹配规则的参考指标，并非经过统计校准的正确概率" className="ml-2 font-mono tabular">
                            · 匹配参考值 {Math.round(result.confidence * 100)}%
                          </span>
                        )}
                      </p>
                      <Steps steps={result.steps} />
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {!result && !stopped && (
        <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
          <div className="h-full w-1/3 animate-scan bg-gradient-to-r from-transparent via-white/70 to-transparent" />
        </div>
      )}
    </article>
  );
}
