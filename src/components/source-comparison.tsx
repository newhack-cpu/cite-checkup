"use client";

import { useEffect, useRef, useState } from "react";
import { requestClaim } from "@/lib/claim-client";
import { ratioGap, ratioNote } from "@/lib/claims/ratio-note";
import { countNote } from "@/lib/claims/count-proof";
import { buildComparisonReport, CLAIM_LABELS, claimScopeLabel } from "@/lib/claim-report";
import { canReuse, comparisonInput, comparisonSummary, materialFrom, sameMaterial,
  type ComparedSource, type ComparisonMaterial } from "@/lib/claims/comparison";
import { MAX_CLAIM_CHARS, MAX_EVIDENCE_CHARS } from "@/lib/claims/request";
import { runClientPrivacyPrefilter } from "@/lib/claims/client-retrieval";
import type { ClaimInput, ClaimVerdict } from "@/lib/claims/types";
import { RUN_STARTED } from "@/lib/onboarding";
import { scrollBehavior } from "@/lib/motion";
import { localDate, reportHtml, saveFile } from "@/lib/report-html";
import { ClaimFinding } from "./claim-finding";
import { DocumentImport } from "./document-import";
import { IconArrow, IconDownload, IconStop } from "./icons";
import { formatClientError } from "./network-error";

type Side = 0 | 1;
type Pair<T> = [T, T];
type Slot = { source?: ComparedSource; detail?: string; error?: string };
const sides = [0, 1] as const;
const letters = ["A", "B"] as const;
const accent: Record<ClaimVerdict, string> = { supported: "text-jade", contradicted: "text-seal", partially_supported: "text-amber", insufficient_evidence: "text-slate" };
const field = "w-full rounded-xl border border-rule bg-card px-3.5 py-2.5 text-[14.5px] leading-7 outline-none focus:border-seal/60 focus:ring-4 focus:ring-seal/10 disabled:opacity-70";
const button = "inline-flex min-h-10 items-center justify-center gap-2 rounded-full border border-rule bg-card px-4 py-2 text-sm font-medium hover:border-seal/60 focus-visible:outline-2 focus-visible:outline-seal disabled:opacity-50";
const submit = "inline-flex min-h-11 items-center justify-center gap-2 rounded-full bg-seal px-5 py-2 text-sm font-semibold text-card enabled:hover:bg-seal-deep disabled:bg-ink/10 disabled:text-ink-faint";
const sampleClaim = "校图书馆春季读书会的报名者中，80% 实际到场。";
const sample = [
  { evidenceLabel: "馆讯初稿（虚构）", evidenceText: "虚构材料。校图书馆举办春季读书会。初步签到记录显示，报名的50人中有40人实际到场。馆讯初稿使用了这份记录。" },
  { evidenceLabel: "核对后的签到记录（虚构）", evidenceText: "虚构材料。校图书馆复查了春季读书会的签到表，发现代签并更正了统计。核对后的记录显示，报名的50人中有36人实际到场。" },
] as const;

function pairWith<T>(pair: Pair<T>, index: Side, value: T): Pair<T> {
  return index === 0 ? [value, pair[1]] : [pair[0], value];
}

function Preview({ material, claim }: { material: ComparisonMaterial; claim: string }) {
  const [open, setOpen] = useState(false);
  const value = open ? runClientPrivacyPrefilter(claim, material.text) : null;
  return (
    <div className="mt-2 text-xs text-ink-soft">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="py-1 text-seal underline underline-offset-4">{open ? "收起预览" : "预览待发送的正文"}</button>
      {value && <>
        <p>{value.zeroMatchFallback ? "未命中关键词，仅取开头片段，可能遗漏后文。" : value.localTranslation ? "已在本机补查中英术语或单位。" : "已在本机筛选。"}
          已选 {value.selectedChunks}/{value.totalChunks} 段，将发送 {value.sentChars.toLocaleString()} 字符。
          {value.coveredChars === value.totalChars && value.totalChars > 0 && "清洗后全文入选。"}</p>
        <pre tabIndex={0} className="mt-2 max-h-44 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-paper p-3 font-sans leading-6">{value.selectedText}</pre>
      </>}
    </div>
  );
}

