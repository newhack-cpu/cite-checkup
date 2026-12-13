"use client";

import dynamic from "next/dynamic";
import type { ComparisonSeed } from "./source-comparison";
import { matchesEvidence } from "@/lib/claims/provenance";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { runClientPrivacyPrefilter, type ClientPrefilterResult } from "@/lib/claims/client-retrieval";
import type { CitationContext, ClaimInput, ClaimProgressEvent, ClaimResult, ClaimServiceStatus, ClaimVerdict, VisualClaimResult } from "@/lib/claims/types";
import { buildClaimReport, CLAIM_LABELS } from "@/lib/claim-report";
import { requestClaim } from "@/lib/claim-client";
import { UPLOAD_LIMIT_BYTES, UPLOAD_LIMIT_MIB } from "@/lib/deployment-limits";
import { clearClaimHistory, getClaimHistoryServerSnapshot, getClaimHistorySnapshot, removeClaimHistory, saveClaimHistory, subscribeClaimHistory, type ClaimHistoryEntry } from "@/lib/history";
import { inkDrop, scrollBehavior } from "@/lib/motion";
import { RUN_STARTED } from "@/lib/onboarding";
import { localDate, reportHtml, saveFile } from "@/lib/report-html";
import { DocumentImport } from "./document-import";
import { ClaimFinding } from "./claim-finding";
import { IconArrow, IconCamera, IconChart, IconCheck, IconChevron, IconDownload, IconHistory, IconShield, IconStop } from "./icons";
import { formatClientError } from "./network-error";

const SourceComparison = dynamic(() => import("./source-comparison").then(m => m.SourceComparison), {
  loading: () => <p role="status" className="card p-6">正在打开双来源对读…</p>,
});

export interface ClaimHandoff {
  claim?: string;
  doi?: string;
  evidenceLabel?: string;
  citationContext?: CitationContext;
  nonce: number;
}

const DEMO_EVIDENCE = "以下为功能演示用的虚构研究片段，不是真实论文。\n\n研究方法：本研究招募了40名大学生，将他们随机分为学习计划组和对照组，各20人。干预持续四周。研究仅测量这40名参与者的课程测验成绩。\n\n研究结果：学习计划组与对照组的平均成绩差异没有达到统计显著性。研究没有观察到学习计划能提高考试成绩的可靠证据。\n\n研究局限：样本规模小，干预时间短，无法将结果推广到所有年龄段的学生，也不能推断长期学习效果。";
const DEMO_CHART_CLAIM = "如图所示，在该研究样本中 GPT-4 生成引文的虚构比例超过 40%，高于 GPT-3.5。";
const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
const MAX_VISUAL_IMAGES = 2;

const field = "w-full rounded-xl border border-rule bg-card px-3.5 py-2.5 text-[14.5px] leading-7 text-ink outline-none transition focus-visible:border-seal/50 focus-visible:ring-4 focus-visible:ring-seal/10 disabled:opacity-60";
const secondaryButton = "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full border border-rule bg-card px-3.5 py-1 text-[13.5px] transition hover:border-ink/30 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal disabled:opacity-50";
const revisionButton = "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full bg-seal px-4 py-1.5 text-[13.5px] font-semibold text-card transition enabled:hover:bg-seal-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal disabled:bg-ink/10 disabled:text-ink-faint";
const delay = (ms: number) => ({ "--d": `${ms}ms` }) as CSSProperties;
const VERDICT_COLORS: Record<ClaimVerdict, string> = {
  supported: "var(--color-jade)",
  partially_supported: "var(--color-amber)",
  contradicted: "var(--color-seal)",
  insufficient_evidence: "var(--color-slate)",
};
const STEPS = [
  ["一句论断", "每次核查一个能被证据检验的说法，过长的复合结论先拆开。"],
  ["原文或图表出处", "填 DOI 自动读开放全文或摘要，导入原文，或直接上传论文图表/表格截图。"],
  ["可追溯的判断", "支持、部分支持、矛盾或证据不足；文字附逐字定位引句，图表附观测区域与数值。"],
];

interface SelectedChart {
  id: string;
  name: string;
  blob: Blob;
  previewUrl: string;
}

/** 浏览器端缩放至 2048px 以内并重编码去 EXIF */
async function prepareChartImage(file: File): Promise<Blob> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`无法读取图片「${file.name}」；iPhone 的 HEIC 照片请先截图或转成 JPG / PNG。`);
  }
  const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d");
  if (!context) {
    bitmap.close();
    throw new Error("浏览器无法处理图片，请换一个浏览器重试。");
  }
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const type = file.type === "image/png" ? "image/png" : "image/jpeg";
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("图片处理失败，请重试。"))), type, 0.92));
}

function VisualClaimCard({ result, previews }: { result: VisualClaimResult; previews: string[] }) {
  const verdictColor = result.status === "complete" && result.verdict ? VERDICT_COLORS[result.verdict] : "var(--color-slate)";
  return (
    <article className="min-w-0 space-y-3" aria-label="多模态图表论断核查报告">
      <section className="card enter overflow-hidden">
        <div className="h-1" style={{ background: verdictColor }} />
        <div className="p-5 sm:p-7">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-[13px] text-ink-faint">多模态图表论断核查 · {result.imageCount} 张图</p>
              <h2 className="mt-1 font-serif text-[32px] font-bold leading-tight" style={{ color: verdictColor }}>
                {result.status === "complete" && result.verdict ? CLAIM_LABELS[result.verdict] : "核查未完成"}
              </h2>
            </div>
            {result.model && <span className="rounded-full bg-paper-deep/80 px-3 py-1 font-mono text-[11.5px] text-ink-soft">{result.model}</span>}
          </div>
          <p className="mt-5 break-words border-l-2 border-rule pl-4 font-serif text-[15.5px] leading-8">{result.claim}</p>
          <p className="mt-4 break-words text-[16px] leading-8 text-ink-soft">{result.explanation}</p>
          {previews.length > 0 && (
            <div className="mt-4 flex gap-3 overflow-x-auto pb-1">
              {previews.map((src, idx) => (
                <a key={src} href={src} target="_blank" rel="noreferrer" className="shrink-0">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={src} alt={`核查图表 ${idx + 1}`} className="h-32 rounded-lg border border-rule bg-white object-contain" />
                </a>
              ))}
            </div>
          )}
          {result.warnings.length > 0 && (
            <details className="group mt-4 text-[12.5px] leading-6 text-ink-faint">
              <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-full py-1 transition hover:text-ink-soft [&::-webkit-details-marker]:hidden">
                <span>图表核查边界说明（{result.warnings.length} 条）</span>
                <IconChevron className="text-[13px] transition-transform duration-300 group-open:rotate-180" />
              </summary>
              <ul className="mt-1.5 space-y-1 border-l border-rule pl-3">
                {result.warnings.map((w, i) => <li key={i}>{w}</li>)}
              </ul>
            </details>
          )}
        </div>
      </section>

      <section className="card enter p-5 sm:p-7">
        <h3 className="font-serif text-[18px] font-bold">图表可见观测依据</h3>
        {result.observations.length > 0 ? (
          <ol className="mt-4 space-y-3">
            {result.observations.map((obs, idx) => (
              <li key={idx} className="rounded-xl border border-hair bg-paper/55 px-4 py-3 text-[14px] leading-7">
                <p className="text-[12px] font-semibold text-seal">图 {obs.imageIndex} · {obs.location}</p>
                <p className="mt-1 break-words text-ink-soft">{obs.detail}</p>
              </li>
            ))}
          </ol>
        ) : (
          <p className="mt-3 text-[14px] text-ink-faint">未能从图片中提取到可验证该论断的具体数值或标签。</p>
        )}
      </section>
    </article>
  );
}

