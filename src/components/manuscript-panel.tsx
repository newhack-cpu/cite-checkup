"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { agentEligible } from "@/lib/agent-stream";
import { CLAIM_LABELS, claimScopeLabel } from "@/lib/claim-report";
import { readClaimStream, validClaimResult } from "@/lib/claim-stream";
import { incompleteClaim } from "@/lib/claims/result";
import type { CitationContext, ClaimVerdict } from "@/lib/claims/types";
import { citationScopeForRef, type InTextCitation } from "@/lib/documents/in-text";
import { auditManuscriptConsistency } from "@/lib/documents/manuscript-consistency";
import { scrollBehavior } from "@/lib/motion";
import { buildPaperAuditReport, citationAuditGroups, citingContext, referenceLabel, selectAuditClaims, splitAnnotatedParagraphs, trustedClaimDoi, type AuditedClaim } from "@/lib/paper-audit";
import { localDate, reportHtml, saveFile } from "@/lib/report-html";
import { VERDICT_META } from "@/lib/verdict-meta";
import type { ParsedRef, RefResult, Verdict } from "@/lib/verify/types";
import { IconArrow, IconBook, IconCheck, IconChevron, IconDownload, IconShield, IconSpark, IconStop } from "./icons";
import { formatClientError } from "./network-error";

const MAX_OPTION_LABEL_CHARS = 60;

const ALERT_VERDICTS: Verdict[] = ["mismatch", "not_found", "retracted", "concern", "near_match"];
const CLAIM_COLORS: Record<ClaimVerdict, string> = {
  supported: "var(--color-jade)",
  partially_supported: "var(--color-amber)",
  contradicted: "var(--color-seal)",
  insufficient_evidence: "var(--color-slate)",
};

export interface ManuscriptPanelProps {
  focusOnMount?: boolean;
  title: string;
  body: string;
  citations: InTextCitation[];
  refs: ParsedRef[];
  /** 导入整篇论文时的原始参考文献总数（用于超 80 条分批体检时豁免其余批次编号的漏列误报） */
  totalImportedRefs?: number;
  results: Map<number, RefResult>;
  hasResultCards?: boolean;
  checking?: boolean;
  agentAvailable?: boolean;
  /** 尚未运行书目体检时，允许在正文红笔批注栏直接一键启动体检 */
  onStartCheck?: () => void;
  onRunAgentItem?: (ref: ParsedRef, signal: AbortSignal) => Promise<{ status: "confirmed" | "unchanged" | "failed"; result?: RefResult }>;
  onFocusRef: (index: number) => void;
  onCheckClaim: (payload: { claim: string; doi?: string; evidenceLabel?: string; citationContext?: CitationContext }) => void;
  onClear: () => void;
}

interface JointAuditState {
  running: boolean;
  stage: "agent" | "claims" | "done" | "stopped";
  detail: string;
  agentTried: number;
  agentConfirmed: number;
  claimsTotal: number;
  claimsDone: number;
  error?: string;
}

interface LinkedSource {
  idx: number;
  ref: ParsedRef;
  result?: RefResult;
  doi?: string;
}

