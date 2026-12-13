import { isReferenceEndHeading, isReferenceHeading } from "./references";

interface Fragment {
  x: number;
  y: number;
  w: number;
  h: number;
  from: number;
  to: number;
}

export interface PdfTextPage {
  number: number;
  text: string;
  layout?: {
    raw: string;
    view: number[];
    fragments: Fragment[];
  };
}

interface Line {
  x: number;
  y: number;
  h: number;
  text: string;
  column: number;
  fragments: Fragment[];
}

function baselineRows(fragments: Fragment[]): Fragment[][] {
  const rows: Fragment[][] = [];
  for (const fragment of [...fragments].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const row = rows.at(-1);
    if (row && row[0].y - fragment.y <= Math.min(2.3, fragment.h * 0.29)) row.push(fragment);
    else rows.push([fragment]);
  }
  for (const row of rows) row.sort((a, b) => a.x - b.x || a.from - b.from);
  return rows;
}

// Locate the gutter using repeated long lines on both sides and an almost clear vertical strip.
// The heading can sit at the bottom of column one while column two continues from the top.
function columnBreak(fragments: Fragment[], view: number[]): number {
  const width = view[2] - view[0];
  const spans: { x: number; end: number }[] = [];
  for (const row of baselineRows(fragments)) {
    let span: { x: number; end: number } | undefined;
    for (const part of row) {
      if (!span || part.x - span.end > Math.max(8, Math.min(14, part.h * 1.5))) {
        span = { x: part.x, end: part.x + part.w };
        spans.push(span);
      } else span.end = Math.max(span.end, part.x + part.w);
    }
  }
  const substantial = spans.filter(span => span.end - span.x > width * 0.14);
  let best = Infinity;
  let cost = Infinity;
  for (let percent = 36; percent <= 64; percent++) {
    const cut = view[0] + width * percent / 100;
    let left = 0, right = 0, across = 0;
    for (const span of substantial) {
      if (span.end <= cut) left++;
      else if (span.x >= cut) right++;
      else across++;
    }
    if (Math.min(left, right) < 3 || across * 3 > Math.min(left, right)) continue;
    const score = across + Math.abs(percent - 50) / 100;
    if (score < cost) { cost = score; best = cut; }
  }
  return best;
}

function rowText(row: Fragment[], raw: string): string {
  let result = "";
  let end = -Infinity;
  for (const part of row) {
    const str = raw.slice(part.from, part.to);
    const gap = part.x - end;
    if (result && gap > Math.max(0.7, part.h * 0.13) && !/^\s/.test(str) && !/\s$/.test(result)) result += " ";
    result += str;
    end = Math.max(end, part.x + part.w);
  }
  return result.replace(/\s+/g, " ").replace(/(\p{Script=Han}) (?=\p{Script=Han})/gu, "$1").trim();
}

function pageLines(layout: NonNullable<PdfTextPage["layout"]>): Line[] {
  const { fragments, raw, view } = layout;
  const gutter = columnBreak(fragments, view);
  const columns = Number.isFinite(gutter)
    ? [fragments.filter(part => part.x < gutter), fragments.filter(part => part.x >= gutter)]
    : [fragments];
  return columns.flatMap((parts, column) => baselineRows(parts).map(row => ({
    x: row[0].x, y: row[0].y, h: row[0].h, text: rowText(row, raw), fragments: row, column,
  })));
}

function marginKey(line: Line, view: number[]): string | undefined {
  const relativeY = (line.y - view[1]) / (view[3] - view[1]);
  if (relativeY > 0.09 && relativeY < 0.91) return;
  const text = line.text.replace(/\b\d+\s*\/\s*\d+\s*$/, "#/#");
  return Math.round(relativeY * 150) + "/" + text.replace(/\s+/g, "");
}

function isFolio(line: Line, view: number[], previous?: Line, next?: Line): boolean {
  const y = (line.y - view[1]) / (view[3] - view[1]);
  return (y < 0.10 || y > 0.92) && /^(?:[-–—]\s*)?\d{1,4}(?:\s*[-–—])?$/.test(line.text)
    && [previous, next].every(other => !other || other.column !== line.column || Math.abs(other.y - line.y) > line.h * 1.9);
}

