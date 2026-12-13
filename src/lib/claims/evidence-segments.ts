type Span = { start: number; end: number };
type Hit = Span & { index: number };
type Segment = Span & { quoted: boolean; hit?: number };

export function evidenceSegments(
  text: string,
  quotes: readonly Span[],
  hits: readonly Hit[],
): Segment[] {
  const valid = ({ start, end }: Span) =>
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    start < end &&
    end <= text.length;

  const validQuotes = quotes.filter(valid);
  const validHits = hits.filter(valid);
  const boundaries = new Set<number>([0, text.length]);

  for (const { start, end } of [...validQuotes, ...validHits]) {
    boundaries.add(start);
    boundaries.add(end);
  }

  const result: Segment[] = [];
  let start = 0;

  for (const end of Array.from(boundaries).sort((a, b) => a - b)) {
    if (end === start) continue;

    // 所有有效端点都已切开，检查左端点即可确定整个区间的状态。
    const covers = (span: Span) => span.start <= start && start < span.end;
    const quoted = validQuotes.some(covers);
    // 保留传入顺序，重叠部分由先传入的命中占有。
    const hit = validHits.find(covers)?.index;
    const previous = result[result.length - 1];

    if (previous && previous.quoted === quoted && previous.hit === hit) {
      previous.end = end;
    } else {
      const segment: Segment = { start, end, quoted };
      if (hit !== undefined) segment.hit = hit;
      result.push(segment);
    }

    start = end;
  }

  return result;
}