function RagPipelinePanel({ steps, operation, seconds }: { steps: ClaimProgressEvent[]; operation: "initial" | "revision" | "visual"; seconds: number }) {
  return (
    <div role="status" aria-live="polite" className="card enter p-5 sm:p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-serif text-[18px] font-bold">
          {operation === "visual"
            ? "正在解析图表数值并核对论断…"
            : operation === "revision"
              ? "正在重新检索证据、复核修订稿…"
              : "RAG 证据流水线实时运行中…"}
        </p>
        <span className="font-mono text-[12px] text-ink-faint tabular">已用时 {seconds} 秒</span>
      </div>
      {steps.length > 0 ? (
        <ol className="relative ml-2 mt-4 space-y-2.5 border-l border-rule pl-5">
          {steps.map((step, index) => (
            <li key={`${step.stage}-${index}`} className="relative text-[13.5px] leading-6">
              <span
                aria-hidden
                className="absolute -left-[25px] top-[7px] flex size-3 items-center justify-center rounded-full border-2 bg-card"
                style={{ borderColor: step.status === "done" ? "var(--color-jade)" : "var(--color-seal)" }}
              >
                {step.status === "done" && <span className="size-1.5 rounded-full bg-jade" />}
              </span>
              <span className={`font-medium ${step.status === "done" ? "text-ink" : "text-seal"}`}>{step.label}</span>
              {step.detail && <span className="ml-2 text-[12.5px] text-ink-faint">{step.detail}</span>}
              {step.ms !== undefined && <span className="ml-2 font-mono text-[11.5px] text-ink-faint tabular">{step.ms}ms</span>}
            </li>
          ))}
        </ol>
      ) : (
        <p className="mt-1.5 text-[13.5px] leading-7 text-ink-faint">只判断本次召回或可见的证据内容，可随时停止。</p>
      )}
      <div className="relative mt-4 h-1.5 overflow-hidden rounded-full bg-paper-deep">
        <div className="progress-sheen absolute inset-0" style={{ background: "linear-gradient(100deg, transparent 20%, rgb(184 50 42 / 0.45) 50%, transparent 80%)" }} />
      </div>
    </div>
  );
}

export function nextHandoffState(current: ClaimHandoff | null, incoming?: ClaimHandoff | null): ClaimHandoff | null {
  if (incoming && incoming.nonce > 0 && incoming.nonce !== current?.nonce) {
    return incoming;
  }
  return current;
}

export function prefilterSummary(result: ClientPrefilterResult) {
  const coverage = result.totalChars > 0 && result.coveredChars === result.totalChars
    ? "包含全部清洗后的正文"
    : `覆盖清洗后原文的 ${result.coveredChars.toLocaleString()} / ${result.totalChars.toLocaleString()} 个字符`;
  const fallbackNote = result.zeroMatchFallback
    ? `（词面预筛未命中关键词，已回退前 ${result.selectedChunks} 段）`
    : "";
  const local = result.localTranslation ? "在本机用中英术语或计量单位补查，可能遗漏其他表达。" : "";
  return `选中 ${result.selectedChunks} / ${result.totalChunks} 个检索片段，合并后 ${result.sentChars.toLocaleString()} 个字符，${coverage}。${fallbackNote}${local}`;
}

function LocalEvidencePreview({ claim, evidence, disabled, id }: { claim: string; evidence: string; disabled: boolean; id: string }) {
  const [snapshot, setSnapshot] = useState<{ claim: string; evidence: string; result: ClientPrefilterResult } | null>(null);
  const current = snapshot?.claim === claim && snapshot.evidence === evidence ? snapshot.result : null;
  if (snapshot && !current) setSnapshot(null);
  const ratio = current && current.totalChars > 0 ? Math.round((current.sentChars * 100) / current.totalChars) : 100;
  return <div className="space-y-2">
    <button type="button" disabled={disabled} aria-expanded={!!current} aria-controls={id} className={secondaryButton}
      onClick={() => setSnapshot(current ? null : { claim, evidence, result: runClientPrivacyPrefilter(claim, evidence) })}>
      {current ? "收起发送预览" : "在本机预览待发送正文"}
    </button>
    {current && <div id={id} className={`enter rounded-xl border bg-card p-3 ${current.zeroMatchFallback ? "border-amber/35" : "border-jade/25"}`}>
      <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[11.5px]">
        <span className="inline-flex items-center gap-1 rounded-full bg-jade/10 px-2 py-0.5 font-semibold text-jade">
          <IconShield className="text-[12px]" />
          本机预筛 · 待发送预览
        </span>
        <span className="rounded-full bg-paper-deep/80 px-2 py-0.5 font-mono tabular text-ink-soft">
          片段 {current.selectedChunks}/{current.totalChunks}
        </span>
        <span className="rounded-full bg-paper-deep/80 px-2 py-0.5 font-mono tabular text-ink-soft">
          {current.coveredChars < current.totalChars ? `仅发送 ${ratio}% 字符` : "短文全段入选 · 已清洗"}
        </span>
        {current.zeroMatchFallback && (
          <span className="rounded-full bg-amber/12 px-2 py-0.5 font-medium text-amber">
            未命中关键词 · 已回退前 {current.selectedChunks} 段
          </span>
        )}
        {current.scrubbedHiddenCount > 0 && (
          <span className="rounded-full bg-seal/10 px-2 py-0.5 font-medium text-seal">
            已清除 {current.scrubbedHiddenCount} 处隐形字符
          </span>
        )}
      </div>
      {current.zeroMatchFallback && (
        <p role="status" className="mb-2 rounded-lg border border-amber/35 bg-amber/[0.07] px-2.5 py-1.5 text-[12px] leading-5 text-amber">
          本机词面预筛未在全文中匹配到与论断重叠的关键词（常见于中文论断对照英文原文），已自动回退为发送前 {current.selectedChunks} 段，可能遗漏后文结果；建议改用同语种关键词，或关闭「本地预筛」改由服务端跨语言检索。
        </p>
      )}
      <p className="mb-2 text-[12.5px] leading-5 text-ink-soft">{prefilterSummary(current)}</p>
      <pre tabIndex={0} aria-label="待发送的证据正文" className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hair bg-paper/45 p-2.5 font-sans text-[13px] leading-6 text-ink focus-visible:outline-2 focus-visible:outline-seal">{current.selectedText || "清洗后没有可提交的正文。"}</pre>
    </div>}
  </div>;
}