function SourceField({ side, value, change, claim, disabled, privacy }: {
  side: Side; value: ComparisonMaterial; change: (next: ComparisonMaterial) => void; claim: string; disabled: boolean; privacy: boolean;
}) {
  const label = "来源 " + letters[side];
  const [version, setVersion] = useState(0);
  return (
    <fieldset className="min-w-0 space-y-3 rounded-2xl border border-rule bg-paper/55 p-4 sm:p-5" disabled={disabled}>
      <legend className="sr-only">{label}</legend>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="flex items-center gap-2 font-serif"><span aria-hidden className="grid size-7 place-items-center rounded-lg bg-ink font-mono text-sm text-card">{letters[side]}</span>来源 {letters[side]}</strong>
        <div className="flex rounded-full border border-rule bg-card p-0.5">
          {(["doi", "text"] as const).map(id => (
            <button key={id} type="button" aria-pressed={id === value.mode} aria-label={label + (id === "doi" ? " DOI" : " 原文")}
              onClick={() => { if (id !== value.mode) change({ ...value, mode: id }); }}
              className={"min-h-8 rounded-full px-3 font-mono text-[13px] " + (id === value.mode ? "bg-paper-deep font-semibold text-ink" : "text-ink-faint")}>
              {id === "doi" ? "DOI" : "原文"}
            </button>
          ))}
        </div>
      </div>
      {value.mode === "doi" ? <>
        <input className={field} value={value.doi} aria-label={label + " 文献 DOI"} placeholder="输入 DOI 或 doi.org 链接" onChange={e => change({ ...value, doi: e.target.value })} />
        <p className="text-xs leading-5 text-ink-faint">优先获取开放全文。只能取得摘要时，会单独标注。</p>
      </> : <>
        <input className={field} value={value.label} maxLength={200} placeholder="来源说明（选填）" aria-label={label + " 说明"} onChange={e => change({ ...value, label: e.target.value })} />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={"pair-source-" + side} className="text-[13px] font-semibold">证据原文</label>
          {!disabled && <DocumentImport key={version} purpose="evidence" resetKey={version}
            onImport={(text, file) => change({ ...value, text, label: file || value.label })} />}
        </div>
        <textarea className={field + " block resize-y"} rows={4} id={"pair-source-" + side} aria-label={label + " 证据原文"} value={value.text}
          placeholder="粘贴摘要、论文方法或相关原文" onChange={e => { change({ ...value, text: e.target.value }); setVersion(v => v + 1); }} />
        <p className={"text-right font-mono text-xs " + (value.text.length > MAX_EVIDENCE_CHARS ? "text-seal" : "text-ink-faint")}>{value.text.length.toLocaleString()} / {MAX_EVIDENCE_CHARS.toLocaleString()}</p>
        {privacy && value.text && value.text.length <= MAX_EVIDENCE_CHARS && <Preview material={value} claim={claim} />}
      </>}
    </fieldset>
  );
}

