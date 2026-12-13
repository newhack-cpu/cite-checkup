import { useMemo, useRef, useState } from "react";
import type { ClaimCitation, ClaimResult, EvidenceChunk } from "@/lib/claims/types";
import { evidenceSegments } from "@/lib/claims/evidence-segments";
import { findEvidence } from "@/lib/claims/evidence-search";
import { scrollBehavior } from "@/lib/motion";

type Hit = { start: number; end: number; index: number };

export function EvidenceReader({ result, idPrefix }: { result: ClaimResult; idPrefix: string }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const field = useRef<HTMLInputElement>(null);
  const matches = useMemo(() => findEvidence(result.chunks, query), [result.chunks, query]);
  const numbers = useMemo(() => Array.from(new Set(
    result.claim.match(/(?:\d+(?:\.\d+)?|\.\d+)[%％]?/gu)?.filter(s => s.length <= 18),
  )).slice(0, 5), [result.claim]);
  const searching = !!query.trim();
  const label = String(matches.length);
  const current = matches[active];
  const update = (value: string) => {
    setActive(-1);
    setQuery(value);
  };
  const jump = (direction: 1 | -1) => {
    if (!matches.length) return;
    const to = ((active === -1 && direction < 0 ? 0 : active) + direction + matches.length) % matches.length;
    setActive(to);
    requestAnimationFrame(() => {
      document.querySelector('[data-evidence-hit="' + CSS.escape(idPrefix + "-" + to) + '"]')
        ?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
    });
  };
  const buttonClass = "min-h-9 rounded-lg border border-rule bg-card px-2.5 text-[13px] font-medium hover:border-jade hover:text-jade focus-visible:outline-jade disabled:cursor-default disabled:opacity-45";
  return <div className="mt-2 space-y-4">
    <div role="search" aria-label="查找已召回的片段" className="sticky top-[var(--header-h)] z-10 space-y-2 border-b border-rule bg-card py-3 print:hidden">
      <div className="flex flex-wrap items-center gap-2">
        <label className="relative flex min-w-0 flex-1 basis-52 items-center">
          <span className="sr-only">查找片段中的关键词或数字</span>
          <input type="search" id={idPrefix + "-find"} ref={field} autoComplete="off" maxLength={80} value={query}
            onChange={e => update(e.currentTarget.value)} aria-describedby={idPrefix + "-find-status"}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") {
                e.preventDefault();
                jump(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape" && searching) {
                e.preventDefault();
                e.stopPropagation();
                update("");
              }
            }}
            className="min-w-0 flex-1 rounded-lg border border-rule bg-paper/50 px-3 py-2 text-base text-ink outline-none focus:border-jade focus:ring-2 focus:ring-jade/20 sm:text-sm"
            placeholder="在片段中查找关键词或数字" />
        </label>
        {searching && <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" className={buttonClass} disabled={!matches.length} onClick={() => jump(-1)}>上一处</button>
          <button type="button" className={buttonClass} disabled={!matches.length} onClick={() => jump(1)}>下一处</button>
          <button type="button" className={buttonClass} onClick={() => { update(""); field.current?.focus(); }}>清除</button>
        </div>}
        {!searching && !!numbers.length && <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-ink-soft">论断中的数字</span>
          {numbers.map(n => <button type="button" className={buttonClass + " font-mono"} key={n} onClick={() => {
            update(n);
            field.current?.focus({ preventScroll: true });
          }}>{n}</button>)}
        </div>}
      </div>
      <div id={idPrefix + "-find-status"} role="status" className="text-[12.5px] leading-5 text-ink-soft">
        {searching ? !matches.length ? "这些片段里没找到，其他段落可能有。"
          : <><strong className="text-jade">{active === -1 ? "找到 " + label + " 处" : "第 " + (active + 1) + " / " + label + " 处"}</strong>
            {current && <span className="font-mono"> · 位置 {current.start + 1}–{current.end}</span>}
            {" · "}{matches.length === 100 && "最多列 100 处 · "}绿色为查找，下划线为引句</>
          : "仅在本机查找本次召回的片段，查找词不写入报告。"}
      </div>
    </div>
    {result.chunks.map(chunk => {
      const hits: Hit[] = [];
      matches.forEach((m, index) => {
        if (m.sourceId === chunk.sourceId && m.chunkId === chunk.id) hits.push({ start: m.start - chunk.start, end: m.end - chunk.start, index });
      });
      // A self-overlapping match may otherwise be partly hidden by its neighbour.
      const selected = hits.findIndex(h => h.index === active);
      if (selected > 0) hits.unshift(...hits.splice(selected, 1));
      return <ClaimEvidence key={chunk.id} chunk={chunk} citations={result.citations} idPrefix={idPrefix} hits={hits} active={active} />;
    })}
  </div>;
}

export function ClaimEvidence({ chunk, citations, idPrefix = "evidence", hits = [], active = -1 }: {
  chunk: EvidenceChunk;
  citations: ClaimCitation[];
  idPrefix?: string;
  hits?: Hit[];
  active?: number;
}) {
  const spans: { start: number; end: number }[] = [];
  for (const citation of citations) {
    if (citation.sourceId !== chunk.sourceId || citation.chunkId !== chunk.id) continue;
    const start = citation.start - chunk.start;
    const end = citation.end - chunk.start;
    if (start >= 0 && end <= chunk.text.length && start < end && chunk.text.slice(start, end) === citation.quote) spans.push({ start, end });
  }
  const parts = evidenceSegments(chunk.text, spans, hits).map(({ start, end, quoted, hit }) => {
    const literal = chunk.text.slice(start, end);
    if (!quoted && hit === undefined) return literal;
    const highlight = hit === undefined ? "bg-amber/20 text-ink" : hit === active
      ? "bg-jade text-white outline-2 outline-jade print:bg-transparent print:text-ink print:outline-0" : "bg-jade/15 text-ink print:bg-transparent";
    const underline = quoted ? " underline decoration-amber/80 underline-offset-4" : "";
    return <mark key={start} data-evidence-hit={hit === undefined ? undefined : idPrefix + "-" + hit}
      className={"rounded-sm " + highlight + underline}>{literal}</mark>;
  });
  return <article id={`${idPrefix}-${chunk.id}`} className="scroll-mt-24 border-t border-hair pt-4 first:border-0 first:pt-0">
    <p className="mb-2 font-mono text-[12px] text-ink-faint">{chunk.id} · 文本位置 {chunk.start + 1}–{chunk.end}</p>
    <p className="whitespace-pre-wrap break-words text-[14px] leading-7 text-ink-soft">{parts}</p>
  </article>;
}