async function requestAuditClaim(claim: string, doi: string, citationContext: CitationContext | undefined, signal: AbortSignal, onProgress: (label: string) => void) {
  try {
    const response = await fetch("/api/claims", {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
      signal, body: JSON.stringify({ claim, doi, citationContext }),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const detail = typeof payload?.error === "string" ? payload.error : `接口返回 HTTP ${response.status}，请稍后重试。`;
      return { result: incompleteClaim(claim, detail), rateLimited: response.status === 429 };
    }
    const body = response.headers.get("content-type")?.includes("application/x-ndjson") && response.body
      ? await readClaimStream(response.body, claim, (p) => onProgress([p.label, p.detail].filter(Boolean).join(" · ")))
      : await response.json();
    if (!validClaimResult(body, claim)) throw new Error("核查响应格式不正确，请重试。");
    return { result: body, rateLimited: false };
  } catch (error) {
    signal.throwIfAborted();
    return { result: incompleteClaim(claim, formatClientError(error, "核查连接中断，请重试。")), rateLimited: false };
  }
}

function formatSourceOption(item: LinkedSource): { idx: number; label: string; full: string; truncated: boolean } {
  const prefix = `${referenceLabel(item.ref)} `;
  const suffix = item.doi ? "" : " · 需提供原文";
  const rawBody = item.doi || (item.ref.titleGuess || item.ref.raw).replace(/\s+/g, " ").trim();
  const full = `${prefix}${rawBody}${suffix}`;
  if (full.length <= MAX_OPTION_LABEL_CHARS) {
    return { idx: item.idx, label: full, full, truncated: false };
  }
  const budget = Math.max(12, MAX_OPTION_LABEL_CHARS - prefix.length - suffix.length - 1);
  const label = `${prefix}${rawBody.slice(0, budget).trimEnd()}…${suffix}`;
  return { idx: item.idx, label, full, truncated: true };
}

function CheckSource({ sources, citation, marker, onCheckClaim }: {
  sources: LinkedSource[];
  citation: InTextCitation;
  marker?: string;
  onCheckClaim: ManuscriptPanelProps["onCheckClaim"];
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const source = sources.find((item) => item.idx === selected)
    ?? sources.find((item) => item.doi && item.result?.matchStatus === "confirmed")
    ?? sources.find((item) => item.doi)
    ?? sources[0];
  const options = sources.map(formatSourceOption);
  const activeOption = options.find((opt) => opt.idx === source?.idx) ?? options[0];
  const target = source ? citationScopeForRef(citation, source.idx, marker) : { scope: "sentence", claim: citation.cleanClaim };
  const context = source && target.scope === "clause" ? citingContext(citation, source.ref, marker) : undefined;
  return (
    <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
      {context && <p className="w-full break-words border-l-2 border-seal/35 pl-2 text-[12.5px] leading-6 text-ink">
        {context.reference} 对应分句：{target.claim}
      </p>}
      {sources.length > 1 && (
        <label className="flex w-full min-w-0 max-w-[min(100%,24rem)] items-center gap-1.5 text-[12px] text-ink-soft">
          <span className="shrink-0">核查来源</span>
          <select
            title={activeOption?.full}
            className="w-full max-w-full min-w-0 flex-1 truncate rounded border border-rule bg-card px-1.5 py-1 focus-visible:outline-2 focus-visible:outline-seal"
            value={source.idx}
            onChange={(e) => setSelected(Number(e.target.value))}
          >
            {options.map((opt) => (
              <option key={opt.idx} value={opt.idx} title={opt.truncated ? opt.full : undefined}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {sources.length === 1 && source && (
        <span className="min-w-0 max-w-full break-all text-[12px] text-ink-soft">
          核查来源 {referenceLabel(source.ref)}{source.doi ? ` · ${source.doi}` : " · 需提供原文"}
        </span>
      )}
      <button
        type="button"
        onClick={() => onCheckClaim({ claim: target.claim, citationContext: context, doi: source?.doi, evidenceLabel: source?.ref.titleGuess || source?.ref.raw.slice(0, 200) })}
        className="inline-flex min-h-8 shrink-0 items-center justify-center gap-1.5 rounded-full border border-seal/40 bg-card px-3 text-[12.5px] font-medium text-seal transition hover:border-seal hover:bg-seal/5 focus-visible:outline-2 focus-visible:outline-seal"
      >
        {source?.doi ? "带着 DOI 核查这句论断" : "去核查这句论断"}
        <IconArrow className="text-[13px]" />
      </button>
    </div>
  );
}

/**
 * 整篇论文一体工作台：
 * 1. 红笔批注双栏视图：论文原文行内引注直接渲染为彩色印章，点击右侧滑出书目 + 论断双维批注卡；
 * 2. 一键联合审计（Multi-Stage）：串联书目核验 → 重点引注 AI 补查 → 高优先级论断批量 RAG 核查 → 导出可打印双维审计报告。
 */
export function ManuscriptPanel({
  focusOnMount = false,
  title,
  body,
  citations,
  refs,
  totalImportedRefs,
  results,
  hasResultCards = results.size > 0,
  checking = false,
  agentAvailable = false,
  onStartCheck,
  onRunAgentItem,
  onFocusRef,
  onCheckClaim,
  onClear,
}: ManuscriptPanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focusOnMount) return;
    const frame = requestAnimationFrame(() => {
      panelRef.current?.focus({ preventScroll: true });
      panelRef.current?.scrollIntoView({ block: "start", behavior: scrollBehavior() });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusOnMount]);
  const [open, setOpen] = useState(true);
  const [consistencyOpen, setConsistencyOpen] = useState(true);
  const [view, setView] = useState<"annotated" | "list">("annotated");
  const [onlyAlerts, setOnlyAlerts] = useState(false);
  const [selection, setSelection] = useState<{ id: string; marker?: string } | null>(null);
  const [completedAudits, setCompletedAudits] = useState<Map<string, AuditedClaim>>(new Map());
  const [audit, setAudit] = useState<JointAuditState | null>(null);
  const auditAbort = useRef<AbortController | null>(null);
  const annotationRef = useRef<HTMLDivElement>(null);
  const hasResults = results.size > 0;
  const [prevAuditEpoch, setPrevAuditEpoch] = useState({ checking, hasResults });
  if (checking !== prevAuditEpoch.checking || hasResults !== prevAuditEpoch.hasResults) {
    setPrevAuditEpoch({ checking, hasResults });
    if ((checking || !hasResults) && audit !== null) setAudit(null);
  }
  useEffect(() => {
    if ((checking || !hasResults) && auditAbort.current) {
      auditAbort.current.abort();
      auditAbort.current = null;
    }
  }, [checking, hasResults]);
  useLayoutEffect(() => () => auditAbort.current?.abort(), []);

  const paragraphs = useMemo(() => splitAnnotatedParagraphs(body, citations), [body, citations]);
  const refMap = useMemo(() => new Map(refs.map((r) => [r.index, r])), [refs]);
  const citeMap = useMemo(() => new Map(citations.map((c) => [c.id, c])), [citations]);
  const grouped = useMemo(() => new Map(citations.map(c => [c.id, citationAuditGroups(c)])), [citations]);
  const groupMap = useMemo(() => new Map([...grouped.values()].flat().map(g => [g.key, g])), [grouped]);
  const claimAudits = useMemo(() => new Map([...completedAudits].filter(([id, audit]) => {
    const group = groupMap.get(id);
    const result = results.get(audit.refIndex);
    return result && group?.claim === audit.result.claim && group.refIndices.includes(audit.refIndex) &&
      audit.doi.toLowerCase() === trustedClaimDoi(refMap.get(audit.refIndex), result)?.toLowerCase();
  })), [completedAudits, groupMap, refMap, results]);
  const pendingClaims = useMemo(() => selectAuditClaims(citations, refs, results, Infinity, claimAudits), [citations, refs, results, claimAudits]);
  const consistency = useMemo(
    () => auditManuscriptConsistency(body, citations, refs, totalImportedRefs ? { totalImportedRefs } : undefined),
    [body, citations, refs, totalImportedRefs],
  );
  const isPartialBatch = Boolean(consistency.partialBatch || (totalImportedRefs && totalImportedRefs > refs.length));

  if (!citations.length && consistency.totalIssues === 0 && !isPartialBatch) return null;

  const activeId = (selection && citeMap.has(selection.id) ? selection.id : citations[0]?.id) ?? null;
  const activeCite = activeId ? citeMap.get(activeId) ?? null : null;
  const activeMarker = selection?.id === activeId ? selection?.marker : undefined;

  function auditsFor(citeId: string, marker?: string) {
    return (grouped.get(citeId) ?? []).flatMap(group => {
      if (marker && !group.markers.includes(marker)) return [];
      const audit = claimAudits.get(group.key);
      const refsForMarker = marker && group.citation.markerRefIndices?.[marker];
      return audit && (!refsForMarker || refsForMarker.includes(audit.refIndex)) ? [audit] : [];
    });
  }

  function linkedSources(indices: number[]): LinkedSource[] {
    return indices.flatMap((idx) => {
      const ref = refMap.get(idx);
      const result = results.get(idx);
      const doi = checking && !result ? undefined : trustedClaimDoi(ref, result);
      return ref ? [{ idx, ref, result, doi }] : [];
    });
  }

  const alertCitations = citations.filter((c) => c.refIndices.some((idx) => {
    const v = results.get(idx)?.verdict;
    return !!v && ALERT_VERDICTS.includes(v);
  }));
  const shownList = onlyAlerts ? alertCitations : citations;
  const citedIndices = new Set(citations.flatMap((c) => c.refIndices));
  const agentTargets = agentAvailable && onRunAgentItem ? refs.filter((ref) => {
    const result = results.get(ref.index);
    return citedIndices.has(ref.index) && result && !result.agent && agentEligible(result);
  }).slice(0, 2) : [];

  function stopAudit() {
    auditAbort.current?.abort();
    auditAbort.current = null;
    setAudit((prev) => (prev ? { ...prev, running: false, stage: "stopped", detail: "已停止联合审计，已完成的部分结果已保留。" } : null));
  }

  /** Multi-Stage 一键联合审计：重点未确认引注 AI 补查 → 自动精选 3 句关键论断流式 RAG 核查 */
  async function runJointAudit() {
    if (auditAbort.current || checking) return;
    const controller = new AbortController();
    auditAbort.current = controller;

    // 1. 找出正文中实际引用到、且适合 AI 追查的参考文献（最多 2 条）
    const auditResults = new Map(results);
    let claimTargets = pendingClaims.slice(0, 3);
    if (!agentTargets.length && !claimTargets.length) {
      auditAbort.current = null;
      setAudit({
        running: false,
        stage: "done",
        detail: "当前可自动核查的论断已处理。其余句子可在核验书目或提供原文后继续。",
        agentTried: 0,
        agentConfirmed: 0,
        claimsTotal: 0,
        claimsDone: 0,
      });
      return;
    }

    let state: JointAuditState = {
      running: true,
      stage: agentTargets.length ? "agent" : "claims",
      detail: agentTargets.length
        ? `阶段 2/3 · AI 检索 Agent 正在补查正文中引用的 ${agentTargets.length} 条未确认文献…`
        : `阶段 3/3 · 正在对 ${claimTargets.length} ${unit}关键论断执行开放全文 RAG 核查…`,
      agentTried: 0,
      agentConfirmed: 0,
      claimsTotal: claimTargets.length,
      claimsDone: 0,
    };
    setAudit(state);

    try {
      for (const target of agentTargets) {
        if (controller.signal.aborted) break;
        state = { ...state, detail: `阶段 2/3 · AI Agent 追查 ${referenceLabel(target)} ${target.titleGuess || target.raw.slice(0, 28)}…` };
        setAudit(state);
        const outcome = await onRunAgentItem!(target, controller.signal);
        if (controller.signal.aborted) break;
        if (outcome.result) auditResults.set(target.index, outcome.result);
        state = {
          ...state,
          agentTried: state.agentTried + 1,
          agentConfirmed: state.agentConfirmed + (outcome.status === "confirmed" ? 1 : 0),
        };
        setAudit(state);
      }

      if (agentTargets.length) claimTargets = selectAuditClaims(citations, refs, auditResults, 3, claimAudits);
      state = { ...state, claimsTotal: claimTargets.length };
      for (let i = 0; i < claimTargets.length; i++) {
        if (controller.signal.aborted) break;
        const target = claimTargets[i];
        const refLabel = referenceLabel(refMap.get(target.refIndex)!);
        setSelection({ id: target.citation.id, marker: target.context?.marker });
        state = {
          ...state,
          stage: "claims",
          detail: `阶段 3/3 · RAG 论断核查 (${i + 1}/${claimTargets.length})：核对 ${refLabel} 对应论断…`,
        };
        setAudit(state);

        const { result: claimResult, rateLimited } = await requestAuditClaim(target.claim, target.doi, target.context, controller.signal, (label) => {
          if (!controller.signal.aborted) setAudit((curr) => curr && ({ ...curr, detail: `论断 ${i + 1}/${claimTargets.length} · ${refLabel} · ${label}` }));
        });
        if (controller.signal.aborted) break;
        setCompletedAudits((prev) => new Map(prev).set(target.key, { doi: target.doi, refIndex: target.refIndex, result: claimResult }));
        if (rateLimited) {
          setAudit({ ...state, running: false, stage: "stopped", detail: `已暂停，接口限频。本批已核查 ${state.claimsDone} ${unit}；稍后可继续。 ${claimResult.explanation}` });
          return;
        }
        state = { ...state, claimsDone: state.claimsDone + Number(claimResult.status === "complete") };
        setAudit(state);
      }

      if (!controller.signal.aborted) {
        setAudit({
          ...state,
          running: false,
          stage: "done",
          detail: `本批已核查 ${state.claimsDone}/${state.claimsTotal} ${unit}。${state.claimsDone < state.claimsTotal ? "未完成项已保留，可继续核查。" : ""}${state.agentTried ? ` AI 补查确认 ${state.agentConfirmed}/${state.agentTried} 条书目。` : ""}`,
        });
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setAudit({
        ...state,
        running: false,
        stage: "stopped",
        error: formatClientError(err, "联合审计未完整结束，请稍后重试。"),
        detail: "联合审计中途出错，已完成的结果已保留。",
      });
    } finally {
      if (auditAbort.current === controller) auditAbort.current = null;
    }
  }

  function downloadJointReport() {
    const md = buildPaperAuditReport({
      title,
      body,
      refs,
      results,
      citations,
      claimAudits,
      consistency,
      agentConfirmedCount: [...results.values()].filter((r) => r.agent?.outcome === "confirmed").length,
    });
    saveFile(reportHtml(md, `论文引用联合审计报告-${title}`), "text/html;charset=utf-8", `论文联合审计报告-${localDate()}.html`);
  }

  function markerColor(refIndices: number[]): { color: string; stamp: string; alert: boolean } {
    const verdicts = refIndices.map((idx) => results.get(idx)?.verdict).filter((v): v is Verdict => Boolean(v));
    if (!verdicts.length) return { color: "var(--color-ink-soft)", stamp: "待检", alert: false };
    const priority: Verdict[] = ["retracted", "not_found", "mismatch", "concern", "near_match", "unverifiable", "error", "verified"];
    const worst = priority.find((v) => verdicts.includes(v)) ?? verdicts[0];
    return {
      color: VERDICT_META[worst].color,
      stamp: worst === "verified" ? "✓" : VERDICT_META[worst].stamp,
      alert: ALERT_VERDICTS.includes(worst),
    };
  }

  const completedClaimCount = [...claimAudits.values()].filter((c) => c.result.status === "complete").length;
  const needsSource = groupMap.size - completedClaimCount - pendingClaims.length;
  const unit = [...groupMap.values()].some(g => g.scope === "clause") ? "项" : "句";
  const checkedRefCount = [...results.values()].filter((r) => r.verdict !== "error").length;

  return (
    <section ref={panelRef} tabIndex={-1} aria-label="论文正文引注联动" className="card enter scroll-mt-24 overflow-hidden focus-visible:outline-seal">
      {/* 顶栏：标题、双视图切换、一键联合审计与报告导出 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-hair bg-paper/55 px-5 py-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <IconBook className="shrink-0 text-[17px] text-seal" />
          <div className="min-w-0">
            <h3 className="truncate font-serif text-[16px] font-bold text-ink">正文红笔批注工作台 · {title}</h3>
            <p className="text-[12px] text-ink-faint">
              {citations.length > 0 ? (
                <>
                  自动关联 <b className="tabular font-semibold text-ink">{citations.length}</b> 句含引注正文
                  {results.size > 0 && alertCitations.length > 0 && (
                    <> · <b className="tabular font-semibold text-seal">{alertCitations.length}</b> 句涉及异常引文</>
                  )}
                  {results.size > 0 && (
                    <> · 已核查 {completedClaimCount} {unit} · 可继续 {pendingClaims.length} {unit} · 需核验书目或补原文 {needsSource} {unit}</>
                  )}
                </>
              ) : (
                <>
                  当前批次暂无正文引注匹配
                  {isPartialBatch && totalImportedRefs ? <> · 分批体检（当前 {refs.length} / 原导入 {totalImportedRefs} 条）</> : null}
                  {consistency.totalIssues > 0 ? <> · 检出 <b className="tabular font-semibold text-amber">{consistency.totalIssues}</b> 处双向交叉提示</> : null}
                </>
              )}
            </p>
          </div>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {/* 视图切换：红笔批注双栏 vs 引注句清单 */}
          <div role="group" aria-label="正文视图切换" className="inline-grid grid-cols-2 rounded-full border border-rule bg-paper-deep/70 p-0.5 text-[12px]">
            <button
              type="button"
              onClick={() => setView("annotated")}
              className={`rounded-full px-2.5 py-1 transition focus-visible:outline-2 focus-visible:outline-seal ${view === "annotated" ? "bg-card font-semibold text-ink shadow-xs" : "text-ink-soft hover:text-ink"}`}
            >
              红笔批注
            </button>
            <button
              type="button"
              onClick={() => setView("list")}
              className={`rounded-full px-2.5 py-1 transition focus-visible:outline-2 focus-visible:outline-seal ${view === "list" ? "bg-card font-semibold text-ink shadow-xs" : "text-ink-soft hover:text-ink"}`}
            >
              引注清单
            </button>
          </div>

          {results.size === 0 && !checking && onStartCheck && (
            <button
              type="button"
              onClick={onStartCheck}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-seal px-3 text-[12.5px] font-semibold text-card transition hover:bg-seal-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal"
            >
              开始书目体检
              <IconArrow className="text-[13px]" />
            </button>
          )}

          {results.size > 0 && (
            audit?.running ? (
              <button
                type="button"
                onClick={stopAudit}
                className="inline-flex h-8 items-center gap-1 rounded-full border border-seal/40 bg-card px-3 text-[12.5px] font-medium text-seal transition hover:bg-seal/5 focus-visible:outline-2 focus-visible:outline-seal"
              >
                <IconStop className="text-[13px]" />
                停止审计
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void runJointAudit()}
                disabled={checking || (!pendingClaims.length && !agentTargets.length)}
                title={`每次最多核查 3 ${unit}，优先处理未查论断，再重试未完成项。`}
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-seal px-3 text-[12.5px] font-semibold text-card transition hover:bg-seal-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal disabled:opacity-50"
              >
                <IconSpark className="text-[13px]" />
                {claimAudits.size && pendingClaims.length ? `继续核查（${Math.min(3, pendingClaims.length)} ${unit}）` : "一键联合审计"}
              </button>
            )
          )}

          {results.size > 0 && (
            <button
              type="button"
              onClick={downloadJointReport}
              title="导出含书目真实性与正文论断核查结果的双维审计网页报告（可打印为 PDF）"
              className="inline-flex h-8 items-center gap-1 rounded-full border border-rule bg-card px-2.5 text-[12px] text-ink-soft transition hover:border-seal/45 hover:text-seal focus-visible:outline-2 focus-visible:outline-seal"
            >
              <IconDownload className="text-[13px]" />
              联合报告
            </button>
          )}

          <button
            type="button"
            onClick={() => { stopAudit(); onClear(); }}
            className="inline-flex h-8 items-center rounded-full px-2 text-[12px] text-ink-faint transition hover:bg-paper-deep/70 hover:text-ink focus-visible:outline-2 focus-visible:outline-seal"
          >
            关闭
          </button>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="inline-flex h-8 items-center gap-1 rounded-full px-2 text-[12px] text-ink-soft transition hover:bg-paper-deep/70 hover:text-ink focus-visible:outline-2 focus-visible:outline-seal"
          >
            {open ? "收起" : "展开"}
            <IconChevron className={`text-[14px] transition-transform duration-300 ${open ? "rotate-180" : ""}`} />
          </button>
        </div>
      </div>

      {/* Multi-Stage 联合审计进度条 */}
      {audit && (
        <div role="status" aria-live="polite" className="border-b border-hair bg-seal/[0.03] px-5 py-2.5 text-[12.5px]">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ink-soft">
            <span className="inline-flex items-center gap-1 font-medium text-jade">
              <IconBook className="text-[13px]" />1. 书目核验 ({checkedRefCount}/{refs.length})
            </span>
            <span className={audit.stage === "agent" ? "font-semibold text-seal" : audit.agentTried > 0 ? "text-jade" : "text-ink-faint"}>
              2. AI 补查 Agent ({audit.agentConfirmed}/{audit.agentTried})
            </span>
            <span className={audit.stage === "claims" ? "font-semibold text-seal" : audit.claimsDone > 0 ? "text-jade" : "text-ink-faint"}>
              3. RAG 论断对齐 ({audit.claimsDone}/{audit.claimsTotal})
            </span>
          </div>
          <p className={`mt-1 leading-6 ${audit.error ? "text-seal" : "text-ink-soft"}`}>
            {audit.detail}{audit.running && <span className="animate-blink">▍</span>}
          </p>
        </div>
      )}

      <div className="collapsible" data-open={open} inert={!open}>
        <div className="min-w-0">
          {/* 确定性双向交叉体检条：0 问题只显示一行碧玉印章；有问题时展示分类胶囊与可折叠跳转清单 */}
          {consistency.consistent ? (
            <div aria-label="双向交叉体检" className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-hair bg-jade/[0.04] px-5 py-2 text-[12px]">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-jade/30 bg-card px-2.5 py-0.5 font-medium text-jade">
                <IconCheck className="text-[13px]" />
                {isPartialBatch ? "当前批次双向一致" : "正文与文末双向一致"}
              </span>
              <span className="text-ink-faint">
                {isPartialBatch
                  ? `分批体检模式（当前 ${refs.length} / 原导入 ${totalImportedRefs} 条）· 已自动豁免其余批次编号的漏列提示`
                  : "双向交叉体检 · 未检出漏列、未引、乱序或重复著录"}
              </span>
            </div>
          ) : (
            <div aria-label="双向交叉体检" className="border-b border-hair bg-paper/45 px-5 py-2.5 text-[12px]">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                  <IconShield className="text-[14px] text-seal" />
                  双向交叉体检
                </span>
                {isPartialBatch && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber/35 bg-card px-2 py-0.5 text-[11.5px] font-medium text-amber">
                    分批体检（当前 {refs.length}/{totalImportedRefs} 条）· 仅覆盖本批
                  </span>
                )}
                {consistency.orphanInText.length > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-seal/35 bg-seal/[0.08] px-2 py-0.5 font-medium text-seal">
                    正文漏列 <b className="font-mono tabular">{consistency.orphanInText.length}</b>
                  </span>
                )}
                {consistency.uncitedBibliography.length > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber/35 bg-amber/[0.08] px-2 py-0.5 font-medium text-amber">
                    文末未引 <b className="font-mono tabular">{consistency.uncitedBibliography.length}</b>
                  </span>
                )}
                {consistency.outOfOrder.length > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber/35 bg-amber/[0.08] px-2 py-0.5 font-medium text-amber">
                    顺序乱序 <b className="font-mono tabular">{consistency.outOfOrder.length}</b>
                  </span>
                )}
                {consistency.duplicateRefs.length > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-seal/35 bg-seal/[0.08] px-2 py-0.5 font-medium text-seal">
                    重复著录 <b className="font-mono tabular">{consistency.duplicateRefs.length}</b>
                  </span>
                )}
                <button
                  type="button"
                  aria-expanded={consistencyOpen}
                  onClick={() => setConsistencyOpen((v) => !v)}
                  className="ml-auto inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11.5px] text-ink-soft transition hover:bg-paper-deep/70 hover:text-ink focus-visible:outline-2 focus-visible:outline-seal"
                >
                  {consistencyOpen ? "收起明细" : "展开明细"}
                  <IconChevron className={`text-[13px] transition-transform duration-300 ${consistencyOpen ? "rotate-180" : ""}`} />
                </button>
              </div>

              <div className="collapsible" data-open={consistencyOpen} inert={!consistencyOpen}>
                <div className="min-w-0">
                  <div className="relative mt-2 border-t border-hair/80">
                    <div className="max-h-56 space-y-2 overflow-y-auto pb-4 pt-2 text-[12px] leading-6">
                    {consistency.orphanInText.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="shrink-0 font-medium text-seal">正文引用但文末漏列：</span>
                        {consistency.orphanInText.map((item) => (
                          <span
                            key={item.citedNumber}
                            title={`正文首次出现：${item.excerpt}`}
                            className="inline-flex items-center gap-1 rounded-md border border-seal/35 bg-card px-1.5 py-0.5 font-mono text-[11.5px] font-semibold text-seal"
                          >
                            [{item.citedNumber}]
                            {item.occurrences > 1 && <span className="text-[10.5px] font-normal text-seal/80">×{item.occurrences}</span>}
                          </span>
                        ))}
                      </div>
                    )}

                    {consistency.uncitedBibliography.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="shrink-0 font-medium text-amber">参考文献列了但正文未引：</span>
                        {consistency.uncitedBibliography.map((item) => (
                          <button
                            key={item.refIndex}
                            type="button"
                            disabled={!hasResultCards}
                            onClick={() => onFocusRef(item.refIndex)}
                            title={hasResultCards ? `点击定位到 ${item.label} 文献卡：${item.preview}` : `开始书目体检后可定位 ${item.label}：${item.preview}`}
                            className="inline-flex items-center rounded-md border border-amber/35 bg-card px-1.5 py-0.5 font-mono text-[11.5px] font-semibold text-amber transition hover:-translate-y-px hover:border-seal/55 hover:text-seal focus-visible:outline-2 focus-visible:outline-seal disabled:cursor-default disabled:hover:translate-y-0 disabled:hover:border-amber/35 disabled:hover:text-amber"
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                    )}

                    {consistency.outOfOrder.length > 0 && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="shrink-0 font-medium text-amber">首次出现顺序乱序：</span>
                        {consistency.outOfOrder.map((item) => (
                          <span
                            key={`${item.citedNumber}-${item.precededByNumber}`}
                            title={`正文位置：${item.excerpt}`}
                            className="inline-flex items-center gap-1 text-ink-soft"
                          >
                            {item.refIndex !== undefined ? (
                              <button
                                type="button"
                                disabled={!hasResultCards}
                                onClick={() => onFocusRef(item.refIndex!)}
                                title={hasResultCards ? `点击定位到 [${item.citedNumber}] 文献卡` : "开始书目体检后可定位对应文献卡"}
                                className="rounded-md border border-amber/35 bg-card px-1.5 py-0.5 font-mono text-[11.5px] font-semibold text-amber transition hover:border-seal/55 hover:text-seal focus-visible:outline-2 focus-visible:outline-seal disabled:cursor-default"
                              >
                                [{item.citedNumber}]
                              </button>
                            ) : (
                              <span className="font-mono font-semibold text-amber">[{item.citedNumber}]</span>
                            )}
                            <span className="text-[11.5px] text-ink-faint">晚于</span>
                            {item.precededByRefIndex !== undefined ? (
                              <button
                                type="button"
                                disabled={!hasResultCards}
                                onClick={() => onFocusRef(item.precededByRefIndex!)}
                                title={hasResultCards ? `点击定位到 [${item.precededByNumber}] 文献卡` : "开始书目体检后可定位对应文献卡"}
                                className="rounded-md border border-rule bg-card px-1.5 py-0.5 font-mono text-[11.5px] font-semibold text-ink-soft transition hover:border-seal/55 hover:text-seal focus-visible:outline-2 focus-visible:outline-seal disabled:cursor-default"
                              >
                                [{item.precededByNumber}]
                              </button>
                            ) : (
                              <span className="font-mono font-semibold text-ink-soft">[{item.precededByNumber}]</span>
                            )}
                          </span>
                        ))}
                      </div>
                    )}

                    {consistency.duplicateRefs.length > 0 && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="shrink-0 font-medium text-seal">疑似重复著录：</span>
                        {consistency.duplicateRefs.map((item) => (
                          <span key={`${item.firstRefIndex}-${item.secondRefIndex}`} className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 text-ink-soft">
                            <button
                              type="button"
                              disabled={!hasResultCards}
                              onClick={() => onFocusRef(item.firstRefIndex)}
                              title={hasResultCards ? `点击定位到 ${item.firstLabel} 文献卡` : "开始书目体检后可定位对应文献卡"}
                              className="rounded-md border border-seal/35 bg-card px-1.5 py-0.5 font-mono text-[11.5px] font-semibold text-seal transition hover:border-seal hover:bg-seal/5 focus-visible:outline-2 focus-visible:outline-seal disabled:cursor-default"
                            >
                              {item.firstLabel}
                            </button>
                            <span aria-hidden className="text-ink-faint">↔</span>
                            <button
                              type="button"
                              disabled={!hasResultCards}
                              onClick={() => onFocusRef(item.secondRefIndex)}
                              title={hasResultCards ? `点击定位到 ${item.secondLabel} 文献卡` : "开始书目体检后可定位对应文献卡"}
                              className="rounded-md border border-seal/35 bg-card px-1.5 py-0.5 font-mono text-[11.5px] font-semibold text-seal transition hover:border-seal hover:bg-seal/5 focus-visible:outline-2 focus-visible:outline-seal disabled:cursor-default"
                            >
                              {item.secondLabel}
                            </button>
                            <span className="max-w-[15rem] truncate text-[11.5px] text-ink-faint sm:max-w-[26rem]" title={item.titlePreview}>
                              （{item.reason === "same_doi" ? `同 DOI ${item.doi}` : "题名重复"} · {item.titlePreview}）
                            </span>
                          </span>
                        ))}
                      </div>
                    )}
                    </div>
                    <div
                      aria-hidden
                      className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-paper/90 to-transparent"
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {view === "annotated" ? (
            /* 双栏红笔批注视图：左栏宣纸原文 + 行内彩色引注印章，右栏朱笔审稿批注卡 */
            <div className="grid divide-y divide-hair lg:grid-cols-[1.25fr_0.95fr] lg:divide-x lg:divide-y-0">
              <div
                tabIndex={0}
                aria-label="论文正文红笔批注区"
                className="min-w-0 max-h-[28rem] space-y-3.5 overflow-y-auto bg-card px-5 py-4 focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-seal sm:px-6"
              >
                <p className="text-[11.5px] text-ink-faint">
                  {citations.length > 0
                    ? "点击正文中的彩色引注印章，即可查看书目真伪与论断证据批注。"
                    : "当前批次的参考文献尚未在正文段落中匹配到对应引注标记；可查看上方双向交叉体检明细。"}
                </p>
                <div className="space-y-3.5 border-l-2 border-seal/20 pl-4 font-serif text-[14.5px] leading-8 text-ink">
                  {paragraphs.map((para) => (
                    <p key={para.paragraphIndex} className="break-words">
                      {para.segments.map((seg, idx) => {
                        if (seg.kind === "text") return <span key={idx}>{seg.text}</span>;
                        const { color, stamp, alert } = markerColor(seg.refIndices);
                        const selected = seg.citationId === activeId && (!activeMarker || activeMarker === seg.text);
                        const checked = auditsFor(seg.citationId, seg.text)[0];
                        const claimAudit = checked && seg.refIndices.includes(checked.refIndex) ? checked.result : undefined;
                        return (
                          <button
                            key={idx}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => {
                              setSelection({ id: seg.citationId, marker: seg.text });
                              if (typeof window !== "undefined" && window.innerWidth < 1024) {
                                requestAnimationFrame(() => annotationRef.current?.scrollIntoView({ behavior: scrollBehavior(), block: "nearest" }));
                              }
                            }}
                            className={`mx-0.5 inline-flex items-center gap-1 rounded-md border px-1.5 py-0 align-baseline font-sans text-[12px] leading-5 transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-seal ${
                              selected ? "ring-2 ring-seal/35" : "hover:-translate-y-px"
                            } ${alert ? "underline decoration-wavy decoration-seal/60 underline-offset-2" : ""}`}
                            style={{
                              borderColor: `color-mix(in srgb, ${color} 45%, transparent)`,
                              color,
                              backgroundColor: `color-mix(in srgb, ${color} ${selected ? "14%" : "7%"}, var(--color-card))`,
                            }}
                          >
                            <span className="font-mono font-semibold">{seg.text}</span>
                            <span className="text-[11px]">{stamp}</span>
                            {claimAudit?.status === "complete" && claimAudit.verdict && (
                              <span
                                className="rounded px-1 text-[10px] font-semibold text-card"
                                style={{ backgroundColor: CLAIM_COLORS[claimAudit.verdict] }}
                              >
                                {CLAIM_LABELS[claimAudit.verdict].slice(0, 2)}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </p>
                  ))}
                </div>
              </div>

              {/* 右侧朱笔批注审稿栏 */}
              <div ref={annotationRef} aria-live="polite" className="min-w-0 bg-paper/45 p-5">
                {activeCite ? (() => {
                  const indices = activeMarker ? activeCite.markerRefIndices?.[activeMarker] ?? activeCite.refIndices : activeCite.refIndices;
                  const linked = linkedSources(indices);
                  const checkedItems = auditsFor(activeCite.id, activeMarker);

                  return (
                    <div className="min-w-0 space-y-4">
                      <div>
                        <p className="text-[11.5px] font-semibold tracking-wider text-seal">选中批注句 · {activeMarker ?? activeCite.markers.join(" ")}</p>
                        <blockquote className="mt-1.5 break-words border-l-2 border-seal/45 pl-3 font-serif text-[14px] leading-7 text-ink">
                          {activeCite.sentence}
                        </blockquote>
                      </div>

                      <div className="space-y-2">
                        <p className="text-[12px] font-semibold text-ink-soft">① 关联参考文献核验</p>
                        {linked.map(({ idx, ref, result }) => {
                          const meta = result ? VERDICT_META[result.verdict] : null;
                          return (
                            <div key={idx} className="rounded-xl border border-hair bg-card p-3 text-[12.5px]">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-semibold" style={{ color: meta?.color ?? "var(--color-ink-soft)" }}>
                                  {referenceLabel(ref)} {meta ? meta.label : "尚未执行体检"}
                                </span>
                                {hasResultCards && <button
                                  type="button"
                                  onClick={() => onFocusRef(idx)}
                                  className="rounded-sm text-[12px] text-ink-faint underline decoration-dotted underline-offset-4 hover:text-seal focus-visible:outline-2 focus-visible:outline-seal"
                                >
                                  定位文献卡 ↓
                                </button>}
                              </div>
                              <p className="mt-1 line-clamp-2 break-words text-ink-soft">{result?.summary ?? ref?.raw}</p>
                              {result && result.issues.length > 0 && (
                                <p className="mt-1 text-seal">• {result.issues[0]}</p>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      <div className="min-w-0 space-y-2">
                        <p className="text-[12px] font-semibold text-ink-soft">② 正文论断证据对齐</p>
                        {checkedItems.length ? checkedItems.map(checked => {
                          const claimAudit = checked.result;
                          return <div key={claimAudit.claim} className="rounded-xl border border-hair bg-card p-3 text-[12.5px] leading-6">
                            <p
                              className="font-serif text-[15px] font-bold"
                              style={{ color: claimAudit.verdict ? CLAIM_COLORS[claimAudit.verdict] : "var(--color-slate)" }}
                            >
                              {claimAudit.status === "complete" && claimAudit.verdict ? CLAIM_LABELS[claimAudit.verdict] : "核查未完成"}
                            </p>
                            {claimAudit.claim !== activeCite.cleanClaim && <p className="mt-1 text-ink">{claimAudit.claim}</p>}
                            <p className="mt-1 text-ink-soft">{claimAudit.explanation}</p>
                            <p className="mt-1 break-all text-[11.5px] text-ink-faint">核查来源：{checked?.doi}</p>
                            <p className="mt-1 text-[11.5px] text-ink-faint">范围：{claimScopeLabel(claimAudit)}</p>
                            {claimAudit.citations[0] && (
                              <blockquote className="mt-2 border-l-2 border-seal/45 bg-paper/60 px-2.5 py-1.5 text-[12px] text-ink-soft">
                                “{claimAudit.citations[0].quote}”
                              </blockquote>
                            )}
                          </div>;
                        }) : (
                          <p className="text-[12.5px] leading-6 text-ink-faint">
                            {results.size > 0
                              ? "可点上方「一键联合审计」批量核查，或点下方按钮进入论断核查台深度精查与修订复核。"
                              : "请先点击「开始体检」完成书目核验，或直接带着本句进入论断核查台。"}
                          </p>
                        )}
                        <CheckSource key={`${activeCite.id}-${activeMarker ?? ""}`} sources={linked} citation={activeCite} marker={activeMarker} onCheckClaim={onCheckClaim} />
                      </div>
                    </div>
                  );
                })() : (
                  <div className="space-y-2 text-[13px] leading-6 text-ink-soft">
                    <p className="text-[11.5px] font-semibold tracking-wider text-ink-faint">当前批次暂无可批注引注句</p>
                    <p>
                      {isPartialBatch && totalImportedRefs
                        ? `当前处于分批体检模式（${refs.length} / ${totalImportedRefs} 条），正文中未识别到指向当前批次参考文献的引注标记。`
                        : "正文中未识别到指向当前参考文献列表的引注标记。"}
                    </p>
                    {consistency.uncitedBibliography.length > 0 && (
                      <p className="text-[12.5px] text-amber">
                        上方双向交叉体检已标出 {consistency.uncitedBibliography.length} 条文末未引文献，可展开明细核对或核验书目真伪。
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : (
            /* 引注句清单视图 */
            <div>
              {results.size > 0 && alertCitations.length > 0 && (
                <div className="flex items-center justify-end border-b border-hair bg-paper/30 px-5 py-2">
                  <button
                    type="button"
                    onClick={() => setOnlyAlerts((v) => !v)}
                    className={`inline-flex h-7 items-center rounded-full border px-3 text-[12px] transition focus-visible:outline-2 focus-visible:outline-seal ${
                      onlyAlerts ? "border-seal bg-seal text-card" : "border-rule bg-card text-ink-soft hover:border-seal/50 hover:text-seal"
                    }`}
                  >
                    {onlyAlerts ? `仅看异常句 (${alertCitations.length})` : `筛出异常句 (${alertCitations.length})`}
                  </button>
                </div>
              )}
              <ul className="divide-y divide-hair">
                {shownList.map((item) => {
                  const linked = linkedSources(item.refIndices);
                  const hasAlert = linked.some((l) => l.result && ALERT_VERDICTS.includes(l.result.verdict));

                  return (
                    <li key={item.id} className={`px-5 py-3.5 transition-colors hover:bg-paper/40 ${hasAlert ? "bg-seal/[0.02]" : ""}`}>
                      <p className="break-words font-serif text-[14.5px] leading-7 text-ink">{item.sentence}</p>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        {linked.map(({ idx, ref, result }) => {
                          const meta = result ? VERDICT_META[result.verdict] : null;
                          return (
                            <button
                              key={idx}
                              type="button"
                              disabled={!hasResultCards}
                              onClick={() => onFocusRef(idx)}
                              title={result ? `${meta?.label}：${result.summary}` : hasResultCards ? "点击定位到下方参考文献卡片" : ref.raw}
                              className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] transition hover:-translate-y-px focus-visible:outline-2 focus-visible:outline-seal"
                              style={{
                                borderColor: meta ? `color-mix(in srgb, ${meta.color} 38%, transparent)` : "var(--color-rule)",
                                color: meta?.color ?? "var(--color-ink-soft)",
                                backgroundColor: meta ? `color-mix(in srgb, ${meta.color} 6%, var(--color-card))` : "var(--color-card)",
                              }}
                            >
                              <span className="font-mono font-semibold">{referenceLabel(ref)}</span>
                              <span>{meta ? meta.stamp : "待体检"}</span>
                            </button>
                          );
                        })}
                        {auditsFor(item.id).map(({ refIndex, result: claimAudit }) => claimAudit.status === "complete" && claimAudit.verdict && (
                          <span
                            key={claimAudit.claim}
                            title={claimAudit.claim}
                            className="rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold text-card"
                            style={{ backgroundColor: CLAIM_COLORS[claimAudit.verdict] }}
                          >
                            {claimAudit.claim !== item.cleanClaim ? "分句" : "论断"}：{CLAIM_LABELS[claimAudit.verdict]}（{referenceLabel(refMap.get(refIndex)!)}）
                          </span>
                        ))}
                        <CheckSource sources={linked} citation={item} onCheckClaim={onCheckClaim} />
                      </div>
                    </li>
                  );
                })}
              </ul>
              {shownList.length === 0 && (
                <p className="px-5 py-6 text-center text-[13px] text-ink-faint">
                  {citations.length === 0
                    ? "当前批次的参考文献在正文中未匹配到引注句；请查看上方双向交叉体检明细。"
                    : "当前筛选条件下没有正文引注句。"}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