function EvidenceColumn({ side, slot }: { side: Side; slot: Slot }) {
  const { source, detail, error } = slot;
  const label = "来源 " + letters[side];
  const r = source?.result;
  const ratio = r && ratioNote(r.claim, r.citations);
  const count = r && countNote(r);
  const gap = r && ratioGap(r);
  const id = "pair-" + side;
  const [open, setOpen] = useState(false);
  return <section className="min-w-0 rounded-2xl border border-rule bg-card p-4 sm:p-5" aria-label={label + " 核查结果"}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-[13px] font-semibold text-ink-faint">{label}</span>
      <strong className={"font-serif text-xl " + (r?.verdict ? accent[r.verdict] : "text-slate")}>
        {r?.verdict ? CLAIM_LABELS[r.verdict] : error ? "未形成判断" : "核查中"}
      </strong>
    </div>
    {r ? <>
      <p className="mt-2 break-words text-[15px] font-semibold">{r.source?.title || r.source?.label}</p>
      <p className="mt-1 text-xs leading-5 text-ink-faint">{claimScopeLabel(r)} · {r.citations.length} 处引句</p>
      {r.citations[0] && <blockquote className="mt-4 max-h-48 overflow-auto whitespace-pre-wrap break-words border-l-2 border-seal/50 bg-paper/70 px-3 py-2 font-serif text-[14px] leading-7" tabIndex={0}>{r.citations[0].quote}</blockquote>}
      {!open && ratio && ratio.claimExpression !== ratio.evidenceExpression && <p className="mt-3 text-[13px] leading-6 text-jade">
        <b>比例复算</b> · {ratio.claimExpression} ＝ {ratio.evidenceExpression} ＝ {ratio.reducedFraction}
      </p>}
      {!open && gap && <p className="mt-3 text-[13px] leading-6 text-seal">
        <b>比例复算</b> · {gap.evidenceExpression} ＝ {gap.evidencePercent}%，{gap.label}
      </p>}
      {!open && count && <p className="mt-3 text-[13px] leading-6 text-jade">
        <b>交集复算</b> · {count.min} – {count.max}，{count.conclusion}
      </p>}
      <button type="button" aria-expanded={open} aria-controls={id + "-detail"} className="mt-3 min-h-9 text-[13px] font-medium text-seal underline underline-offset-4" onClick={() => setOpen(!open)}>
        {open ? "收起" : "查看"}{label} 的判断依据与上下文
      </button>
      <div id={id + "-detail"} hidden={!open}>{open && <ClaimFinding result={r} title={label + " 详情"} idPrefix={id} />}</div>
    </> : <p role="status" className={"mt-3 break-words text-sm leading-6 " + (error ? "text-seal" : "text-ink-soft")}>{error || detail}</p>}
  </section>;
}


export interface ComparisonSeed { claim: string; first?: ComparedSource; privacy: boolean }

