"use client";

import dynamic from "next/dynamic";
import { useDeferredValue, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { inkDrop, scrollBehavior, useCountUp } from "@/lib/motion";
import { RUN_STARTED, TRY_SAMPLE } from "@/lib/onboarding";
import { VERDICT_META } from "@/lib/verdict-meta";
import type { InTextCitation } from "@/lib/documents/in-text";
import { clearRefHistory, getRefHistoryServerSnapshot, getRefHistorySnapshot, removeRefHistory, saveRefHistory, subscribeRefHistory, type RefHistoryEntry } from "@/lib/history";
import type { CheckEvent, ParsedRef, RefKind, RefResult, Verdict } from "@/lib/verify/types";
import { AGENT_BATCH_SIZE, ATTENTION_VERDICTS, type Filter } from "@/lib/report-constants";
import type { AgentRunState } from "./result-card";
import type { AgentBatchState } from "./agent-batch";
import type { ClaimHandoff } from "./claim-checker";
import { Stamp } from "./seal";
import { DocumentImport } from "./document-import";
import { IconArrow, IconBook, IconCheck, IconChevron, IconHistory, IconShield, IconSpark, IconStop } from "./icons";
import { isSubstantialPasteSelection, shouldDetachManuscript } from "./manuscript-session";
import { formatClientError } from "./network-error";

// 按需懒加载体检结果、红笔批注与 AI 批量追查面板：首屏仅渲染轻输入台，保持移动端低 TBT 与小传输体积
// 显式 ssr: false 确保 Next.js 16 为每个动态组件提供本地 Suspense 边界且不向首屏写入预加载清单
const ReportSummary = dynamic(() => import("./report-summary").then((mod) => mod.ReportSummary), {
  ssr: false,
  loading: () => <div className="card p-5 text-[13.5px] text-ink-faint">正在加载体检报告总览…</div>,
});
const ResultCard = dynamic(() => import("./result-card").then((mod) => mod.ResultCard), {
  ssr: false,
});
const AgentBatch = dynamic(() => import("./agent-batch").then((mod) => mod.AgentBatch), {
  ssr: false,
});
const ManuscriptPanel = dynamic(() => import("./manuscript-panel").then((mod) => mod.ManuscriptPanel), {
  ssr: false,
  loading: () => <div className="card p-5 text-[13.5px] text-ink-faint">正在加载正文红笔批注工作台…</div>,
});

type ExtractModule = typeof import("@/lib/verify/extract");
type InTextModule = typeof import("@/lib/documents/in-text");
type HiddenModule = typeof import("@/lib/documents/hidden");

const HIDDEN_CHAR_RE = /[\u{E0000}-\u{E007F}\u200B\u2060-\u2064\uFEFF\u180E]/u;

let extractPromise: Promise<ExtractModule> | null = null;
const ensureExtract = () => (extractPromise ??= import("@/lib/verify/extract"));

let inTextPromise: Promise<InTextModule> | null = null;
const ensureInText = () => (inTextPromise ??= import("@/lib/documents/in-text"));

let hiddenPromise: Promise<HiddenModule> | null = null;
const ensureHidden = () => (hiddenPromise ??= import("@/lib/documents/hidden"));

function isAgentEligible(result: RefResult, notRef?: ExtractModule["notReference"]): boolean {
  if (result.parsed && notRef?.(result.parsed)) return false;
  return result.verdict === "unverifiable" || result.verdict === "near_match" || (result.verdict === "mismatch" && result.matchStatus === "candidate");
}

type Phase = "idle" | "running" | "done" | "interrupted";

/** 一条 AI 追查的结果，批量追查据此计数 */
interface AgentOutcome {
  status: "confirmed" | "unchanged" | "failed";
  result?: RefResult;
  toolCalls?: number;
  error?: string;
  /** 被接口限流（429）：批量追查到此为止 */
  limited?: boolean;
}

const KIND_LABEL: Record<RefKind, string> = {
  journal: "期刊",
  conference: "会议",
  book: "图书",
  thesis: "学位论文",
  standard: "标准",
  patent: "专利",
  report: "报告",
  newspaper: "报纸",
  web: "网页",
  legal: "法规",
  presentation: "会议报告",
  archive: "档案手稿",
  software: "软件",
  preprint: "预印本",
  unknown: "其他",
};

interface AttachedManuscript {
  sample?: boolean;
  id: number;
  title: string;
  body: string;
  sourceText: string;
  sourceRefs?: ParsedRef[];
  totalImportedRefs?: number;
}

const MAX_REFS = 80;
const CN_CHECK = "中文期刊到知网、万方、维普核对";
/** 固定首屏清单条目，避免 /api/check 返回后再动态插入行引起移动端换行与 CLS 抖动 */
const CHECKS = ["DOI 是否注册", "题名、作者、年份、期刊是否一致", CN_CHECK, "是否撤稿"];
/** 图例只放常见的六种；关注声明和出错很少见，出现时在结果里有说明 */
const LEGEND: Verdict[] = ["verified", "mismatch", "near_match", "not_found", "retracted", "unverifiable"];
const delay = (ms: number) => ({ "--d": `${ms}ms` }) as CSSProperties;
const PLACEHOLDER = "[1] 作者. 题名[J]. 刊名, 年, 卷(期): 页码.\n[2] Author, A. (2023). Title. Journal, 12(3), 45–67.\n\n每条一行，或用 [1]、1. 这类序号分隔；支持 GB/T 7714、APA、IEEE 等格式，只贴 DOI 也行";
const noSubscribe = () => () => {};
const EMPTY_REFS: ParsedRef[] = [];

export function Checker({
  active = true,
  onCheckClaim,
  onOpenComparison,
  onSourceChange,
}: {
  active?: boolean;
  onCheckClaim?: (payload: Omit<ClaimHandoff, "nonce">) => void;
  onOpenComparison?: () => void;
  onSourceChange?: () => void;
} = {}) {
  // 服务端渲染和水合时为 false，脚本接管后为 true。慢网络（如魔搭）下页面先出现、脚本后到：
  // 这段时间粘贴的文字会在水合时被清空，“载入示例”也点不动（10-19 实测）。所以接管前先禁用输入并提示加载中
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  const [text, setText] = useState("");
  const [manuscript, setManuscript] = useState<AttachedManuscript | null>(null);
  const [importResetKey, setImportResetKey] = useState(0);
  const manuscriptSeq = useRef(0);
  const replacingList = useRef(false);
  const history = useSyncExternalStore(subscribeRefHistory, getRefHistorySnapshot, getRefHistoryServerSnapshot);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [refs, setRefs] = useState<ParsedRef[]>([]);
  const [results, setResults] = useState<Map<number, RefResult>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [freshRun, setFreshRun] = useState(false);
  const [runId, setRunId] = useState(0);
  const [mode, setMode] = useState<"standard" | "ai">("standard");
  const [aiStatus, setAiStatus] = useState<{ available: boolean; model: string } | null>(null);
  const [progress, setProgress] = useState("");
  const [notices, setNotices] = useState<string[]>([]);
  const [agentAvailable, setAgentAvailable] = useState(false);
  const [agentRuns, setAgentRuns] = useState<Map<number, AgentRunState>>(new Map());
  const abortRef = useRef<AbortController | null>(null);
  const phaseRef = useRef<Phase>("idle");
  const agentAborts = useRef(new Map<number, AbortController>());
  // 批量追查：整批进度；batchStop 记录用户是否点了停止（停止时正在查的那条不计入“没查完”）
  const [batch, setBatch] = useState<AgentBatchState | null>(null);
  const batchStop = useRef(false);
  const sessionSeq = useRef(0);
  const reportRef = useRef<HTMLDivElement>(null);
  const [extractMod, setExtractMod] = useState<ExtractModule | null>(null);
  const [inTextMod, setInTextMod] = useState<InTextModule | null>(null);
  const [hiddenMod, setHiddenMod] = useState<HiddenModule | null>(null);

  // 输入框里实时识别条目数（首次粘贴或输入时才按需加载解析器，避免首屏打包 37 KB 解析逻辑）
  const deferredText = useDeferredValue(text);
  const hasHiddenChars = useMemo(() => HIDDEN_CHAR_RE.test(deferredText), [deferredText]);
  useEffect(() => {
    if (!deferredText.trim() || extractMod) return;
    let alive = true;
    void ensureExtract().then((mod) => { if (alive) setExtractMod(mod); });
    return () => { alive = false; };
  }, [deferredText, extractMod]);
  useEffect(() => {
    if (!manuscript || inTextMod) return;
    let alive = true;
    void ensureInText().then((mod) => { if (alive) setInTextMod(mod); });
    return () => { alive = false; };
  }, [manuscript, inTextMod]);
  useEffect(() => {
    if (!hasHiddenChars || hiddenMod) return;
    let alive = true;
    void ensureHidden().then((mod) => { if (alive) setHiddenMod(mod); });
    return () => { alive = false; };
  }, [hasHiddenChars, hiddenMod]);

  const detected = useMemo(
    () => (deferredText.trim() && extractMod ? extractMod.parseReferenceList(deferredText) : EMPTY_REFS),
    [deferredText, extractMod],
  );
  const kindSummary = useMemo(() => {
    const counts = new Map<RefKind, number>();
    for (const r of detected) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${KIND_LABEL[k]} ${n}`).join(" · ");
  }, [detected]);
  // 像正文段落而不像参考文献的条目序号（只提醒，不拦截）
  const prose = useMemo(
    () => (extractMod ? detected.filter(extractMod.notReference).map((r) => r.index) : []),
    [detected, extractMod],
  );
  // 浏览器端即时安全预检：粘贴内容含 Unicode 隐形标签或零宽字符时，不发往服务器即可即时拦截提示
  const pastedHidden = useMemo(() => {
    if (!hasHiddenChars || !hiddenMod) return null;
    return hiddenMod.applyHiddenText(deferredText);
  }, [deferredText, hasHiddenChars, hiddenMod]);
  // 论文正文引注与参考文献实时关联（导入整篇论文或试用示例论文时生效；输入防抖过渡帧沿用上一帧解析结果避免卸载工作台）
  const linkedRefs = refs.length ? refs : detected;
  const inTextCitations = useMemo<InTextCitation[]>(
    () => (manuscript && inTextMod ? inTextMod.extractInTextCitations(manuscript.body, linkedRefs) : []),
    [manuscript, inTextMod, linkedRefs],
  );
  const claimsByRef = useMemo(() => {
    const map = new Map<number, InTextCitation[]>();
    for (const item of inTextCitations) {
      for (const idx of item.refIndices) {
        const list = map.get(idx) ?? [];
        list.push(item);
        map.set(idx, list);
      }
    }
    return map;
  }, [inTextCitations]);

  // 页面上的“开始体检”是否在屏幕里；不在时手机底部显示一个
  const startRef = useRef<HTMLButtonElement>(null);
  const [startVisible, setStartVisible] = useState(true);
  useEffect(() => {
    const el = startRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setStartVisible(entry.isIntersecting), { threshold: 0.6 });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 计时器
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);
  useEffect(() => {
    if (phase !== "running") return;
    const start = Date.now() - elapsedMs;
    const id = setInterval(() => setElapsedMs(Date.now() - start), 100);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  useEffect(() => {
    const agents = agentAborts.current;
    return () => {
      abortRef.current?.abort();
      for (const controller of agents.values()) controller.abort();
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/check", { signal: controller.signal, cache: "no-store" })
      .then(res => res.ok ? res.json() : null)
      .then(status => { if (status && typeof status.available === "boolean") setAiStatus(status); })
      .catch(() => {});
    fetch("/api/agent", { signal: controller.signal, cache: "no-store" })
      .then(res => res.ok ? res.json() : null)
      .then(status => setAgentAvailable(status?.available === true))
      .catch(() => {});
    return () => controller.abort();
  }, []);

  function stopAgents() {
    batchStop.current = true;
    for (const controller of agentAborts.current.values()) controller.abort();
    agentAborts.current.clear();
    setAgentRuns(new Map());
  }

  /** 切换文稿、导入新文件或清空输入时隔离上一篇体检结果，避免跨文稿沿用旧印章与旧 DOI */
  function resetSession(clearImportNotice = true) {
    setFreshRun(false);
    if (clearImportNotice) setImportResetKey((n) => n + 1);
    onSourceChange?.();
    sessionSeq.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    stopAgents();
    setBatch(null);
    setResults(new Map());
    setRefs([]);
    setPhase("idle");
    setError(null);
    setNotices([]);
    setProgress("");
    setFilter("all");
    setElapsedMs(0);
  }

  function editList(nextText: string) {
    const substantialPaste = replacingList.current;
    replacingList.current = false;
    setImportResetKey((n) => n + 1);
    if (phase !== "idle" || manuscript) resetSession(false);
    if (manuscript) {
      const nextRefs = extractMod ? extractMod.parseReferenceList(nextText) : undefined;
      const detach = shouldDetachManuscript({
        baselineRefs: manuscript.sourceRefs,
        baselineText: manuscript.sourceText,
        nextRefs,
        nextText,
        substantialPaste,
        maxSingleBatch: MAX_REFS,
      });
      if (detach) setManuscript(null);
    }
    if (nextText.trim() && !extractMod) void ensureExtract().then(setExtractMod);
    if (HIDDEN_CHAR_RE.test(nextText) && !hiddenMod) void ensureHidden().then(setHiddenMod);
    setText(nextText);
  }

  /** AI 检索单条：每一步实时显示，结束后用规则复核的新结果替换原结论；失败时原结论不变。返回给批量追查计数用 */
  async function runAgent(item: ParsedRef, auditSignal?: AbortSignal): Promise<AgentOutcome> {
    if (agentAborts.current.has(item.index)) return { status: "failed" };
    const controller = new AbortController();
    agentAborts.current.set(item.index, controller);
    const update = (state?: AgentRunState) => setAgentRuns(prev => {
      const next = new Map(prev);
      if (state) next.set(item.index, state);
      else next.delete(item.index);
      return next;
    });
    const steps: AgentRunState["steps"] = [];
    update({ status: "running", steps: [] });
    try {
      const res = await fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raw: item.raw, index: item.index }),
        signal: auditSignal ? AbortSignal.any([controller.signal, auditSignal]) : controller.signal,
      });
      if (!res.ok || !res.body) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw Object.assign(new Error(body.error ?? `请求失败（${res.status}）`), { limited: res.status === 429 });
      }
      const { readAgentStream } = await import("@/lib/agent-stream");
      const result = await readAgentStream(res.body, item.index, event => {
        if (event.type === "step" && agentAborts.current.get(item.index) === controller) {
          steps.push(event.step);
          update({ status: "running", steps: [...steps] });
        }
      });
      if (auditSignal?.aborted || agentAborts.current.get(item.index) !== controller) return { status: "failed" };
      setResults(prev => new Map(prev).set(item.index, result));
      update(undefined);
      return { status: result.agent?.outcome === "confirmed" ? "confirmed" : "unchanged", result, toolCalls: result.agent?.toolCalls ?? 0 };
    } catch (err) {
      const message = formatClientError(err);
      if (agentAborts.current.get(item.index) === controller && !controller.signal.aborted) {
        update(auditSignal?.aborted ? undefined : { status: "failed", steps, error: message });
      }
      return { status: "failed", error: message, limited: (err as { limited?: boolean }).limited === true };
    } finally {
      if (agentAborts.current.get(item.index) === controller) agentAborts.current.delete(item.index);
    }
  }

  /** 批量追查：把待处理条目按顺序逐条交给 AI（接口限每个访客每分钟 6 次，一批最多 6 条），每条的步骤显示在各自卡片上 */
  async function runBatch(items: ParsedRef[]) {
    const queue = items.slice(0, AGENT_BATCH_SIZE);
    if (!queue.length || batch?.running) return;
    batchStop.current = false;
    const session = sessionSeq.current;
    let state: AgentBatchState = { running: true, total: queue.length, done: 0, confirmed: 0, unchanged: 0, failed: 0, toolCalls: 0 };
    setBatch(state);
    const ext = extractMod ?? await ensureExtract();
    for (const item of queue) {
      if (batchStop.current) break;
      setBatch(state = { ...state, current: item.index, currentPrintedNumber: ext.printedReferenceNumber(item) });
      const outcome = await runAgent(item);
      if (session !== sessionSeq.current) return;
      if (batchStop.current) break;
      state = {
        ...state,
        done: state.done + 1,
        confirmed: state.confirmed + (outcome.status === "confirmed" ? 1 : 0),
        unchanged: state.unchanged + (outcome.status === "unchanged" ? 1 : 0),
        failed: state.failed + (outcome.status === "failed" ? 1 : 0),
        toolCalls: state.toolCalls + (outcome.toolCalls ?? 0),
      };
      setBatch(state);
      if (outcome.limited) {
        state = { ...state, stopped: ` 已触发访问限制（${outcome.error}），等一分钟再继续。` };
        break;
      }
    }
    if (batchStop.current && !state.stopped) state = { ...state, stopped: " 已停止，没查的条目结论不变。" };
    setBatch({ ...state, running: false, current: undefined });
  }

  function handle(event: CheckEvent) {
    switch (event.type) {
      case "phase":
        setProgress(event.message);
        break;
      case "notice":
        setNotices(prev => [...prev, event.message]);
        break;
      case "meta":
        setRefs(event.refs);
        break;
      case "result":
        setResults((prev) => new Map(prev).set(event.result.index, event.result));
        break;
      case "done":
        setElapsedMs(event.stats.ms);
        break;
      case "fatal":
        setError(event.message);
        break;
    }
  }

  async function run(submittedText = text, sourceManuscript = manuscript) {
    setFreshRun(true);
    window.dispatchEvent(new Event(RUN_STARTED));
    setImportResetKey((n) => n + 1);
    onSourceChange?.();
    sessionSeq.current++;
    abortRef.current?.abort();
    stopAgents();
    setBatch(null);
    const controller = new AbortController();
    abortRef.current = controller;
    setError(null);
    setNotices([]);
    setProgress(mode === "ai" ? "正在准备 AI 辅助解析…" : "正在提交参考文献…");
    setResults(new Map());
    setRefs([]);
    setFilter("all");
    setElapsedMs(0);
    setRunId((n) => n + 1);
    setPhase("running");
    // 在 /api/check 首包返回前并行预热结果组件分片，既不影响首屏体积，又避免首个结果闪烁
    void import("./report-summary");
    void import("./result-card");
    requestAnimationFrame(() => reportRef.current?.scrollIntoView({ behavior: scrollBehavior(), block: "start" }));

    let completed = false;
    let streamRefs: ParsedRef[] = [];
    const streamResults = new Map<number, RefResult>();
    let streamMs = 0;
    let streamCounts: Partial<Record<Verdict, number>> = {};
    try {
      const res = await fetch("/api/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: submittedText, mode }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `请求失败（${res.status}）`);
      }
      const { readCheckStream } = await import("@/lib/check-stream");
      await readCheckStream(res.body, event => {
        if (abortRef.current !== controller || controller.signal.aborted) return;
        if (event.type === "meta") streamRefs = event.refs;
        else if (event.type === "result") streamResults.set(event.result.index, event.result);
        else if (event.type === "done") {
          streamMs = event.stats.ms;
          streamCounts = event.stats.counts;
        }
        handle(event);
      });
      if (abortRef.current !== controller) return;
      controller.signal.throwIfAborted();
      completed = true;
      if (streamRefs.length > 0 && streamResults.size > 0) {
        const ordered = streamRefs.map((r) => streamResults.get(r.index)).filter((r): r is RefResult => Boolean(r));
        const label = sourceManuscript?.title || streamRefs[0]?.titleGuess || streamRefs[0]?.raw.slice(0, 36) || `参考文献 ${streamRefs.length} 条`;
        saveRefHistory({
          label,
          inputText: submittedText,
          manuscriptTitle: sourceManuscript?.title,
          manuscriptBody: sourceManuscript?.body,
          manuscriptTotalRefs:
            sourceManuscript?.totalImportedRefs && sourceManuscript.totalImportedRefs > streamRefs.length
              ? sourceManuscript.totalImportedRefs
              : undefined,
          refs: streamRefs,
          results: ordered,
          elapsedMs: streamMs,
          counts: streamCounts,
        });
      }
    } catch (err) {
      if (abortRef.current === controller) setError(controller.signal.aborted ? "已停止核查。尚未返回的条目没有结论，可重新开始。" : formatClientError(err));
    } finally {
      if (abortRef.current === controller) {
        setPhase(completed ? "done" : "interrupted");
        setProgress("");
      }
    }
  }

  async function loadSampleRefs() {
    resetSession();
    const seq = sessionSeq.current;
    const [{ SAMPLE_REFERENCES }, ext] = await Promise.all([import("@/lib/samples"), ensureExtract()]);
    if (seq !== sessionSeq.current || phaseRef.current === "running") return;
    setExtractMod(ext);
    setManuscript(null);
    setText(SAMPLE_REFERENCES);
  }

  async function loadSampleManuscript() {
    window.dispatchEvent(new Event(RUN_STARTED));
    resetSession();
    const seq = sessionSeq.current;
    void import("./manuscript-panel");
    const [{ SAMPLE_MANUSCRIPT }, ext, inText] = await Promise.all([import("@/lib/samples"), ensureExtract(), ensureInText()]);
    if (seq !== sessionSeq.current || phaseRef.current === "running") return;
    setExtractMod(ext);
    setInTextMod(inText);
    const sourceRefs = ext.parseReferenceList(SAMPLE_MANUSCRIPT.references);
    setManuscript({
      id: ++manuscriptSeq.current,
      sample: true,
      title: SAMPLE_MANUSCRIPT.title,
      body: SAMPLE_MANUSCRIPT.body,
      sourceText: SAMPLE_MANUSCRIPT.references,
      sourceRefs,
      totalImportedRefs: sourceRefs.length,
    });
    setText(SAMPLE_MANUSCRIPT.references);
  }

  // 新手引导最后一步“载入示例并开始体检”：直接填入示例并启动核查
  const onTrySample = useEffectEvent(() => {
    if (phaseRef.current === "running") return;
    void Promise.all([import("@/lib/samples"), ensureExtract()]).then(([{ SAMPLE_REFERENCES }, ext]) => {
      if (phaseRef.current === "running") return;
      setExtractMod(ext);
      setManuscript(null);
      setText(SAMPLE_REFERENCES);
      void run(SAMPLE_REFERENCES, null);
    });
  });
  useEffect(() => {
    window.addEventListener(TRY_SAMPLE, onTrySample);
    return () => window.removeEventListener(TRY_SAMPLE, onTrySample);
  }, []);

  async function restoreHistory(entry: RefHistoryEntry) {
    resetSession();
    const seq = sessionSeq.current;
    void import("./report-summary");
    void import("./result-card");
    if (entry.manuscriptBody) void import("./manuscript-panel");
    const [ext, inText] = await Promise.all([
      ensureExtract(),
      entry.manuscriptBody ? ensureInText() : Promise.resolve(null),
    ]);
    if (seq !== sessionSeq.current) return;
    setExtractMod(ext);
    if (inText) setInTextMod(inText);
    setText(entry.inputText);
    const parsed = ext.parseReferenceList(entry.inputText);
    setManuscript(
      entry.manuscriptBody
        ? {
            id: ++manuscriptSeq.current,
            title: entry.manuscriptTitle || entry.label,
            body: entry.manuscriptBody,
            sourceText: entry.inputText,
            sourceRefs: parsed,
            totalImportedRefs: entry.manuscriptTotalRefs ?? parsed.length,
          }
        : null,
    );
    const aligned = entry.refs.length === parsed.length && entry.refs.every((ref, i) => ref.raw === parsed[i].raw && ref.index === parsed[i].index);
    if (aligned) {
      const restored = entry.refs.map((ref, i) => ({ ...ref, printedNumber: parsed[i].printedNumber }));
      setRefs(restored);
      setResults(new Map(entry.results.filter((r) => parsed[r.index - 1]?.raw === r.raw).map((r) => [r.index, r])));
      setElapsedMs(entry.elapsedMs);
      setPhase("done");
    } else {
      setNotices(["已恢复原始输入。参考文献分条已更新，请重新体检以核对当前条目。"]);
    }
    setRunId((n) => n + 1);
    setHistoryOpen(false);
    requestAnimationFrame(() => reportRef.current?.scrollIntoView({ behavior: scrollBehavior(), block: "start" }));
  }

  function focusRefCard(index: number) {
    setFilter("all");
    requestAnimationFrame(() => {
      const el = document.getElementById(`ref-card-${index}`);
      el?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
    });
  }

  // 还能交给 AI 追查的条目：数据库没查到、只找到相近候选，且还没追查过、不在追查中
  const batchCandidates = refs.filter((r) => {
    const result = results.get(r.index);
    return !!result && !result.agent && isAgentEligible(result, extractMod?.notReference) && agentRuns.get(r.index)?.status !== "running";
  });

  const visible = filter === "all" ? refs : refs.filter((r) => {
    const verdict = results.get(r.index)?.verdict;
    return filter === "attention" ? !!verdict && ATTENTION_VERDICTS.includes(verdict) : verdict === filter;
  });
  const tooMany = detected.length > MAX_REFS;
  const canRun = detected.length > 0 && !tooMany && phase !== "running";
  const running = phase === "running";
  const done = results.size;
  const total = refs.length;
  const count = useCountUp(detected.length);

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4 md:mb-8">
        <div className="min-w-0 flex-1 basis-[30rem]">
        <h2 className="reveal font-serif text-[28px] font-bold leading-tight tracking-[0.02em] sm:text-[36px]" style={delay(160)}>
          参考文献，逐条体检
        </h2>
        <p className="reveal mt-3 text-[15px] leading-7 text-ink-soft sm:text-[16px]" style={delay(220)}>
          粘贴书目，核对作者、年份与撤稿记录。导入整篇论文，追溯正文引注。还可以用两份来源核查同一句话。
        </p>
        </div>
        {!text.trim() && !manuscript && (
          <div className="grid w-full grid-cols-1 divide-y divide-rule overflow-hidden rounded-xl border border-seal/20 bg-card shadow-sm min-[400px]:max-md:grid-cols-2 min-[400px]:max-md:divide-x min-[400px]:max-md:divide-y-0 md:w-[15.5rem]">
            <button type="button" disabled={!hydrated || running} onClick={() => void loadSampleManuscript()}
              className="group flex min-h-12 items-center gap-2 px-3 py-2 text-left transition hover:bg-seal/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-seal md:px-4">
              <IconBook className="shrink-0 text-[20px] text-seal" />
              <strong className="font-serif text-sm md:text-[15px]">体验整篇论文批注</strong>
              <IconArrow className="ml-auto shrink-0 text-seal transition-transform group-hover:translate-x-0.5" />
            </button>
            {onOpenComparison && <button type="button" disabled={!hydrated || running} onClick={() => {
              window.dispatchEvent(new Event(RUN_STARTED));
              onOpenComparison();
            }} className="group flex min-h-12 items-center gap-2 px-3 py-2 text-left transition hover:bg-seal/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-seal md:px-4">
              <span aria-hidden className="grid w-5 shrink-0 place-items-center font-mono text-xl text-seal">⇄</span>
              <strong className="font-serif text-sm md:text-[15px]">双来源对读</strong>
              <span className="hidden text-[11px] text-ink-faint md:block">同句查两份</span>
              <IconArrow className="ml-auto shrink-0 text-seal transition-transform group-hover:translate-x-0.5" />
            </button>}
          </div>
        )}
      </div>

      {/* 输入卡：上面是输入框，下面一行工具条 */}
      <section className="card reveal overflow-hidden transition-[border-color,box-shadow] duration-300 focus-within:border-seal/45 focus-within:shadow-[0_0_0_4px_rgb(184_50_42/0.08),0_18px_40px_-26px_rgb(40_28_14/0.28)]" style={delay(280)}>
        <label htmlFor="refs" className="sr-only">
          参考文献列表
        </label>
        <textarea
          id="refs"
          data-tour="input"
          value={text}
          onFocus={() => {
            if (!extractMod) void ensureExtract().then(setExtractMod);
          }}
          onPaste={(event) => {
            const field = event.currentTarget;
            replacingList.current = isSubstantialPasteSelection(
              field.selectionStart,
              field.selectionEnd,
              field.value.length,
              event.clipboardData.getData("text/plain"),
            );
          }}
          onChange={(e) => editList(e.target.value)}
          onKeyDown={(e) => {
            // Ctrl / ⌘ + Enter 直接开始体检，不用再去找按钮
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && canRun) {
              e.preventDefault();
              void run();
            }
          }}
          spellCheck={false}
          disabled={!hydrated || running}
          placeholder={hydrated ? PLACEHOLDER : "页面还在加载，稍候即可粘贴参考文献…"}
          className={`${text ? "autogrow " : ""}block max-h-[20rem] min-h-[11.5rem] w-full resize-y bg-transparent px-5 py-4 font-serif text-[15px] leading-[1.85] text-ink outline-none placeholder:text-ink-faint/80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-seal/25 sm:min-h-[13rem] sm:px-6 sm:py-5`}
        />
        <div className="flex flex-wrap items-center gap-x-1 gap-y-2 border-t border-hair px-2.5 py-2.5 sm:px-3.5">
          <button
            type="button"
            onClick={() => void loadSampleRefs()}
            disabled={!hydrated || running}
            data-tour="sample"
            title="填入 11 条示例：含真实、写错、编造和已撤稿的文献"
            className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[13.5px] text-seal transition hover:bg-seal/8 focus-visible:outline-2 focus-visible:outline-seal disabled:cursor-not-allowed disabled:opacity-45"
          >
            <IconSpark className="text-[16px]" />
            载入示例
          </button>
          <button
            type="button"
            onClick={() => void loadSampleManuscript()}
            disabled={!hydrated || running}
            title="载入含正文引注与参考文献的示例论文，体验“正文引注 → 文献真伪 → 论断核查”一体联动"
            className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[13.5px] text-ink-soft transition hover:bg-paper-deep/80 hover:text-ink focus-visible:outline-2 focus-visible:outline-seal disabled:cursor-not-allowed disabled:opacity-45"
          >
            <IconBook className="text-[15px] text-seal" />
            示例论文
          </button>
          <DocumentImport
            resetKey={importResetKey}
            onImport={(nextText) => {
              resetSession(false);
              setManuscript(null);
              if (nextText.trim() && !extractMod) void ensureExtract().then(setExtractMod);
              setText(nextText);
            }}
            onImportManuscript={({ referencesText, bodyText, filename, sourceText, sourceRefs, totalImportedRefs, citationCount }) => {
              resetSession(false);
              if (!extractMod) void ensureExtract().then(setExtractMod);
              if (!inTextMod) void ensureInText().then(setInTextMod);
              const trimmedPreviewBatch = Boolean(sourceText && sourceText !== referencesText && (totalImportedRefs ?? 0) > 0);
              const hasLinkableBody =
                citationCount === undefined ||
                citationCount > 0 ||
                trimmedPreviewBatch;
              if (hasLinkableBody) {
                void import("./manuscript-panel");
                setManuscript({
                  id: ++manuscriptSeq.current,
                  title: filename,
                  body: bodyText,
                  sourceText: sourceText ?? referencesText,
                  sourceRefs,
                  totalImportedRefs: totalImportedRefs ?? sourceRefs?.length,
                });
              } else {
                setManuscript(null);
              }
              setText(referencesText);
            }}
            disabled={!hydrated || running}
            purpose="references"
            pasteTargetId="refs"
            tourId="import"
          />
          {history.length > 0 && (
            <button
              type="button"
              onClick={() => setHistoryOpen((v) => !v)}
              aria-expanded={historyOpen}
              disabled={!hydrated || running}
              title="查看并恢复本机浏览器保存的最近体检记录"
              className={`inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[13px] transition focus-visible:outline-2 focus-visible:outline-seal disabled:opacity-45 ${
                historyOpen ? "bg-paper-deep text-ink" : "text-ink-soft hover:bg-paper-deep/80 hover:text-ink"
              }`}
            >
              <IconHistory className="text-[15px]" />
              历史 <span className="font-mono text-[11.5px] tabular">({history.length})</span>
            </button>
          )}
          <span aria-hidden className="mx-1.5 hidden h-5 w-px bg-rule sm:block" />
          <span title={kindSummary || undefined} className={`min-w-0 px-1.5 text-[13px] ${tooMany ? "text-seal" : "text-ink-soft"}`}>
            识别到 <b className="font-semibold tabular text-ink">{count}</b> 条
            {tooMany && `（单次最多 ${MAX_REFS} 条）`}
          </span>
          <span className="ml-auto flex items-center gap-1 max-sm:w-full max-sm:flex-wrap max-sm:gap-y-2">
            <button
              type="button"
              role="switch"
              aria-checked={mode === "ai"}
              onClick={() => setMode(mode === "ai" ? "standard" : "ai")}
              disabled={!hydrated || running}
              title="规则没解析出题名的条目交给 DeepSeek 从原文摘取字段；结论仍由数据库核验"
              className="inline-flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-2.5 text-[13px] text-ink-soft transition hover:bg-paper-deep/80 focus-visible:outline-2 focus-visible:outline-seal disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span aria-hidden className={`relative h-[18px] w-8 shrink-0 rounded-full transition-colors duration-300 ${mode === "ai" ? "bg-seal" : "bg-ink/20"}`}>
                <span className={`absolute left-[2px] top-[2px] size-[14px] rounded-full bg-white shadow-sm transition-transform duration-300 ease-spring ${mode === "ai" ? "translate-x-[14px]" : ""}`} />
              </span>
              AI 辅助解析
            </button>
            {text && !running && (
              <button type="button" onClick={() => { resetSession(); setText(""); setManuscript(null); }} className="inline-flex h-9 shrink-0 items-center whitespace-nowrap rounded-full px-3 text-[13px] text-ink-soft transition hover:bg-paper-deep/80 hover:text-ink focus-visible:outline-2 focus-visible:outline-seal">
                清空
              </button>
            )}
            {running && (
              <button type="button" onClick={() => abortRef.current?.abort()} className="inline-flex h-9 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[13px] text-ink-soft transition hover:bg-paper-deep/80 hover:text-seal focus-visible:outline-2 focus-visible:outline-seal">
                <IconStop className="text-[15px]" />
                停止
              </button>
            )}
            <button
              ref={startRef}
              type="button"
              data-tour="start"
              onClick={() => void run()}
              onPointerDown={(e) => {
                if (canRun) inkDrop(e);
              }}
              disabled={!canRun}
              className={`ink group ml-1 inline-flex h-10 min-w-fit shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full px-5 text-[14.5px] font-semibold tracking-[0.06em] transition duration-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal max-sm:ml-0 max-sm:grow ${
                running ? "cursor-progress bg-seal text-card" : canRun ? "bg-seal text-card shadow-[0_10px_24px_-12px_rgb(184_50_42/0.85)] hover:-translate-y-px hover:bg-seal-deep" : "cursor-not-allowed bg-ink/10 text-ink-faint"
              }`}
            >
              {running ? (
                <>
                  <span aria-hidden className="progress-fill absolute inset-y-0 left-0 -z-10 bg-white/20" style={{ width: total ? `${(100 * done) / total}%` : "8%" }} />
                  <span aria-hidden className="progress-sheen absolute inset-0 -z-10" />
                  体检中 <span className="tabular">{total ? `${done} / ${total}` : "…"}</span>
                </>
              ) : (
                <>
                  开始体检
                  <IconArrow className="text-[15px] transition-transform duration-300 group-hover:translate-x-0.5" />
                </>
              )}
            </button>
          </span>
        </div>
        {(mode === "ai" || (prose.length > 0 && !tooMany) || pastedHidden || historyOpen) && (
          <div className="space-y-2 border-t border-hair px-5 py-3 sm:px-6">
            {pastedHidden && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-seal/30 bg-seal/5 px-3.5 py-2 text-[12.5px] leading-6 text-seal">
                <span>
                  浏览器端即时检出隐形 Unicode 字符{pastedHidden.hidden?.instructions ? `（含 ${pastedHidden.hidden.instructions} 处疑似写给 AI 的隐藏指令）` : ""}，尚未发送给服务器。
                </span>
                <button
                  type="button"
                  onClick={() => editList(pastedHidden.text)}
                  className="rounded-full bg-seal px-3 py-0.5 text-[12px] font-semibold text-card transition hover:bg-seal-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal"
                >
                  清理隐形字符
                </button>
              </div>
            )}
            {mode === "ai" && (
              <p className="text-[12.5px] leading-6 text-ink-faint">
                {aiStatus?.available ? "AI 辅助解析：规则没解析出题名的条目交给 DeepSeek 从原文摘取字段，逐条核对确是原文片段；其余条目不发送，结论仍由数据库核验。" : "AI 服务尚未就绪，本次将明确回退标准核验。"}
              </p>
            )}
            {prose.length > 0 && !tooMany && (
              <p role="status" className="text-[13px] leading-6 text-amber">
                {prose.length === detected.length && detected.length === 1 ? "这段文字" : `第 ${prose.join("、")} 条`}看起来不像参考文献（没有年份、出处或 DOI），像是正文段落。请确认粘贴的是参考文献列表。
              </p>
            )}
            {historyOpen && history.length > 0 && (
              <div className="rounded-xl border border-hair bg-paper/60 p-3">
                <div className="mb-2 flex items-center justify-between gap-2 text-[12px] text-ink-faint">
                  <span>最近体检记录（仅保存在本机浏览器，不上传服务器）</span>
                  <button
                    type="button"
                    onClick={() => { clearRefHistory(); setHistoryOpen(false); }}
                    className="underline decoration-dotted underline-offset-4 hover:text-seal"
                  >
                    清空全部
                  </button>
                </div>
                <ul className="space-y-1.5">
                  {history.map((item) => (
                    <li key={item.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-card px-3 py-2 text-[12.5px]">
                      <button
                        type="button"
                        onClick={() => void restoreHistory(item)}
                        className="min-w-0 flex-1 truncate text-left font-medium text-ink hover:text-seal focus-visible:outline-2 focus-visible:outline-seal"
                        title={item.label}
                      >
                        {item.label}
                      </button>
                      <span className="font-mono text-[11.5px] text-ink-faint tabular">
                        {item.refs.length} 条 · {new Date(item.savedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeRefHistory(item.id)}
                        aria-label={`删除记录 ${item.label}`}
                        className="text-[11.5px] text-ink-faint hover:text-seal"
                      >
                        删除
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 会查什么、结论印章、隐私：一眼扫过，不用读长段说明 */}
      <div className="reveal mt-4 space-y-3 px-1" style={delay(360)}>
        <ul className="flex flex-wrap gap-x-5 gap-y-1.5 text-[13px] text-ink-soft">
          {CHECKS.map((check) => {
            const cnUnavailable = check === CN_CHECK && aiStatus?.available === false;
            return (
              <li
                key={check}
                title={cnUnavailable ? "当前环境未配置 DeepSeek 密钥，中文期刊仅做本地解析与开放库检索" : undefined}
                className={`inline-flex items-center gap-1.5 ${cnUnavailable ? "text-ink-faint" : ""}`}
              >
                <IconCheck className={`text-[14px] ${cnUnavailable ? "text-ink-faint" : "text-jade"}`} />
                {check}
              </li>
            );
          })}
          <li className="inline-flex items-center gap-1.5">
            <IconSpark className="text-[14px] text-seal" />
            查不到的交给 AI 继续查
          </li>
        </ul>
        <div data-tour="legend" className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="text-[12.5px] text-ink-faint">结论印章</span>
          {LEGEND.map((verdict) => (
            <span key={verdict} title={VERDICT_META[verdict].hint} className="inline-flex">
              <Stamp verdict={verdict} size="sm" still />
            </span>
          ))}
        </div>
        <details className="group text-[12.5px] leading-6 text-ink-faint">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-full py-1 transition hover:text-ink-soft [&::-webkit-details-marker]:hidden">
            <IconShield className="text-[14px]" />
            只发送参考文献条目，不上传论文正文
            <IconChevron className="text-[13px] transition-transform duration-300 group-open:rotate-180" />
          </summary>
          <p className="mt-1 max-w-3xl">
            {mode === "ai" ? "AI 辅助模式会把规则没解析出题名的参考文献条目发送给 DeepSeek 解析，再查询公开数据库。请勿粘贴未公开论文正文或敏感信息。" : aiStatus?.available ? "只把参考文献条目发送给 Crossref、OpenAlex、doi.org 检索；中文期刊论文的题名还会发给 DeepSeek 的搜索接口，并读取知网和期刊官网的论文页。不上传论文正文。" : "只把参考文献条目发送给 Crossref、OpenAlex、doi.org 检索，不上传论文正文。"}
            {agentAvailable && "点击「AI 继续查」时，该条引文会发送给 DeepSeek 规划检索，并用 DeepSeek 联网搜索查询知网、万方、维普的论文页，以及 DataCite 等数据源。"}查不到不等于一定是编造，结果供人工复核参考。
          </p>
        </details>
        {/* 和“直接问 AI”的对照（2026-10-18，130 条带真值的引文）：数字写在收起的那一行里，不展开也看得到 */}
        <details className="group text-[12.5px] leading-6 text-ink-faint">
          <summary className="inline-flex cursor-pointer list-none items-start gap-1.5 rounded-full py-1 transition hover:text-ink-soft [&::-webkit-details-marker]:hidden">
            <IconSpark className="mt-[5px] shrink-0 text-[13px] text-seal" />
            <span>
              为什么不直接问 AI：130 条带真值的引文里，不联网的 DeepSeek 把 <b className="tabular font-semibold text-seal">23%–33%</b> 的编造引文说成真实，本系统为 <b className="tabular font-semibold text-jade">0</b>
            </span>
            <IconChevron className="mt-[5px] shrink-0 text-[13px] transition-transform duration-300 group-open:rotate-180" />
          </summary>
          <p className="mt-1 max-w-3xl">
            同一批引文，本系统说“已核实”的 19 条全对，给出的改正写法 36 条全对，同样数据重跑 129/130 条结论相同（另 1 条是数据源临时故障）。让 AI 联网搜索后也很强，网页、图书这类本系统判“待人工”的条目它大多能找到；本系统的长处是每个结论都能回到数据库记录，真伪由规则逐字段判定，不由模型决定。
            <a href="https://github.com/newhack-cpu/cite-checkup/blob/main/docs/competition/COMPARISON-2026-10-18.md" target="_blank" rel="noreferrer" className="ml-1 underline decoration-dotted underline-offset-4 hover:text-ink-soft">实验方法与数据</a>
          </p>
        </details>
      </div>

      {/* 体检报告 */}
      <div ref={reportRef} className="mt-10 min-w-0 scroll-mt-24 space-y-3">
        {manuscript && linkedRefs.length > 0 && (
          <ManuscriptPanel
            key={manuscript.id}
            focusOnMount={manuscript.sample}
            title={manuscript.title}
            body={manuscript.body}
            citations={inTextCitations}
            refs={linkedRefs}
            totalImportedRefs={manuscript.totalImportedRefs}
            results={results}
            hasResultCards={refs.length > 0}
            checking={running}
            agentAvailable={agentAvailable}
            onStartCheck={canRun ? () => void run() : undefined}
            onRunAgentItem={runAgent}
            onFocusRef={focusRefCard}
            onCheckClaim={(payload) => onCheckClaim?.(payload)}
            onClear={() => setManuscript(null)}
          />
        )}
        {running && <p role="status" aria-live="polite" className="enter rounded-xl border border-rule bg-card px-5 py-3 text-[14px] text-ink-soft">{progress || "正在逐条核验…"}</p>}
        {notices.map((notice, i) => <p key={i} role="status" className="rounded-xl border border-amber/30 bg-amber/5 px-5 py-3 text-[14px] leading-6 text-ink-soft">{notice}</p>)}
        {error && (
          <div role="alert" className="enter rounded-xl border border-seal/30 bg-seal/5 px-5 py-3 text-[14px] text-seal">
            {error}
          </div>
        )}
        {refs.length > 0 && (
          <>
            <ReportSummary freshRun={freshRun && !manuscript?.sample} refs={refs} results={results} running={running} complete={phase === "done"} elapsedMs={elapsedMs} filter={filter} onFilter={setFilter} />
            {agentAvailable && phase === "done" && (
              <AgentBatch eligible={batchCandidates.length} batch={batch} onRun={() => void runBatch(batchCandidates)} onStop={stopAgents} />
            )}
            <div className="space-y-3">
              {visible.map((r, i) => {
                const result = results.get(r.index);
                const state = agentRuns.get(r.index);
                const canRunAgent = agentAvailable && !running && !batch?.running && !!result && !result.agent && isAgentEligible(result, extractMod?.notReference) && state?.status !== "running";
                return (
                  <ResultCard
                    key={`${runId}-${r.index}`}
                    order={i}
                    refItem={r}
                    result={result}
                    stopped={phase === "interrupted"}
                    agent={{ state, onRun: canRunAgent ? () => void runAgent(r) : undefined }}
                    linkedClaims={claimsByRef.get(r.index) ?? []}
                    onCheckClaim={onCheckClaim}
                  />
                );
              })}
              {visible.length === 0 && <p className="py-10 text-center text-[14px] text-ink-faint">这一类暂时没有条目</p>}
            </div>
          </>
        )}
      </div>

      {/* 手机上贴完列表，开始按钮可能在屏幕外：在底部补一个，页面上的按钮露出来就收起。
          挂到 body 上：外层区块的入场动画留下 transform，fixed 会变成相对区块定位。首屏渲染时输入为空，不会进服务端渲染 */}
      {active && canRun && refs.length === 0 && !startVisible && typeof document !== "undefined" && createPortal(
        <div className="enter fixed inset-x-0 bottom-0 z-30 border-t border-rule bg-paper/85 px-4 py-3 backdrop-blur-md lg:hidden print:hidden">
          <button
            type="button"
            onClick={() => void run()}
            onPointerDown={(e) => inkDrop(e)}
            className="ink w-full rounded-full bg-seal px-4 py-3 text-[15px] font-semibold tracking-[0.08em] text-card shadow-[0_10px_24px_-12px_rgb(184_50_42/0.85)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal"
          >
            开始体检（{detected.length} 条）
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}