const label = /^(?:[[［]\s*\d{1,4}\s*[\]］]|[(（]\s*\d{1,4}\s*[)）]|\d{1,3}[.)、）](?![\d[［]))/;

// A printed folio can share a baseline with a masthead, date or DOI. Find the isolated
// footer band before splitting it by column, including on a one-page bibliography.
function footerBaselines(lines: Line[], page: PdfTextPage): number[] {
  const { raw, view } = page.layout!;
  return lines.filter((line, i) => {
    if ((line.y - view[1]) / (view[3] - view[1]) >= 0.075) return false;
    const prev = lines[i - 1];
    if (prev?.column === line.column && prev.y - line.y < line.h * 2) return false;
    return line.fragments.some(part => {
      const value = raw.slice(part.from, part.to).trim();
      return value === String(page.number) || /^\d{1,4}\s*\/\s*\d{1,4}$/.test(value);
    });
  }).map(line => line.y);
}

/** Effective visual width of a line in Latin character columns (CJK full-width chars count as 2). */
function effectiveLineWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 2 : 1;
  }
  return width;
}

// Some layouts end *both* body columns above a new bibliography band. The first entries
// in each column share a baseline; prose in the upper right must remain before References.
function parallelColumnStart(lines: Line[], headingIndex: number): number | undefined {
  const heading = lines[headingIndex];
  if (heading.column !== 0) return;
  const first = lines.slice(headingIndex + 1).find(line => line.column === 0 && label.test(line.text));
  const rightIndex = lines.findIndex(line => line.column === 1 && label.test(line.text));
  if (!first || rightIndex < 0) return;
  const right = lines[rightIndex];
  if (Math.abs(first.y - right.y) > Math.max(first.h, right.h) * 1.4) return;
  const upperRight = lines.slice(0, rightIndex).filter(line => line.column === 1 && line.y > heading.y);
  if (upperRight.some(line => isReferenceEndHeading(line.text))
    || upperRight.filter(line => line.h > right.h * 1.12 && effectiveLineWidth(line.text) > 30).length >= 3) return rightIndex;
}