export function SourceComparison({ seed, onClose }: { seed: ComparisonSeed; onClose: () => void }) {
  const [claim, setClaim] = useState(seed.claim);
  const [materials, setMaterials] = useState<Pair<ComparisonMaterial>>([materialFrom(seed.first?.input), materialFrom()]);
  const [slots, setSlots] = useState<Pair<Slot>>([{ source: seed.first }, {}]);
  const [privacy, setPrivacy] = useState(seed.privacy);
  const [example, setExample] = useState(false);
  const [reset, setReset] = useState(0);
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState("");
  const job = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const report = useRef<HTMLDivElement>(null);
  const [first, second] = slots.map(slot => slot.source);
  const summary = first && second ? comparisonSummary(first, second) : null;
  const showing = running || slots.some(slot => slot.source || slot.error);
  const hasText = materials.some(m => m.mode === "text");
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
    return () => { job.current?.abort(); job.current = null; };
  }, []);

  function resetInputs(demo: boolean) {
    setClaim(demo ? sampleClaim : "");
    setMaterials(demo ? [materialFrom({ claim: sampleClaim, ...sample[0] }), materialFrom({ claim: sampleClaim, ...sample[1] })] : [materialFrom(), materialFrom()]);
    setExample(demo); setSlots([{}, {}]); setNote(""); setError(""); setReset(v => v + 1);
  }

  function change(side: Side, material: ComparisonMaterial) {
    if (job.current) return;
    setMaterials(m => pairWith(m, side, material));
    setSlots(previous => pairWith(previous, side, {}));
    setExample(false); setNote(""); setError("");
  }

  function download() {
    if (!first || !second || !summary) return;
    const title = "双来源对读核查单";
    saveFile(reportHtml(buildComparisonReport(first, second, note), title), "text/html;charset=utf-8", title + "-" + localDate() + ".html");
  }

  async function run() {
    if (job.current) return;
    let inputs: Pair<ClaimInput>;
    try {
      inputs = [comparisonInput(claim, materials[0], privacy, first), comparisonInput(claim, materials[1], privacy, second)];
      if (sameMaterial(inputs[0], inputs[1])) throw new Error("两份来源相同，请更换一份 DOI 或原文后再核查。");
    } catch (cause) { setError(formatClientError(cause)); return; }
    const controller = new AbortController();
    job.current = controller;
    const pending = sides.filter(i => summary || !canReuse(slots[i].source, inputs[i]));
    window.dispatchEvent(new Event(RUN_STARTED));
    setRunning(true); setError(""); setNote("");
    const write = (i: Side, value: Slot) => {
      if (job.current === controller) setSlots(prev => pairWith(prev, i, value));
    };
    for (const i of pending) write(i, { detail: "等待核查" });
    requestAnimationFrame(() => report.current?.scrollIntoView({ behavior: scrollBehavior(), block: "start" }));
    try {
      // Keep one request in flight. The second call never sees the other material, label, result or note.
      for (const i of pending) {
        if (controller.signal.aborted) break;
        const input = inputs[i];
        write(i, { detail: "正在提交来源 " + letters[i] });
        try {
          const result = await requestClaim(input, controller.signal, p => write(i, { detail: p.label }));
          controller.signal.throwIfAborted();
          if (result.status !== "complete") { write(i, { error: result.explanation }); continue; }
          write(i, { source: { result, input, prefiltered: privacy && !!input.evidenceText } });
        } catch (cause) {
          if (controller.signal.aborted) break;
          write(i, { error: formatClientError(cause) });
        }
      }
    } finally {
      if (job.current === controller) {
        if (controller.signal.aborted) {
          setSlots(prev => [prev[0].source ? prev[0] : { error: "已停止" }, prev[1].source ? prev[1] : { error: "已停止" }]);
          setError("已停止。已完成的结果仍保留，可以只重试未完成的来源。");
        }
        setRunning(false); job.current = null;
      }
    }
  }

  const ready = claim.trim() && claim.length <= MAX_CLAIM_CHARS &&
    materials.every(m => m.mode === "doi" ? m.doi.trim() : m.text.trim() && m.text.length <= MAX_EVIDENCE_CHARS);
  const action = summary ? "重新核查两份来源" : first ? "只核查来源 B" : second ? "只核查来源 A" : "核查两份来源";

  return (
    <section aria-label="双来源对读" className="min-w-0">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
        <button type="button" onClick={onClose} disabled={running} className={button}>← 返回单份核查</button>
        <div className="flex flex-wrap items-center gap-3">
          <button disabled={running} type="button" onClick={() => resetInputs(true)} className={button + " text-seal"}>载入对读示例</button>
          <button disabled={running} type="button" onClick={() => resetInputs(false)} className="min-h-10 text-sm text-ink-soft hover:text-seal">清空</button>
        </div>
      </div>
      <h2 ref={heading} tabIndex={-1} className="font-serif text-[28px] font-bold tracking-[0.02em] outline-none sm:text-[36px]">同一句话，两份证据</h2>
      <p className="mt-2 text-[15px] leading-7 text-ink-soft">分别核对两份材料，看看哪一份能支撑原句。对读内容仅保留在当前面板，返回前可下载核查单。</p>
      <div className="card mt-5 p-4 sm:p-6">
        <label htmlFor="pair-claim" className="text-sm font-semibold">共同核查的论断</label>
        <textarea id="pair-claim" className={field + " mt-2 block resize-y font-serif"} disabled={running} rows={2} value={claim}
          placeholder="输入一句话，或载入对读示例" onChange={e => { setClaim(e.target.value); setSlots([{}, {}]); setNote(""); setError(""); setExample(false); }} />
        {claim.length > MAX_CLAIM_CHARS && <p role="alert" className="text-sm text-seal">论断最多 2,000 个字符。</p>}
        {example && <p role="status" className="mt-3 text-sm text-ink-soft">这是两份虚构记录，初稿和更正稿采用相同的分母。点击核查后将实时运行两次模型判断。</p>}
        <div className="mt-5 grid items-start gap-4 md:grid-cols-2">
          {sides.map(i => <SourceField key={reset + "-" + i} side={i} value={materials[i]} change={m => change(i, m)} claim={claim} disabled={running} privacy={privacy} />)}
        </div>
        {hasText && <div className="mt-3 text-xs leading-6 text-ink-faint">
          <label className="flex items-center gap-2 font-semibold text-ink-soft">
            <input type="checkbox" checked={privacy} disabled={running} className="size-4 accent-seal" onChange={e => {
              setPrivacy(e.target.checked); setSlots(prev => [materials[0].mode === "doi" ? prev[0] : {}, materials[1].mode === "doi" ? prev[1] : {}]);
              setError(""); setNote("");
            }} />本地预筛原文（每份最多 6 段）
          </label>
          <p>{privacy ? "粘贴内容只发送预筛出的段落，短文可能全部入选。" : "粘贴内容会整份提交给服务器。"}文件导入需先上传以提取文字。</p>
        </div>}
        <div className={"mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-rule py-3 " +
          ((ready || running) && !summary ? "sticky bottom-0 z-10 bg-card max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]" : "")}>
          <p className="max-w-lg flex-1 basis-52 text-xs leading-5 text-ink-faint">每份新材料计一次核查。请确认有权提交论断和证据片段给模型。</p>
          {running ? <button type="button" className={button} onClick={() => job.current?.abort()}><IconStop />停止对读</button> :
            <button disabled={!ready} type="button" onClick={run} className={submit}>{action}<IconArrow /></button>}
        </div>
        {error && <p role="alert" className="mt-3 text-sm text-seal">{error}</p>}
      </div>
      <div className="mt-6 scroll-mt-24" ref={report} aria-live="polite">
        {summary && <div className={"mb-4 rounded-xl border px-5 py-4 " + (summary.conflict ? "border-seal/30 bg-seal/5" : "border-rule bg-card")}>
          <h3 className="font-serif text-xl font-bold">{summary.heading}</h3>
          <p className="my-2 max-h-32 overflow-auto break-words font-serif text-base font-semibold leading-7" tabIndex={0}>「{first?.result.claim}」</p>
          <p className="mt-1 text-[15px] leading-7">{summary.tip}</p>
          {summary.notes.map(line => <p key={line} className="mt-1 text-[13px] leading-6 text-ink-soft">{line}</p>)}
        </div>}
        {showing && <div className="grid items-start gap-4 md:grid-cols-2">
          {sides.map(i => slots[i].source || slots[i].detail || slots[i].error
            ? <EvidenceColumn key={i} side={i} slot={slots[i]} />
            : <p key={i} className="rounded-xl border border-dashed border-rule p-5 text-sm text-ink-faint">填好来源 {letters[i]} 即可继续，另一份结果会保留。</p>)}
        </div>}
      </div>
      {summary && <div className="card mt-4 p-5">
        <label htmlFor="pair-note" className="text-sm font-semibold">我的复核记录（选填）</label>
        <textarea id="pair-note" rows={2} maxLength={2000} value={note} onChange={e => setNote(e.target.value)} className={field + " my-2 block resize-y"}
          placeholder="我会引用哪一份？适用人群、时间或统计口径有什么不同？" />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-lg text-xs leading-6 text-ink-faint">备注只写入本机下载的核查单，改动材料、重查或退出将清空。报告包含两份来源的引句和召回段落。</p>
          <button type="button" onClick={download} className={submit}><IconDownload />下载双来源核查单</button>
        </div>
      </div>}
    </section>
  );
}