export function ClaimChecker({ handoff, pairRequest = 0 }: { handoff?: ClaimHandoff | null; pairRequest?: number }) {
  const [edgePrivacy, setEdgePrivacy] = useState(false);
  const [service, setService] = useState<ClaimServiceStatus | null>(null);
  // 仅当收到新的正数 handoff.nonce 时才切换工作台会话；Tab 1 编辑或 handoff 置空绝不卸载已完成的 Tab 2 报告
  const [appliedHandoff, setAppliedHandoff] = useState<ClaimHandoff | null>(() => nextHandoffState(null, handoff));
  const resolvedHandoff = nextHandoffState(appliedHandoff, handoff);
  if (resolvedHandoff !== appliedHandoff) {
    setAppliedHandoff(resolvedHandoff);
  }
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/claims", { signal: controller.signal, cache: "no-store" })
      .then(response => response.ok ? response.json() : null)
      .then(status => { if (status && typeof status.available === "boolean") setService(status); })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  return (
    <ClaimForm
      key={appliedHandoff ? String(appliedHandoff.nonce) : "manual"}
      handoff={appliedHandoff}
      pairRequest={pairRequest}
      service={service}
      edgePrivacy={edgePrivacy}
      togglePrivacy={() => setEdgePrivacy((v) => !v)}
    />
  );
}

