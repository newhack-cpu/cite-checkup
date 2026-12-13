import { useEffect, useMemo, useRef, useState } from "react";
import { requestClaim } from "@/lib/claim-client";
import { claimDiff } from "@/lib/claim-diff";
import { buildComparisonReport, CLAIM_LABELS, claimScopeLabel } from "@/lib/claim-report";
import type { ComparedSource } from "@/lib/claims/comparison";
import { ratioNote } from "@/lib/claims/ratio-note";
import { MAX_CLAIM_CHARS } from "@/lib/claims/request";
import { acceptRevision, beginRevision, type PairRevision } from "@/lib/comparison-revision";
import { scrollBehavior } from "@/lib/motion";
import { localDate, reportHtml, saveFile } from "@/lib/report-html";
import { ClaimFinding } from "./claim-finding";
import { IconArrow, IconDownload, IconStop } from "./icons";
import { formatClientError } from "./network-error";

const field = "mt-2 block w-full resize-y rounded-xl border border-rule bg-card px-3.5 py-2.5 text-[14.5px] leading-7 outline-none focus:border-seal/60 focus:ring-4 focus:ring-seal/10 disabled:opacity-70";
const button = "inline-flex min-h-10 items-center justify-center gap-1.5 rounded-full border border-rule bg-card px-4 py-2 text-sm font-medium hover:border-seal/60 focus-visible:outline-2 focus-visible:outline-seal disabled:opacity-50";
const primary = "inline-flex min-h-11 items-center justify-center gap-2 rounded-full bg-seal px-5 py-2 text-sm font-semibold text-card enabled:hover:bg-seal-deep disabled:bg-ink/10 disabled:text-ink-faint";

type Side = PairRevision["side"];
type Sources = { first: ComparedSource; second: ComparedSource };

function RatioCheck({ claim, source, preview = false }: { claim: string; source: ComparedSource; preview?: boolean }) {
  const ratio = useMemo(() => ratioNote(claim, source.result.citations), [claim, source]);
  if (!ratio || ratio.claimExpression === ratio.evidenceExpression) return null;
  return <p className="mt-3 break-words rounded-xl border border-rule bg-paper/60 px-3 py-2 text-[13px] leading-6 text-ink-soft">
    <b className="text-ink">{preview ? "本机试算 · 原引句 " : "比例复算 · 复核引句 "}{ratio.citationIndex + 1}</b>
    <span className="ml-2 font-semibold">{ratio.claimExpression} ＝ {ratio.evidenceExpression} ＝ {ratio.reducedFraction}</span>
    <span className="block">仅数值相等。请再核对人群、分母和统计时间。{preview && "尚未提交修订句。"}</span>
  </p>;
}

function ChangeSummary({ original, revision }: { original: ComparedSource; revision: PairRevision }) {
  const before = original.result;
  const after = revision.source.result;
  const diff = useMemo(() => claimDiff(before.claim, after.claim), [before.claim, after.claim]);
  return <>
    <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2">
      {([["原句", before, diff.before], ["修订句", after, diff.after]] as const).map(([label, result, spans], index) =>
        <div key={label} className="min-w-0 rounded-xl border border-rule bg-paper/55 p-4">
          <p className="text-sm font-semibold">{label} · {result.verdict && CLAIM_LABELS[result.verdict]}</p>
          <p className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-words font-serif text-base leading-8" tabIndex={0} data-claim-version={index ? "after" : "before"}>
            {spans.map((part, i) => part.changed ? <mark key={i} className={"rounded-sm text-ink underline decoration-2 underline-offset-4 " +
              (index ? "bg-jade/10 decoration-jade" : "bg-seal/10 decoration-seal decoration-dashed")}>{part.text}</mark> : part.text)}
          </p>
          <p className="mt-2 text-xs leading-5 text-ink-soft">{claimScopeLabel(result)}</p>
        </div>)}
    </div>
    <p className="mt-2 text-xs leading-5 text-ink-soft">下划线标出文字改动。修订句只按来源 {revision.side} 复核，另一份材料的判断仅适用于原句。
      {original.input.doi && "同一 DOI 的可用版本和召回片段可能变化。"}
      {original.prefiltered && "仅使用初检时已提交的预筛文本。"}
    </p>
    {after.citations[0] && <blockquote tabIndex={0} className="mt-4 max-h-36 overflow-auto whitespace-pre-wrap break-words border-l-2 border-seal/60 bg-paper/55 px-4 py-2 font-serif text-[15px] leading-7">
      <span className="mr-2 inline-block font-sans text-xs text-ink-soft">来源 {revision.side} · 复核引句 1</span>{after.citations[0].quote}
    </blockquote>}
    <RatioCheck claim={after.claim} source={revision.source} />
    {after.verdict !== "supported" && <p className="mt-3 max-h-44 overflow-auto break-words text-sm leading-7 text-ink-soft" tabIndex={0}>
      <b>复核说明　</b>{after.explanation}
    </p>}
    <details className="mt-3 min-w-0">
      <summary className="w-fit cursor-pointer py-1 text-sm text-seal underline underline-offset-4">查看修订句的判断依据与上下文</summary>
      <div className="mt-3"><ClaimFinding result={after} title={"修订句 · 来源 " + revision.side} idPrefix="pair-revision" /></div>
    </details>
  </>;
}

