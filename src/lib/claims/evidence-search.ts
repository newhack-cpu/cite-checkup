type EvidenceChunk = {
  id: string;
  sourceId: string;
  text: string;
  start: number;
};

type EvidenceMatch = {
  chunkId: string;
  sourceId: string;
  start: number;
  end: number;
};

function escapePart(part: string): string {
  return part
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/[%％]/g, "[%％]");
}

// 按来源建立区间索引。只保留右端严格递增的区间，
// 使起点不超过目标位置的最后一个区间足以判断覆盖情况。
function indexContext(chunks: readonly EvidenceChunk[]) {
  const groups = new Map<string, EvidenceChunk[]>();
  const ordered = chunks.slice().sort((a, b) => a.start - b.start);
  for (const chunk of ordered) {
    const spans = groups.get(chunk.sourceId);
    if (!spans) {
      groups.set(chunk.sourceId, [chunk]);
      continue;
    }
    const prev = spans[spans.length - 1]!;
    if (chunk.start + chunk.text.length > prev.start + prev.text.length) {
      spans.push(chunk);
    }
  }

  return (sourceId: string, pos: number): string => {
    const spans = groups.get(sourceId);
    if (!spans) return "";
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (spans[mid]!.start <= pos) lo = mid + 1;
      else hi = mid;
    }
    const span = spans[lo - 1];
    return span ? span.text.charAt(pos - span.start) : "";
  };
}

export function findEvidence(
  chunks: readonly EvidenceChunk[],
  query: string,
): EvidenceMatch[] {
  const q = query.trim();
  if (!q || q.length > 80) return [];

  const numeric = /^(?:\d+(?:\.\d+)?|\.\d+)(?:\s*[%％])?$/.test(q);
  const percent = /[%％]$/.test(q);
  const fraction = numeric && /^0?\./.test(q);
  const needle = fraction && q.startsWith("0") ? q.slice(1) : q;
  const parts = needle.split(/\s+/).map(escapePart);
  const first = new RegExp(parts[0]!, "giu");
  const rest: RegExp[] = [];
  for (const part of parts.slice(1)) {
    // 空白独立消费，后续字面匹配失败时无需回溯空白长度。
    rest.push(/\s+/y, new RegExp(part, "iuy"));
  }

  // 在扫描前建立全部可用上下文，保证后出现的片段也能核验边界。
  const context = numeric ? indexContext(chunks) : undefined;
  const hits: EvidenceMatch[] = [];
  const seen = new Set<string>();

  for (const chunk of chunks) {
    const { text, sourceId } = chunk;
    const at = (offset: number): string =>
      text.charAt(offset) || (context ? context(sourceId, chunk.start + offset) : "");

    first.lastIndex = 0;
    let match: RegExpExecArray | null;
    scan: while ((match = first.exec(text)) !== null) {
      let from = match.index;
      let to = first.lastIndex;
      // 支持自重叠命中，并避免从代理对中间重新搜索。
      first.lastIndex = from + (text.codePointAt(from)! > 0xffff ? 2 : 1);

      if (fraction && at(from - 1) === "0") {
        // 已知前导零在当前片段之外，交给完整覆盖该数字的片段。
        if (from === 0) continue;
        from--;
      }
      if (numeric && /[\d.]/.test(at(from - 1))) continue;

      for (const token of rest) {
        token.lastIndex = to;
        if (!token.test(text)) continue scan;
        to = token.lastIndex;
      }

      if (numeric && !percent) {
        const next = at(to);
        if (/\d/.test(next)) continue;
        if (next === "." && /\d/.test(at(to + 1))) continue;
      }

      // 完成边界及覆盖核验后再去重、计数。
      const start = chunk.start + from;
      const end = chunk.start + to;
      const key = JSON.stringify([sourceId, start, end]);
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ chunkId: chunk.id, sourceId, start, end });
      if (hits.length === 100) return hits;
    }
  }
  return hits;
}