function ClaimForm({ handoff, service, edgePrivacy, togglePrivacy, pairRequest }: {
  pairRequest: number;
  handoff?: ClaimHandoff | null;
  service: ClaimServiceStatus | null;
  edgePrivacy: boolean;
  togglePrivacy: () => void;
}) {
  const [claim, setClaim] = useState(handoff?.claim ?? "");
  const [citationContext, setCitationContext] = useState(handoff?.citationContext);
  const [sourceMode, setSourceMode] = useState<"doi" | "text" | "image">(handoff && !handoff.doi ? "text" : "doi");
  const [doi, setDoi] = useState(handoff?.doi ?? "");
  const [evidence, setEvidence] = useState("");
  const [label, setLabel] = useState(handoff?.doi ? "" : handoff?.evidenceLabel ?? "");
  const [edgeSummary, setEdgeSummary] = useState<ClientPrefilterResult | null>(null);
  const [importResetKey, setImportResetKey] = useState(0);
  const [charts, setCharts] = useState<SelectedChart[]>([]);
  const [chartNotice, setChartNotice] = useState<string | null>(null);
  const [handoffNotice, setHandoffNotice] = useState<string | null>(() => {
    if (!handoff) return null;
    if (!handoff.doi) return "已从论文正文带入引注句，请粘贴或导入对应文献的原文。";
    return handoff.claim
      ? `已带入正文引注句与 DOI（${handoff.doi}），可开始核查。`
      : `已带入 DOI（${handoff.doi}），请输入要核查的正文论断。`;
  });
  const [operation, setOperation] = useState<"initial" | "revision" | "visual" | null>(null);
  const running = operation !== null;
  const [ragSteps, setRagSteps] = useState<ClaimProgressEvent[]>([]);
  const [initial, setInitial] = useState<{ input: ClaimInput; result: ClaimResult; localFullText?: string; fromHistory?: boolean } | null>(null);
  const [revision, setRevision] = useState<ClaimResult | null>(null);
  const [visualResult, setVisualResult] = useState<{ result: VisualClaimResult; previews: string[] } | null>(null);
  const [pair, setPair] = useState<ComparisonSeed | null>(null);
  const [openedRequest, setOpenedRequest] = useState(handoff?.nonce ?? 0);
  if (pairRequest > openedRequest) {
    setOpenedRequest(pairRequest);
    if (!pair && !running) setPair({ claim, privacy: edgePrivacy });
  }
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [seconds, setSeconds] = useState(0);
  const history = useSyncExternalStore(subscribeClaimHistory, getClaimHistorySnapshot, getClaimHistoryServerSnapshot);
  const [historyOpen, setHistoryOpen] = useState(false);

  const abort = useRef<AbortController | null>(null);
  const chartRequest = useRef(0);
  const chartUrls = useRef(new Set<string>());
  const chartInput = useRef<HTMLInputElement>(null);
  const report = useRef<HTMLDivElement>(null);
  const draftField = useRef<HTMLTextAreaElement>(null);
  const comparisonHeading = useRef<HTMLHeadingElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);

  const claimLimit = service?.limits.claimChars ?? 2000;
  const evidenceLimit = service?.limits.evidenceChars ?? 160000;
  const tooLong = claim.length > claimLimit || (sourceMode === "text" && evidence.length > evidenceLimit);
  const hasSource = sourceMode === "doi" ? !!doi.trim() : sourceMode === "text" ? !!evidence.trim() : charts.length > 0;
  const canCheck = !running && !!claim.trim() && hasSource && !tooLong;
  const edited = draft?.trim();
  const canRecheck = !running && draft !== null && draft.length <= claimLimit && !!edited && edited !== initial?.result.claim && edited !== revision?.claim;
  const revisionEvidence = initial?.localFullText ?? initial?.input.evidenceText ?? "";

  useLayoutEffect(() => {
    const urls = chartUrls.current;
    return () => {
      abort.current?.abort();
      abort.current = null;
      chartRequest.current = -1;
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  useEffect(() => {
    const urls = visualResult?.previews ?? [];
    return () => { urls.forEach((u) => URL.revokeObjectURL(u)); };
  }, [visualResult]);

  useEffect(() => {
    if (!running) return;
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [running]);

  function upsertRagStep(progress: ClaimProgressEvent) {
    setRagSteps((prev) => {
      const idx = prev.findIndex((item) => item.stage === progress.stage && item.status === "running");
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = progress;
        return next;
      }
      return [...prev, progress];
    });
  }

  async function check(input: ClaimInput, mode: "initial" | "revision", prefilter?: ClientPrefilterResult | null, localFullText?: string) {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setOperation(mode); setError(null); setSeconds(0); setHandoffNotice(null);
    if (mode === "initial") setImportResetKey((n) => n + 1);
    setRagSteps(prefilter ? [{
      stage: "source",
      status: "done",
      label: "本地正文预筛完成",
      detail: prefilterSummary(prefilter),
      ms: prefilter.ms,
    }] : []);
    if (mode === "initial") {
      setInitial(null); setRevision(null); setVisualResult(null); setDraft(null);
      setEdgeSummary(prefilter ?? null);
    }
    requestAnimationFrame(() => report.current?.scrollIntoView({ behavior: scrollBehavior(), block: "start" }));
    try {
      const answer = await requestClaim(input, controller.signal, p => {
        if (abort.current === controller) upsertRagStep(p);
      });
      controller.signal.throwIfAborted();
      const body = prefilter ? { ...answer, warnings: [...answer.warnings, "送审前已在本机预筛。" + prefilterSummary(prefilter)] } : answer;
      if (mode === "initial") {
        setInitial({ input, result: body, localFullText });
        requestAnimationFrame(() => {
          if (abort.current !== controller || controller.signal.aborted) return;
          const section = document.getElementById("evidence-report");
          if (section && section.getBoundingClientRect().top > window.innerHeight / 2) {
            section.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
          }
        });
        if (body.status === "complete") {
          saveClaimHistory({
            claim: body.claim,
            verdict: body.verdict,
            sourceLabel: body.source?.title || body.source?.label || input.doi || "用户提供文本",
            input,
            result: body,
          });
        }
      } else if (body.status === "complete") {
        setRevision(body); setDraft(null);
        setEdgeSummary(prefilter ?? null);
        if (initial) {
          saveClaimHistory({
            claim: initial.result.claim,
            verdict: body.verdict,
            sourceLabel: body.source?.title || body.source?.label || initial.input.doi || "用户提供文本",
            input: initial.input,
            result: initial.result,
            revision: body,
          });
        }
        requestAnimationFrame(() => comparisonHeading.current?.focus({ preventScroll: true }));
      } else {
        setError(`修订复核未完成。${body.explanation}`);
      }
    } catch (err) {
      if (abort.current === controller) setError(controller.signal.aborted ? (mode === "revision" ? "已停止复核，当前草稿可以继续修改。" : "已停止论断核查，本次没有形成判断。") : formatClientError(err));
    } finally {
      if (abort.current === controller) setOperation(null);
    }
  }

  async function checkVisual() {
    if (!charts.length) return;
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setOperation("visual"); setError(null); setSeconds(0); setHandoffNotice(null);
    setImportResetKey((n) => n + 1);
    setInitial(null); setRevision(null); setVisualResult(null); setDraft(null);
    setRagSteps([
      { stage: "source", status: "done", label: `已准备 ${charts.length} 张图表截图`, detail: "浏览器端已完成尺寸缩放与 EXIF 元数据清除" },
      { stage: "judge", status: "running", label: "多模态视觉核查中", detail: "读取图表中可见数值、坐标轴与图例，对比正文论断" },
    ]);
    requestAnimationFrame(() => report.current?.scrollIntoView({ behavior: scrollBehavior(), block: "start" }));
    try {
      const form = new FormData();
      form.set("claim", claim.trim());
      charts.forEach((item, idx) => form.append("image", item.blob, `chart-${idx + 1}.${item.blob.type === "image/png" ? "png" : "jpg"}`));
      const response = await fetch("/api/claims/vision", { method: "POST", body: form, signal: controller.signal });
      const body = await response.json() as VisualClaimResult & { error?: string };
      if (!response.ok) throw new Error(typeof body?.error === "string" ? body.error : "图表核查未完成，请稍后重试");
      controller.signal.throwIfAborted();
      // 为报告创建独立的图片预览 URL，避免移除输入截图时使已出报告的原图链接失效
      setVisualResult({ result: body, previews: charts.map((c) => URL.createObjectURL(c.blob)) });
    } catch (err) {
      if (abort.current === controller) setError(controller.signal.aborted ? "已停止图表核查。" : formatClientError(err));
    } finally {
      if (abort.current === controller) setOperation(null);
    }
  }

  async function addChartFiles(files: File[]) {
    setError(null);
    setChartNotice(null);
    const valid = files.filter((f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(f.name));
    if (!valid.length) { setError("请选择 PNG、JPG、WebP 或 GIF 格式的图表截图。"); return; }
    const remaining = MAX_VISUAL_IMAGES - charts.length;
    if (remaining <= 0) { setError(`每次最多上传 ${MAX_VISUAL_IMAGES} 张图表截图，请先移除已有图片。`); return; }
    const request = ++chartRequest.current;
    try {
      const picked = valid.slice(0, remaining);
      const blobs = await Promise.all(picked.map(prepareChartImage));
      if (chartRequest.current !== request) return;
      const totalBytes = charts.reduce((s, c) => s + c.blob.size, 0) + blobs.reduce((s, b) => s + b.size, 0);
      if (totalBytes > UPLOAD_LIMIT_BYTES) throw new Error(`图表合计超过 ${UPLOAD_LIMIT_MIB} MiB，请压缩后重试。`);
      const next: SelectedChart[] = blobs.map((blob, i) => ({
        id: `${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
        name: picked[i].name,
        blob,
        previewUrl: URL.createObjectURL(blob),
      }));
      next.forEach((chart) => chartUrls.current.add(chart.previewUrl));
      setCharts((prev) => [...prev, ...next]);
    } catch (err) {
      if (chartRequest.current === request) setError(err instanceof Error ? err.message : "图片处理失败，请重试。");
    }
  }

  function removeChart(id: string) {
    chartRequest.current++;
    const target = charts.find((c) => c.id === id);
    if (target) {
      URL.revokeObjectURL(target.previewUrl);
      chartUrls.current.delete(target.previewUrl);
    }
    setCharts((prev) => prev.filter((c) => c.id !== id));
  }

  function clearChartInputs() {
    chartRequest.current++;
    chartUrls.current.forEach((url) => URL.revokeObjectURL(url));
    chartUrls.current.clear();
    setCharts([]);
    setChartNotice(null);
  }

  async function loadDemoChart() {
    setCitationContext(undefined);
    clearChartInputs();
    setImportResetKey((n) => n + 1);
    const request = chartRequest.current;
    setError(null);
    setHandoffNotice(null);
    setSourceMode("image");
    setClaim(DEMO_CHART_CLAIM);
    setDoi(""); setEvidence(""); setLabel(""); setEdgeSummary(null);
    setInitial(null); setRevision(null); setVisualResult(null); setDraft(null);
    try {
      const res = await fetch("/samples/demo-chart.png");
      if (!res.ok) throw new Error("示例图表加载失败");
      const blob = await res.blob();
      if (chartRequest.current !== request) return;
      const previewUrl = URL.createObjectURL(blob);
      chartUrls.current.add(previewUrl);
      setCharts([{ id: previewUrl, name: "demo-chart.png", blob, previewUrl }]);
      setChartNotice("已载入公开样本数据重绘的演示柱状图（GPT-3.5 55% vs GPT-4 18%），可点击「核查图表论断」体验多模态核验。");
    } catch (err) {
      if (request === chartRequest.current) setError(formatClientError(err, "示例图表加载失败"));
    }
  }

  function checkInitial() {
    window.dispatchEvent(new Event(RUN_STARTED));
    if (sourceMode === "image") {
      void checkVisual();
      return;
    }
    if (sourceMode === "doi") {
      void check({ claim, doi: doi.trim(), citationContext }, "initial", null);
      return;
    }
    checkText(claim, evidence, label, "initial", citationContext);
  }

  function checkText(textClaim: string, sourceText: string, sourceLabel: string | undefined, mode: "initial" | "revision", context?: CitationContext) {
    const prefilter = edgePrivacy ? runClientPrivacyPrefilter(textClaim, sourceText) : null;
    if (prefilter && !prefilter.selectedText) {
      setError("清洗后没有可提交的正文，请提供可读的证据。");
      return;
    }
    void check({
      claim: textClaim,
      citationContext: context,
      evidenceText: prefilter?.selectedText ?? sourceText,
      evidenceLabel: sourceLabel?.trim() || "用户提供的文献文本",
    }, mode, prefilter, mode === "initial" && prefilter ? sourceText : undefined);
  }

  function checkRevision() {
    if (!initial || !draft) return;
    if (initial.input.doi) void check({ doi: initial.input.doi, claim: draft }, "revision");
    else checkText(draft, revisionEvidence, initial.input.evidenceLabel, "revision");
  }

  function example(kind: "doi" | "text" | "compound" | "overlap") {
    setCitationContext(undefined);
    clearChartInputs();
    setImportResetKey((n) => n + 1);
    setEdgeSummary(null);
    setSourceMode(kind === "doi" ? "doi" : "text");
    setHandoffNotice(null);
    setEvidence(""); setLabel(""); setDoi("");
    if (kind === "doi") { setDoi("10.1038/s41598-023-41032-5"); setClaim("在该研究样本中，GPT-3.5生成引文的55%为虚构，GPT-4为18%。"); }
    else if (kind === "overlap") {
      setLabel("读者调查（虚构）");
      setEvidence("这是一份模拟调查。图书馆对50名读者开展借阅调查。按读者证号分别去重后，这50名读者中有32人借阅了推理小说，有29人借阅了漫画。调查允许多选，也可以两类都不借。调查员只保留了两类书的汇总数据。");
      setClaim("在本次读者调查中，至少有11名读者既借阅了推理小说，又借阅了漫画。");
    }
    else if (kind === "compound") {
      setLabel("分句核查演示（虚构）");
      setEvidence("以下为虚构的演示材料。研究招募了40名大学生。每名学生在四周内完成了同一套练习。研究人员记录了每周测验成绩，未收集毕业后的就业情况。");
      setClaim("研究招募了40名大学生，且所有人毕业后都在三个月内找到了工作。");
    }
    else { setLabel("演示研究片段（虚构）"); setEvidence(DEMO_EVIDENCE); setClaim("这项研究招募了400名大学生。"); }
    setError(null); setInitial(null); setRevision(null); setVisualResult(null); setDraft(null);
  }

  function restoreHistory(entry: ClaimHistoryEntry) {
    setCitationContext(entry.input.citationContext);
    abort.current?.abort();
    abort.current = null;
    clearChartInputs();
    setImportResetKey((n) => n + 1);
    setRagSteps([]); setEdgeSummary(null);
    setOperation(null);
    setError(null);
    setHandoffNotice(null);
    setVisualResult(null);
    setDraft(null);
    setClaim(entry.input.claim);
    setDoi(""); setEvidence(""); setLabel("");
    if (entry.input.doi) {
      setSourceMode("doi");
      setDoi(entry.input.doi);
    } else {
      setSourceMode("text");
      setEvidence(entry.input.evidenceText ?? "");
      setLabel(entry.input.evidenceLabel ?? "");
    }
    setInitial({ input: entry.input, result: entry.result, fromHistory: true });
    setRevision(entry.revision ?? null);
    setHistoryOpen(false);
    requestAnimationFrame(() => report.current?.scrollIntoView({ behavior: scrollBehavior(), block: "start" }));
  }

  function importEvidence(text: string, filename?: string) {
    setEvidence(text);
    setLabel(filename ?? "");
    setDoi("");
    clearChartInputs();
    setInitial(null); setRevision(null); setVisualResult(null); setDraft(null);
    setError(null); setEdgeSummary(null); setRagSteps([]); setHandoffNotice(null);
  }

  function download() {
    if (!initial) return;
    const title = revision ? "论断修订对照报告" : "论断核查报告";
    saveFile(reportHtml(buildClaimReport(initial.result, revision ?? undefined), title), "text/html;charset=utf-8", `${title}-${localDate()}.html`);
  }

  function provideText() {
    if (!initial || running || !initial.input.doi || initial.result.source?.scope !== "abstract") return;
    const previous = initial.input;
    setClaim(previous.claim);
    setCitationContext(previous.citationContext);
    setSourceMode("text");
    setDoi(""); setLabel(""); setEvidence(""); clearChartInputs();
    setImportResetKey(n => n + 1);
    setEdgeSummary(null); setRagSteps([]); setError(null);
    setInitial(null); setRevision(null); setVisualResult(null); setDraft(null);
    setHandoffNotice(`已保留原论断。请核对文献 DOI ${previous.doi}，再提供原文。新结果只依据你提交的文字。`);
    requestAnimationFrame(() => {
      const field = document.getElementById("claim-evidence");
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ block: "center", behavior: scrollBehavior() });
    });
  }

  function beginRevision() {
    if (!initial) return;
    setError(null);
    setDraft(revision?.claim ?? initial.result.claim);
    requestAnimationFrame(() => draftField.current?.focus());
  }

  function discardDraft() {
    setDraft(null); setError(null);
    requestAnimationFrame(() => editButton.current?.focus({ preventScroll: true }));
  }

  function compare(carry: boolean) {
    if (running) return;
    const first = carry && initial && matchesEvidence(initial.input, initial.result)
      ? { input: initial.input, result: initial.result, prefiltered: !!initial.localFullText } : undefined;
    setPair({ claim: first?.result.claim ?? claim, first, privacy: edgePrivacy });
    window.dispatchEvent(new Event(RUN_STARTED));
  }

  if (pair) return <SourceComparison seed={pair} onClose={() => {
    setPair(null);
    requestAnimationFrame(() => document.getElementById("claim-text")?.focus());
  }} />;

  const actions = <div className="flex flex-wrap gap-2">
    {initial?.result.status === "complete" && draft === null && !revision &&
      <button type="button" disabled={running} className={secondaryButton} onClick={() => compare(true)}>再查一份来源</button>}
    {initial?.result.status === "complete" && draft === null && <button type="button" ref={editButton} className={revisionButton} onClick={beginRevision}>{revision ? "继续修改并复核" : "修改这句话并复核"}</button>}
    <button type="button" onClick={download} title="网页格式，可以打印或另存为 PDF" className={secondaryButton}><IconDownload className="text-[15px]" />{revision ? "下载修订对照报告" : "下载论断报告"}</button>
  </div>;

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4 md:mb-8">
        <div className="min-w-0 flex-1 basis-[31rem]">
        <h2 className="reveal font-serif text-[28px] font-bold leading-tight tracking-[0.02em] sm:text-[36px]" style={delay(160)}>这句话，原文或图表支持吗？</h2>
        <p className="reveal mt-3 text-[15px] leading-7 text-ink-soft sm:text-[16px]" style={delay(220)}>输入论断，提供 DOI、原文或图表。核查后可逐句回到证据，也能换一份来源，比较同一句话得到的不同判断。</p>
        </div>
        <button type="button" disabled={running} onClick={() => compare(false)}
          className="group flex w-full items-center gap-3 rounded-xl border border-seal/25 bg-card px-4 py-3 text-left shadow-sm hover:border-seal/60 focus-visible:outline-2 focus-visible:outline-seal disabled:opacity-50 sm:w-auto">
          <span aria-hidden className="font-mono text-xl text-seal">A⇄B</span>
          <span><strong className="block font-serif">双来源对读</strong><span className="block text-xs leading-5 text-ink-faint">独立核查，逐份看引句</span></span>
          <IconArrow className="ml-auto text-seal transition-transform group-hover:translate-x-0.5" />
        </button>
      </div>

      {handoffNotice && (
        <div role="status" className="enter mb-4 flex items-center justify-between gap-3 rounded-xl border border-jade/30 bg-jade/[0.06] px-4 py-2.5 text-[13px] text-jade">
          <span className="inline-flex items-center gap-1.5"><IconCheck className="shrink-0 text-[14px]" />{handoffNotice}</span>
          <button type="button" onClick={() => setHandoffNotice(null)} className="shrink-0 text-[12px] underline underline-offset-4">知道了</button>
        </div>
      )}

      <section className="card reveal space-y-4 p-4 min-[360px]:p-5 sm:p-6" style={delay(280)}>
        <div>
          <div className="mb-2 flex items-baseline justify-between gap-3">
            <label className="text-[14px] font-semibold text-ink" htmlFor="claim-text">正文中的论断</label>
            <span className={`font-mono text-[12px] ${claim.length > claimLimit ? "text-seal" : "text-ink-faint"}`}>{claim.length.toLocaleString()} / {claimLimit.toLocaleString()}</span>
          </div>
          <textarea
            id="claim-text"
            value={claim}
            onChange={event => { setClaim(event.target.value); setCitationContext(undefined); }}
            onKeyDown={event => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && canCheck) {
                event.preventDefault();
                checkInitial();
              }
            }}
            disabled={running}
            rows={3}
            className={`${field} autogrow min-h-[6.5rem] resize-y font-serif`}
            placeholder="例如：这项研究证明，某种方法能够显著提高学习效果。"
          />
          {citationContext && <p className="mt-2 break-words text-[12.5px] leading-6 text-ink-soft">随论断提交的引注原句（所选文献 {citationContext.reference}，标记 {citationContext.marker}）：{citationContext.sentence}</p>}
        </div>

        <fieldset disabled={running} className="flex flex-wrap items-center gap-2.5 sm:gap-3">
          <legend className="sr-only">证据来自哪里</legend>
          <span aria-hidden className="text-[14px] font-semibold text-ink">证据来自</span>
          <div className="inline-grid max-w-full grid-cols-3 rounded-full border border-rule bg-paper-deep/70 p-0.5 text-[11px] max-[390px]:w-full min-[390px]:p-1 min-[390px]:text-[12.5px] sm:text-[13.5px]">
            {([["doi", "DOI 查原文"], ["text", "提供文献正文"], ["image", "论文图表截图"]] as const).map(([value, labelText]) => (
              <label key={value} className={`flex min-w-0 cursor-pointer items-center justify-center rounded-full px-1 py-1.5 text-center leading-tight transition duration-300 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-seal min-[390px]:whitespace-nowrap min-[390px]:px-2.5 sm:px-3.5 ${sourceMode === value ? "bg-card font-semibold text-ink shadow-[0_1px_2px_rgb(40_28_14/0.12)]" : "text-ink-soft hover:text-ink"}`}>
                <input type="radio" name="claim-source" checked={sourceMode === value} onChange={() => { setSourceMode(value); setCitationContext(undefined); setImportResetKey((n) => n + 1); }} className="sr-only" />
                {labelText}
              </label>
            ))}
          </div>
        </fieldset>

        {sourceMode === "doi" && <div className="enter">
          <label htmlFor="claim-doi" className="mb-2 block text-[14px] font-semibold text-ink">文献 DOI</label>
          <input id="claim-doi" value={doi} onChange={event => { setDoi(event.target.value); setCitationContext(undefined); }} disabled={running} className={`${field} font-mono`} placeholder="10.1038/s41598-023-41032-5" />
          <p className="mt-2 text-[12.5px] leading-6 text-ink-faint">优先读取 Europe PMC、PMC 开放存储、PLOS 出版社或 arXiv 的开放获取全文，取不到再用 Crossref / OpenAlex 摘要；长文自动启用 BM25 + 本机向量 + 跨语言扩展词 + 模型重排混合检索。</p>
        </div>}

        {sourceMode === "text" && <div className="enter space-y-3">
          <div>
            <label htmlFor="evidence-label" className="mb-2 block text-[14px] font-semibold text-ink">来源说明</label>
            <input id="evidence-label" value={label} onChange={event => setLabel(event.target.value)} disabled={running} maxLength={200} className={field} placeholder="文献题名、章节或文件名" />
          </div>
          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="claim-evidence" className="text-[14px] font-semibold text-ink">文献原文</label>
              <span className="flex flex-wrap items-center"><DocumentImport onImport={importEvidence} resetKey={importResetKey} disabled={running} purpose="evidence" /></span>
            </div>
            <textarea id="claim-evidence" value={evidence} onChange={event => { setEvidence(event.target.value); setImportResetKey((n) => n + 1); }} disabled={running} rows={8} className={`${field} resize-y`} placeholder="粘贴摘要或相关章节，也可以从上方导入文档。" />
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <p className={`text-[12.5px] leading-6 ${evidence.length > evidenceLimit ? "text-seal" : "text-ink-faint"}`}>{evidence.length.toLocaleString()} / {evidenceLimit.toLocaleString()} 字符 · 请确认来源真实、内容完整。</p>
              <button
                type="button"
                role="switch"
                aria-checked={edgePrivacy}
                disabled={running}
                onClick={togglePrivacy}
                title="在本机按论断筛选最多 6 个正文片段，短文可能全部入选"
                className="inline-flex h-8 items-center gap-2 rounded-full border border-rule bg-paper/70 px-3 text-[12px] text-ink-soft transition hover:border-jade/50 hover:text-ink focus-visible:outline-2 focus-visible:outline-seal disabled:opacity-50"
              >
                <span aria-hidden className={`relative h-[16px] w-7 shrink-0 rounded-full transition-colors duration-300 ${edgePrivacy ? "bg-jade" : "bg-ink/20"}`}>
                  <span className={`absolute left-[2px] top-[2px] size-[12px] rounded-full bg-white shadow-xs transition-transform duration-300 ${edgePrivacy ? "translate-x-[12px]" : ""}`} />
                </span>
                本地预筛（最多 6 段）
              </button>
            </div>
            <p className="mt-2 text-[12.5px] leading-5 text-ink-soft">导入文档会先把文件上传到服务器提取文字。要在本机筛选后再发送，可直接粘贴正文。</p>
            {edgePrivacy ? <div className="mt-2 space-y-2 rounded-xl border border-jade/25 bg-jade/[0.04] p-3">
              <p className="text-[12.5px] leading-5 text-ink-soft">核查时会向服务器发送论断、来源说明和本机选中的正文。正文分成 6 段或更少时，清洗后的内容会全部发送。</p>
              <LocalEvidencePreview id="claim-evidence-preview" claim={claim} evidence={evidence} disabled={!canCheck} />
            </div> : <p className="mt-1 text-[12.5px] leading-5 text-ink-soft">当前核查将向服务器发送完整的输入正文。</p>}
          </div>
        </div>}

        {sourceMode === "image" && <div className="enter space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[14px] font-semibold text-ink">论文图表 / 结果表格截图（最多 {MAX_VISUAL_IMAGES} 张）</span>
            <input
              ref={chartInput}
              type="file"
              accept={IMAGE_ACCEPT}
              multiple
              disabled={running}
              className="sr-only"
              aria-label="上传论文图表或表格截图"
              onChange={(event) => {
                const files = [...(event.target.files ?? [])];
                if (files.length) void addChartFiles(files);
                event.target.value = "";
              }}
            />
            <button type="button" disabled={running || charts.length >= MAX_VISUAL_IMAGES} onClick={() => chartInput.current?.click()} className={secondaryButton}>
              <IconCamera className="text-[15px]" />
              选择图表截图
            </button>
          </div>
          {charts.length > 0 ? (
            <div className="grid gap-3 sm:grid-cols-2">
              {charts.map((item, idx) => (
                <div key={item.id} className="relative overflow-hidden rounded-xl border border-rule bg-paper/50 p-2.5">
                  <a href={item.previewUrl} target="_blank" rel="noreferrer" className="block">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={item.previewUrl} alt={`图表 ${idx + 1}：${item.name}`} className="h-40 w-full rounded-lg bg-white object-contain" />
                  </a>
                  <div className="mt-2 flex items-center justify-between gap-2 text-[12px] text-ink-faint">
                    <span className="truncate">图 {idx + 1} · {item.name}</span>
                    <button type="button" disabled={running} onClick={() => removeChart(item.id)} className="shrink-0 text-seal hover:underline">移除</button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <button
              type="button"
              disabled={running}
              onClick={() => chartInput.current?.click()}
              className="flex w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-rule bg-paper/45 px-4 py-7 text-center text-[13.5px] text-ink-soft transition hover:border-seal/45 hover:bg-paper/80 focus-visible:outline-2 focus-visible:outline-seal"
            >
              <IconChart className="text-[22px] text-seal" />
              <span>点击上传论文中的柱状图、折线图或实验结果表格截图</span>
              <span className="text-[12px] text-ink-faint">浏览器会自动缩放并清除 EXIF 信息，由视觉模型对照可见数值核验正文论断</span>
            </button>
          )}
          {chartNotice && <p role="status" className="text-[12.5px] leading-6 text-jade">{chartNotice}</p>}
        </div>}

        {tooLong && <p role="alert" className="text-[13px] text-seal">内容超过长度限制，请缩短论断或选择更相关的原文章节。</p>}

        <div className="flex flex-wrap items-center gap-2 border-t border-hair pt-4">
          <button type="button" disabled={running} onClick={() => example("doi")} className="inline-flex h-9 items-center rounded-full px-3 text-[13px] text-seal transition hover:bg-seal/8 focus-visible:outline-2 focus-visible:outline-seal disabled:opacity-45">试用开放全文 DOI</button>
          <button type="button" disabled={running} onClick={() => example("text")} className="inline-flex h-9 items-center rounded-full px-3 text-[13px] text-seal transition hover:bg-seal/8 focus-visible:outline-2 focus-visible:outline-seal disabled:opacity-45">试用矛盾材料</button>
          <button type="button" disabled={running} onClick={() => example("compound")} className="inline-flex h-9 items-center rounded-full px-3 text-[13px] text-seal transition hover:bg-seal/8 focus-visible:outline-2 focus-visible:outline-seal disabled:opacity-45">试用分句对照</button>
          <button type="button" disabled={running} onClick={() => example("overlap")} className="inline-flex h-9 items-center rounded-full px-3 text-[13px] text-seal transition hover:bg-seal/8 focus-visible:outline-2 focus-visible:outline-seal disabled:opacity-45">试用交集复算</button>
          <button type="button" disabled={running} onClick={() => void loadDemoChart()} className="inline-flex h-9 items-center gap-1 rounded-full px-3 text-[13px] text-seal transition hover:bg-seal/8 focus-visible:outline-2 focus-visible:outline-seal disabled:opacity-45"><IconChart className="text-[14px]" />试用图表核查</button>
          {history.length > 0 && (
            <button
              type="button"
              disabled={running}
              onClick={() => setHistoryOpen((v) => !v)}
              aria-expanded={historyOpen}
              className={`inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[13px] transition focus-visible:outline-2 focus-visible:outline-seal ${historyOpen ? "bg-paper-deep text-ink" : "text-ink-soft hover:bg-paper-deep/80 hover:text-ink"}`}
            >
              <IconHistory className="text-[14px]" />
              历史 ({history.length})
            </button>
          )}
          <span className="ml-auto flex items-center gap-1 max-sm:w-full max-sm:flex-wrap max-sm:gap-y-2">
            {(operation === "initial" || operation === "visual") && <button type="button" onClick={() => abort.current?.abort()} className="inline-flex h-9 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[13px] text-ink-soft transition hover:bg-paper-deep/80 hover:text-seal focus-visible:outline-2 focus-visible:outline-seal"><IconStop className="text-[15px]" />停止</button>}
            <button
              type="button"
              disabled={!canCheck}
              onClick={checkInitial}
              onPointerDown={(e) => { if (canCheck) inkDrop(e); }}
              className={`ink group inline-flex h-10 min-w-fit shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full px-5 text-[14.5px] font-semibold tracking-[0.06em] transition duration-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal max-sm:grow ${running ? "cursor-progress bg-seal text-card" : canCheck ? "bg-seal text-card shadow-[0_10px_24px_-12px_rgb(184_50_42/0.85)] hover:-translate-y-px hover:bg-seal-deep" : "cursor-not-allowed bg-ink/10 text-ink-faint"}`}
            >
              {operation === "initial" || operation === "visual"
                ? <><span aria-hidden className="progress-sheen absolute inset-0 -z-10" />正在核查证据…</>
                : <>{sourceMode === "image" ? "核查图表论断" : "核查论断"}<IconArrow className="text-[15px] transition-transform duration-300 group-hover:translate-x-0.5" /></>}
            </button>
          </span>
        </div>

        {historyOpen && history.length > 0 && (
          <div className="rounded-xl border border-hair bg-paper/60 p-3">
            <div className="mb-2 flex items-center justify-between gap-2 text-[12px] text-ink-faint">
              <span>最近论断核查记录（仅保存在本机浏览器）</span>
              <button type="button" onClick={() => { clearClaimHistory(); setHistoryOpen(false); }} className="underline decoration-dotted underline-offset-4 hover:text-seal">清空全部</button>
            </div>
            <ul className="space-y-1.5">
              {history.map((item) => (
                <li key={item.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-card px-3 py-2 text-[12.5px]">
                  <button type="button" onClick={() => restoreHistory(item)} className="min-w-0 flex-1 truncate text-left font-medium text-ink hover:text-seal" title={item.claim}>
                    {item.verdict && <span className="mr-1.5 rounded px-1.5 py-0.5 text-[11px] font-semibold" style={{ color: VERDICT_COLORS[item.verdict], backgroundColor: `color-mix(in srgb, ${VERDICT_COLORS[item.verdict]} 10%, transparent)` }}>{CLAIM_LABELS[item.verdict]}</span>}
                    {item.claim}
                  </button>
                  <button type="button" onClick={() => removeClaimHistory(item.id)} className="text-[11.5px] text-ink-faint hover:text-seal">删除</button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
      <p className="reveal mt-3 flex items-start gap-1.5 px-1 text-[12.5px] leading-6 text-ink-faint" style={delay(340)}>
        <IconShield className="mt-[5px] shrink-0 text-[14px]" />
        <span>点击核查后，论断及召回片段（或上传的图表截图）会发送给 DeepSeek。请仅提供你有权处理的内容。{service && !service.available && " 当前 AI 服务未配置，暂时不能生成论断判断。"}</span>
      </p>

      <div ref={report} className="mt-10 min-w-0 scroll-mt-24 space-y-3">
        {running && operation && <RagPipelinePanel steps={ragSteps} operation={operation} seconds={seconds} />}
        {error && <p role="alert" className="enter rounded-xl border border-seal/30 bg-seal/5 px-5 py-4 text-[14px] leading-7 text-seal">{error}</p>}
        {visualResult && <VisualClaimCard result={visualResult.result} previews={visualResult.previews} />}
        {initial ? <>
          {edgeSummary && (
            <div
              role="status"
              className={`enter space-y-1.5 rounded-xl border px-4 py-2.5 text-[12.5px] leading-6 ${
                edgeSummary.zeroMatchFallback
                  ? "border-amber/35 bg-amber/[0.06] text-amber"
                  : "border-jade/25 bg-jade/[0.05] text-jade"
              }`}
            >
              <div className="flex items-start gap-2">
                <IconShield className="mt-1 shrink-0 text-[14px]" />
                <span>
                  最近一次核查采用本地预筛。{prefilterSummary(edgeSummary)}
                  {edgeSummary.scrubbedHiddenCount > 0 ? `本机已清除 ${edgeSummary.scrubbedHiddenCount} 处隐形字符。` : ""}
                </span>
              </div>
              {edgeSummary.zeroMatchFallback && (
                <p className="pl-5 text-[12px] leading-5 text-amber">
                  提示：本机预筛未匹配到与论断重叠的关键词（常见于跨语种论断与原文），已回退发送前 {edgeSummary.selectedChunks} 段，可能遗漏后文关键结果；建议关闭「本地预筛」改由服务端跨语言检索，或先用同语种关键词复核。
                </p>
              )}
            </div>
          )}
          {draft !== null && <section className="card enter space-y-3 p-5 sm:p-6">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <label htmlFor="claim-revision" className="font-serif text-[20px] font-bold">修订后的论断</label>
              <span className={`font-mono text-[12px] ${draft.length > claimLimit ? "text-seal" : "text-ink-faint"}`}>{draft.length.toLocaleString()} / {claimLimit.toLocaleString()}</span>
            </div>
            <p id="revision-source" className="break-words text-[13.5px] leading-6 text-ink-soft">{initial.input.doi
              ? `复核沿用 DOI ${initial.input.doi}，重新获取可用全文或摘要。`
              : `复核使用${initial.fromHistory ? "这条历史记录在本机保存的证据" : "初检时提供的原文"}（${initial.input.evidenceLabel || "用户提供文本"}）。${edgePrivacy ? "会按修订后的论断在本机重新选段。" : "当前将发送这份正文的全部内容。"}`}</p>
            <textarea id="claim-revision" ref={draftField} aria-describedby="revision-source" value={draft} onChange={event => setDraft(event.target.value)} disabled={running} rows={3} className={`${field} resize-y font-serif`} />
            {!initial.input.doi && edgePrivacy && <LocalEvidencePreview id="revision-evidence-preview" claim={draft} evidence={revisionEvidence} disabled={!canRecheck} />}
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={revisionButton} disabled={!canRecheck} onClick={checkRevision}>复核修订稿</button>
              {operation === "revision"
                ? <button type="button" className={secondaryButton} onClick={() => abort.current?.abort()}><IconStop />停止复核</button>
                : <button type="button" className={secondaryButton} onClick={discardDraft}>放弃本次编辑</button>}
            </div>
            {revision && <p className="text-[12.5px] text-ink-faint">复核完成后更新修订稿，始终与初检的原论断比较。</p>}
          </section>}
          {revision && <div className="flex flex-wrap items-end justify-between gap-3 pt-1">
            <h2 ref={comparisonHeading} tabIndex={-1} className="font-serif text-[25px] font-bold">修订前后对照</h2>
            {actions}
          </div>}
          {revision && <nav aria-label="跳转到两次核查的依据" className="grid gap-2 md:hidden">
            {[{ label: "初检", finding: initial.result, target: "evidence" }, { label: "最新复核", finding: revision, target: "revision-evidence" }].map(({ label: navLabel, finding, target }) => (
              <a key={target} href={`#${target}-report`} className="rounded-xl border border-rule bg-card px-3.5 py-2.5">
                <span className="block text-[12px] font-semibold text-seal">{navLabel} · {finding.verdict && CLAIM_LABELS[finding.verdict]} ↓</span>
                <span className="mt-0.5 block break-words text-[14px]">{finding.claim}</span>
              </a>
            ))}
          </nav>}
          <div className={revision ? "grid items-start gap-4 md:grid-cols-2" : ""}>
            <ClaimFinding result={initial.result} title={revision ? "初检 · 原论断" : "论断核查报告"} idPrefix="evidence" actions={revision ? undefined : actions}
              onProvideText={!running && !revision && draft === null && sourceMode === "doi" && initial.input.doi === doi.trim() && initial.input.claim === claim ? provideText : undefined} />
            {revision && <ClaimFinding key={revision.claim} result={revision} title="最新复核 · 修订论断" idPrefix="revision-evidence" />}
          </div>
        </> : !running && !visualResult && (
          <ol className="reveal grid gap-3 sm:grid-cols-3" style={delay(400)}>
            {STEPS.map(([title, desc], i) => (
              <li key={title} className="rounded-2xl border border-hair bg-card/60 p-4">
                <span className="font-mono text-[11.5px] text-seal">0{i + 1}</span>
                <p className="mt-1 font-serif text-[15.5px] font-bold text-ink">{title}</p>
                <p className="mt-1 text-[13px] leading-6 text-ink-faint">{desc}</p>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