function continueLine(previous: string, current: string): string {
  if (previous.endsWith("\u00ad")) return previous.slice(0, -1) + current;
  // A DOI may wrap in its registration prefix or suffix. Only join an identifier-like
  // continuation; ordinary following words and field labels retain their word boundary.
  if ((/https?:\/\/(?:[\w-]+\.)+$/i.test(previous) && /^[\w-]+[./]/.test(current))
    || (/\b10\.$/.test(previous) && /^\d{4,9}\//.test(current))
    || (/\b10\.\d{4,9}\/\S+\.$/i.test(previous) && /^[\w-]+[./_-][\w-]/.test(current))
    || (/\b10\.\d{4,9}\/\S*\d$/.test(previous) && /^\d+(?:$|\s+(?:PMID|PMCID)\b)/i.test(current)))
    return previous + current;
  // Retain printed hyphens (including compound names and identifiers) and join URL/date wraps.
  if (/(?:https?:|[-/])$/i.test(previous)) return previous + current;
  if (/\p{Script=Han}$/u.test(previous) && /^\p{Script=Han}/u.test(current)) return previous + current;
  return previous + " " + current;
}

interface HangingIndent { x: number; height: number }

function startsOfColumn(lines: Line[], numbered: boolean, indents: Map<number, HangingIndent>): Set<Line> {
  const starts = new Set<Line>();
  if (!lines.length) return starts;
  // A small negative overhang is normal for punctuation. The tolerance is below a hanging indent.
  const left = Math.min(...lines.map(line => line.x));
  const tolerance = Math.max(2, Math.min(7, lines[0].h * (numbered ? 0.75 : 0.45)));
  if (numbered) {
    for (const line of lines) if (label.test(line.text) && line.x <= left + tolerance) starts.add(line);
    return starts;
  }
  // Author-year lists often have no printed delimiter. Repeated flush-left lines and indented
  // continuation lines segment these lists even when a new entry starts with a full given name.
  const oldIndent = indents.get(lines[0].column);
  if (oldIndent && Math.abs(oldIndent.height - lines[0].h) <= 1
    && lines.every(line => Math.abs(line.x - oldIndent.x) <= tolerance)) return starts;
  const flush = lines.filter(line => line.x <= left + tolerance);
  if (flush.length < lines.length) {
    for (const line of flush) starts.add(line);
    const inset = lines.find(line => line.x > left + tolerance)!;
    if (inset.x - left < inset.h * 4) indents.set(inset.column, { x: inset.x, height: inset.h });
  } else {
    const gaps = lines.slice(1).map((line, i) => lines[i].y - line.y).sort((a, b) => a - b);
    const normal = gaps[Math.floor((gaps.length - 1) / 2)] ?? 0;
    const spaced = lines.filter((line, i) => i > 0 && lines[i - 1].y - line.y > normal * 1.28);
    // With uniform spacing and no indentation, keep the physical lines editable individually.
    for (const line of spaced.length ? [lines[0], ...spaced] : lines) starts.add(line);
  }
  return starts;
}

function sourceText(fragments: Fragment[], selected: Set<Fragment>, raw: string): string {
  const chunks: string[] = [];
  let from = -1, to = 0;
  for (const part of fragments) {
    if (selected.has(part)) {
      if (from < 0) from = part.from;
      to = part.to;
    } else if (from >= 0) {
      chunks.push(raw.slice(from, to));
      from = -1;
    }
  }
  if (from >= 0) chunks.push(raw.slice(from, to));
  return chunks.join("\n").trim();
}

function markedPage(page: PdfTextPage, text = page.text): string {
  return "[第 " + page.number + " 页]\n" + text;
}

/** Keep the original page layout outside the bibliography. Only use geometry from pages which
 * passed the worker's hidden-text inspection; the original marked stream is authoritative. */
export interface ReflowedPdfText {
  text: string;
  referenceText?: string;
  referenceEnd?: { page: number; firstFollowingLine: string };
}

export function reflowPdfReferences(pages: PdfTextPage[]): ReflowedPdfText {
  const defaultText = () => ({ text: pages.map(page => markedPage(page)).join("\n\n") });
  const lines = pages.map(page => page.layout ? pageLines(page.layout) : []);
  let startPage = -1, startLine = -1;
  const repeats = new Map<string, number>();
  for (let p = 0; p < pages.length; p++) {
    const margins = new Set<string>();
    for (let i = 0; i < lines[p].length; i++) {
      const line = lines[p][i];
      if (isReferenceHeading(line.text)) { startPage = p; startLine = i; }
      const key = marginKey(line, pages[p].layout!.view);
      if (key) margins.add(key);
    }
    for (const key of margins) repeats.set(key, (repeats.get(key) ?? 0) + 1);
  }
  if (startPage < 0) return defaultText();

  const parts = pages.map(() => ({ before: new Set<Fragment>(), notes: new Set<Fragment>(), after: new Set<Fragment>(), refs: [] as Line[] }));
  const rightStart = parallelColumnStart(lines[startPage], startLine);
  let done = false, endPage = pages.length - 1;
  let lastReferenceLine: Line | undefined;
  let numberedLines = 0;
  for (let p = startPage; p < pages.length && !done; p++) {
    const layout = pages[p].layout;
    if (!layout) return defaultText();
    const part = parts[p];
    const footers = footerBaselines(lines[p], pages[p]);
    // Charts can paint text above the section title in PDF coordinates. On a new page with
    // captions but no numbered references, that text must not become part of the last entry.
    const illustrationPage = p > startPage && !lines[p].some(line => label.test(line.text))
      && lines[p].some(line => /^(?:(?:fig(?:ure)?\.?|table)\s+[A-Z]?\d+|[图表]\s*\d+)\s*[.:：]/i.test(line.text));
    let previous: Line | undefined;
    let footnoteColumn = -1;
    for (let i = 0; i < lines[p].length; i++) {
      const line = lines[p][i];
      const key = marginKey(line, layout.view);
      if (p === startPage && i === startLine) continue;
      let target: Set<Fragment> | undefined;
      const next = lines[p][i + 1];
      if ((p === startPage && (i < startLine || (rightStart !== undefined && line.column === 1 && i < rightStart)))
        || footers.some(y => Math.abs(y - line.y) <= 2) || isFolio(line, layout.view, lines[p][i - 1], next) || (key && (repeats.get(key) ?? 0) > 1))
        target = part.before;
      else {
        // A footnote can interrupt a bibliography that continues in the next column or page.
        // Its raised marker may be a separate PDF line a few points above its smaller text.
        const raisedMarker = /^(?:\d{1,2}|[*†‡])$/.test(line.text) && next?.column === line.column
          && next.h > line.h * 1.15 && line.y - next.y < next.h * 0.7 && Math.abs(next.x - line.x) < next.h * 2;
        const inlineMarker = /^(?:[*†‡]|\d{1,2}\s+\p{L})/u.test(line.text);
        if (!done && previous?.column === line.column && previous.y - line.y > previous.h * 1.4
          && line.h < previous.h * 0.93 && (line.y - layout.view[1]) / (layout.view[3] - layout.view[1]) < 0.18
          && (inlineMarker || raisedMarker)) footnoteColumn = line.column;
        // A supplement may open under its own title. Require a completed numbered reference,
        // a separately spaced heading in a larger face, and no label on this heading.
        const sectionTitle = numberedLines >= 2 && lastReferenceLine && /[.!?。)]$/.test(lastReferenceLine.text)
          && line.h >= lastReferenceLine.h * 1.13 && line.h >= lines[startPage][startLine].h * 0.93
          && line.text.length <= 100 && /^[\p{Lu}\p{Script=Han}]/u.test(line.text) && !/[.,;!?。]$/.test(line.text)
          && (!previous || previous.column !== line.column || previous.y - line.y > previous.h * 1.8)
          && (!next || next.column !== line.column || line.y - next.y > line.h * 1.4 || (!previous && illustrationPage));
        if (isReferenceEndHeading(line.text) || (footnoteColumn !== line.column && sectionTitle)) { done = true; endPage = p; }
        if (done) target = part.after;
        else if (footnoteColumn === line.column) target = part.notes;
      }
      if (target) for (const fragment of line.fragments) target.add(fragment);
      else {
        part.refs.push(line);
        previous = line;
        lastReferenceLine = line;
        if (label.test(line.text)) numberedLines++;
      }
    }
  }
  const allRefs = parts.flatMap(part => part.refs);
  if (!allRefs.length) return defaultText();
  const numbered = allRefs.filter(line => label.test(line.text)).length >= 2 || label.test(allRefs[0].text);
  const entries: string[] = [];
  const full: string[] = [];
  const indents = new Map<number, HangingIndent>();
  let referenceEnd: ReflowedPdfText["referenceEnd"];
  for (let p = 0; p < pages.length; p++) {
    const page = pages[p];
    if (p < startPage || p > endPage) { full.push(markedPage(page)); continue; }
    const { before, refs, notes, after } = parts[p];
    const { fragments, raw } = page.layout!;
    const starts = new Set([0, 1].flatMap(column => [...startsOfColumn(refs.filter(line => line.column === column), numbered, indents)]));
    const paragraphs: string[] = [];
    for (const line of refs) {
      if (!entries.length || starts.has(line)) entries.push(line.text);
      else entries[entries.length - 1] = continueLine(entries[entries.length - 1], line.text);
      if (!paragraphs.length || starts.has(line)) paragraphs.push(line.text);
      else paragraphs[paragraphs.length - 1] = continueLine(paragraphs[paragraphs.length - 1], line.text);
    }
    const following = sourceText(fragments, after, raw);
    const footnotes = sourceText(fragments, notes, raw);
    if (p === endPage && (footnotes || following)) {
      referenceEnd = { page: page.number, firstFollowingLine: (footnotes || following).split("\n", 1)[0].trimEnd() };
    }
    const blocks = [
      sourceText(fragments, before, raw), p === startPage ? lines[p][startLine].text : "",
      ...paragraphs, footnotes, following,
    ];
    full.push(markedPage(page, blocks.filter(Boolean).join("\n")));
  }
  return { text: full.join("\n\n"), referenceText: entries.join("\n"), referenceEnd };
}
