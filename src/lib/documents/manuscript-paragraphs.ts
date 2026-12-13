const PAGE_MARKER = /^\[第 \d+ 页\][ \t]*$/m;
const END_PUNCTUATION = /[.!?:;。！？：；](?:[\s"'”’）)\]]|\[[^\]]{1,24}\]|［[^］]{1,24}］)*$/u;
const STRUCTURAL_LINE = /^(?:第[ \t]*[一二三四五六七八九十\d]+[ \t]*[章节]|[•●▪]|(?:fig(?:ure)?|table)\.?\s+\d+\b)/iu;
const SECTION_NAME = /^(?:abstract|introduction|background|(?:materials and )?methods|results(?: and discussion)?|discussion|conclusions?|acknowledg(?:e)?ments?|references|摘要|引言|绪论|前言|方法|研究方法|实验|结果|讨论|结论|结语|致谢|参考文献|附录)[:：]?$/iu;

function isHeading(line: string): boolean {
  const compactZh = line.replace(/(?<=\p{Script=Han})[ \t\u00a0\u3000]+(?=\p{Script=Han})/gu, "");
  if (SECTION_NAME.test(compactZh) || /^第[ \t]*[一二三四五六七八九十\d]+[ \t]*[章节]/u.test(compactZh)) return true;
  if (line.length > 80 || END_PUNCTUATION.test(line) || /[.!?。！？]\s|[\[［]\d/.test(line)) return false;
  return /^\d{1,2}(?:\.\d{1,2})*[.)、．]?\s+(?:\p{Lu}\p{Ll}|\p{Lu}{2,5}(?:\s|$)|\p{Script=Han})/u.test(line)
    || /^(?:[一二三四五六七八九十]+[、.．]|[（(][一二三四五六七八九十\d]+[）)])\s*[\p{Script=Han}\p{Lu}]/u.test(line);
}

function physicalLineJoin(previous: string, next: string, vocabulary: Set<string>): string {
  const latin = /([\p{Script=Latin}]+)([-\u00ad\u2010\u2011])$/u.exec(previous);
  const end = /^(\p{Ll}[\p{Script=Latin}]*)/u.exec(next)?.[1];
  if (latin && end && !/^(?:and|or|to|versus)$/i.test(end)) {
    const first = latin[1].toLowerCase(), last = end.toLowerCase();
    // An ASCII dash can be discretionary or lexical. Prefer evidence elsewhere in this
    // manuscript. Keep the printed dash when both spellings occur or neither does.
    if (latin[2] === "\u00ad" || (latin[2] === "-" && vocabulary.has(first + last) && !vocabulary.has(first+"-"+last)))
      return previous.slice(0, -1) + next;
    return previous + next;
  }
  return previous + " " + next;
}

/** Shared paragraph order and offsets for citation extraction and the annotated manuscript. */
export function splitManuscriptParagraphs(body: string): string[] {
  const normalized = body.replace(/\r\n?/g, "\n");
  const vocabulary = new Set(normalized.toLowerCase().match(/[\p{Script=Latin}]+(?:[-\u2010\u2011][\p{Script=Latin}]+)*/gu) ?? []);
  if (!PAGE_MARKER.test(normalized)) {
    // Non-PDF sources (Word DOCX joins each <w:p> with "\n", and plain-text / sample manuscripts)
    // treat each line as its own paragraph/heading unless it is clearly a hard-wrapped Latin prose line.
    const lines = normalized.split("\n").map(line => line.replace(/\s+/g, " ").trim());
    const paragraphs: string[] = [];
    let paragraph = "", previous = "", blanks = 0;
    for (const line of lines) {
      if (!line) { blanks++; continue; }
      const section = isHeading(line) || isHeading(previous) || STRUCTURAL_LINE.test(line);
      const hyphenWrap = /[\p{Script=Latin}][-\u00ad\u2010\u2011]$/u.test(previous) && /^\p{Ll}/u.test(line);
      const latinProseWrap = previous.length >= 45 && !/\p{Script=Han}$/u.test(previous) && /^(?:\p{Ll}|[,;)\]])/u.test(line);
      const wrapped = blanks === 0 && Boolean(previous) && !section && !END_PUNCTUATION.test(previous) && (hyphenWrap || latinProseWrap);
      if (paragraph && !wrapped) {
        paragraphs.push(paragraph);
        paragraph = "";
      }
      paragraph = paragraph ? physicalLineJoin(paragraph, line, vocabulary) : line;
      previous = line;
      blanks = 0;
    }
    if (paragraph) paragraphs.push(paragraph);
    return paragraphs;
  }
  const paragraphs: string[] = [];
  for (const page of normalized.split(PAGE_MARKER)) {
    const lines = page.trim().split("\n").map(line => line.replace(/\s+/g, " ").trim());
    // Some PDF text layers insert a blank after virtually every physical line.
    // Only reinterpret blanks on pages with repeated long prose lines in that layout.
    const blankLines = lines.filter(line => !line).length;
    const spacedProse = blankLines >= 3 && blankLines * 3 >= lines.length
      && lines.filter(line => line.length >= 45 && /\p{L}/u.test(line)).length >= 3;
    let paragraph = "", previous = "", blanks = 0;
    for (const line of lines) {
      if (!line) { blanks++; continue; }
      const section = isHeading(line) || isHeading(previous) || STRUCTURAL_LINE.test(line);
      const wrapped = spacedProse && blanks === 1 && previous.length >= 40 && !END_PUNCTUATION.test(previous)
        && /^(?:\p{Ll}|[,，(（])/u.test(line);
      if (paragraph && (section || (blanks > 0 && !wrapped))) {
        paragraphs.push(paragraph);
        paragraph = "";
      }
      paragraph = paragraph ? physicalLineJoin(paragraph, line, vocabulary) : line;
      previous = line;
      blanks = 0;
    }
    if (paragraph) paragraphs.push(paragraph);
  }
  return paragraphs;
}