/** This panel exists only while both original columns are complete. A new
 * comparison unmounts the drafts and the local note, even for a repeated run. */
export function ComparisonReview({ first, second, onBusyChange }: Sources & { onBusyChange: (busy: boolean) => void }) {
  const [side, setSide] = useState<Side | null>(null);
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState("");
  const [revision, setRevision] = useState<PairRevision>();
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<string | null>(null);
  const job = useRef<ReturnType<typeof beginRevision> | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const chosen = side === "A" ? first : side === "B" ? second : null;
  const busy = progress !== null;
  const ready = draft.trim() && draft.trim() !== first.result.claim && draft.length <= MAX_CLAIM_CHARS;

  useEffect(() => () => {
    if (job.current) {
      job.current.controller.abort();
      job.current = null;
      onBusyChange(false);
    }
  }, [onBusyChange]);

  function focusSection(editing: boolean) {
    requestAnimationFrame(() => {
      heading.current?.scrollIntoView({ block: "start", behavior: scrollBehavior() });
      (editing ? editor : heading).current?.focus({ preventScroll: true });
    });
  }

  function edit(selection: Side | null) {
    if (job.current) return;
    setError("");
    setSide(selection);
    setDraft(selection ? revision?.source.result.claim ?? first.result.claim : "");
    focusSection(!!selection);
  }

  async function check() {
    if (!side || !chosen || !ready || job.current) return;
    let sent: ReturnType<typeof beginRevision>;
    try {
      sent = beginRevision(first, second, side, draft);
    } catch (cause) { setError(formatClientError(cause)); return; }
    job.current = sent;
    const { input, controller } = sent;
    try {
      setError(""); setProgress("正在提交修订句"); onBusyChange(true);
      const result = await requestClaim(input, controller.signal, event => {
        if (job.current === sent) setProgress(event.label);
      });
      controller.signal.throwIfAborted();
      if (job.current !== sent) return;
      if (result.status !== "complete") throw new Error(result.explanation || "本次未形成判断，请稍后重试。");
      const next = acceptRevision(job.current, sent, result);
      if (!next) throw new Error("修订结果与选定来源不一致，请重试。");
      setRevision(next); setSide(null); setDraft("");
      focusSection(false);
    } catch (cause) {
      if (job.current === sent) setError(controller.signal.aborted
        ? "已停止复核。草稿和原有结果均已保留。" : formatClientError(cause));
    } finally {
      if (job.current === sent) {
        job.current = null; setProgress(null); onBusyChange(false);
      }
    }
  }

  function download() {
    if (side || job.current) return;
    const title = "双来源对读核查单";
    try {
      saveFile(reportHtml(buildComparisonReport(first, second, note, revision), title),
        "text/html;charset=utf-8", title + "-" + localDate() + ".html");
    } catch (cause) { setError(formatClientError(cause)); }
  }

  return <section aria-label="修订与复核记录" className="card mt-4 min-w-0 p-4 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h3 ref={heading} tabIndex={-1} className="scroll-mt-24 font-serif text-xl font-bold outline-none">
        {side ? "按来源 " + side + " 复核修订句" : revision ? "修订前后对照 · 来源 " + revision.side : "选一份来源，试着修订这句话"}
      </h3>
      {!side && <div className="flex flex-wrap gap-2">
        {(["A", "B"] as const).map(value =>
          <button type="button" className={button} key={value} onClick={() => edit(value)}>依据来源 {value} 修改</button>)}
      </div>}
    </div>
    {side && chosen ? <div className="mt-3 space-y-3">
      <p className="break-words text-sm leading-6 text-ink-soft"><b>来源 {side} · </b>{chosen.result.source?.title || chosen.result.source?.label}</p>
      <p className="max-h-36 overflow-auto whitespace-pre-wrap break-words border-l-2 border-rule pl-3 text-sm leading-6" tabIndex={0}>原句　{first.result.claim}</p>
      <div><label htmlFor="pair-draft" className="text-sm font-semibold">修订后的论断</label>
        <textarea id="pair-draft" ref={editor} rows={2} value={draft} aria-describedby="pair-draft-hint" disabled={busy}
          onChange={e => { setDraft(e.target.value); setError(""); }} className={field + " font-serif"} />
      </div>
      {ready && <RatioCheck claim={draft} source={chosen} preview />}
      <div id="pair-draft-hint" className="break-words text-xs leading-6 text-ink-soft">
        <p>{chosen.input.doi ? "沿用 DOI " + chosen.input.doi + "，重新获取可用全文或摘要。" :
          chosen.prefiltered ? "只沿用初检时发出的预筛片段，不从完整原文重新选段，可能遗漏与新句相关的内容。" :
          "沿用初检时提交的这份原文和来源名称。"}复核只提交修订句与所选来源，计一次核查。原判断和备注保留。</p>
        {chosen.input.evidenceText && <details>
          <summary className="w-fit cursor-pointer py-1 text-seal underline underline-offset-4">查看将再次提交的文本（{chosen.input.evidenceText.length.toLocaleString()} 字符）</summary>
          <pre tabIndex={0} className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-paper p-3 font-sans">{chosen.input.evidenceText}</pre>
        </details>}
      </div>
      {draft.length > MAX_CLAIM_CHARS && <p role="alert" className="text-sm text-seal">论断最多 2,000 个字符。</p>}
      <div className="flex flex-wrap items-center gap-3">
        {busy ? <>
          <span role="status" className="text-sm text-ink-soft">{progress}</span>
          <button type="button" className={button} onClick={() => job.current?.controller.abort()}><IconStop />停止复核</button>
        </> : <>
          <button type="button" className={primary} disabled={!ready} onClick={check}>只用来源 {side} 复核<IconArrow /></button>
          <button type="button" className={button} onClick={() => edit(null)}>取消修改</button>
          {draft.trim() === first.result.claim && <span className="text-xs text-ink-soft">修改原句后可复核</span>}
        </>}
      </div>
    </div> : revision ? <ChangeSummary original={revision.side === "A" ? first : second} revision={revision} /> :
      <p className="mt-1 text-[13px] leading-6 text-ink-soft">自行修改原句，再用所选材料复核。原有两份判断都会保留。</p>}
    {error && <p role="alert" className="mt-3 break-words text-sm text-seal">{error}</p>}
    <div className="mt-4 border-t border-rule pt-4">
      <label htmlFor="pair-note" className="text-sm font-semibold">我的复核记录（选填）</label>
      <textarea id="pair-note" rows={2} maxLength={2000} value={note} onChange={e => setNote(e.target.value)} className={field + " mb-2"}
        placeholder="我会引用哪一份？适用人群、时间或统计口径有什么不同？" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-lg text-xs leading-6 text-ink-faint">{side ? "请完成复核或取消修改后下载。草稿不会写入核查单。" :
          "核查单含引句和召回段落" + (revision ? "，仅保留最新一次修订结果" : "") + "。备注只写入本机下载。更换原句、材料、重新对读或退出前请先保存。"}</p>
        <button type="button" onClick={download} disabled={!!side} className={primary}><IconDownload />{revision ? "下载含修订的核查单" : "下载双来源核查单"}</button>
      </div>
    </div>
  </section>;
}
