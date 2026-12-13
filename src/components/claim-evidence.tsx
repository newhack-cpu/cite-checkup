import type { ReactNode } from "react";
import type { ClaimCitation, EvidenceChunk } from "@/lib/claims/types";

export function ClaimEvidence({ chunk, citations, idPrefix = "evidence" }: {
  chunk: EvidenceChunk;
  citations: ClaimCitation[];
  idPrefix?: string;
}) {
  const spans: { start: number; end: number }[] = [];
  for (const citation of citations) {
    if (citation.sourceId !== chunk.sourceId || citation.chunkId !== chunk.id) continue;
    const start = citation.start - chunk.start;
    const end = citation.end - chunk.start;
    if (start >= 0 && end <= chunk.text.length && start < end && chunk.text.slice(start, end) === citation.quote) spans.push({ start, end });
  }
  spans.sort((a, b) => a.start - b.start);
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const span of spans) {
    // Two quoted passages can overlap. Every character of the source appears exactly once.
    const start = Math.max(cursor, span.start);
    if (span.end <= start) continue;
    parts.push(chunk.text.slice(cursor, start));
    parts.push(<mark key={start} className="rounded-sm bg-amber/20 text-ink underline decoration-amber/70 underline-offset-4">{chunk.text.slice(start, span.end)}</mark>);
    cursor = span.end;
  }
  parts.push(chunk.text.slice(cursor));
  return <article id={`${idPrefix}-${chunk.id}`} className="scroll-mt-24 border-t border-hair pt-4 first:border-0 first:pt-0">
    <p className="mb-2 font-mono text-[12px] text-ink-faint">{chunk.id} · 文本位置 {chunk.start + 1}–{chunk.end}</p>
    <p className="whitespace-pre-wrap break-words text-[14px] leading-7 text-ink-soft">{parts}</p>
  </article>;
}
