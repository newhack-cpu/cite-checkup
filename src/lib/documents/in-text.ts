// 从论文正文中自动提取包含引注的句子，并与文末参考文献条目建立索引关联。
// 纯本地规则计算，不调用外部接口或模型；支持数字序号（[1]、[1, 3]、[1-3]）和作者-年份（(Walters & Wilder, 2023)、（周志华，2016））两种常见写法。
import { printedReferenceNumber, stripReferenceNumbering } from "../verify/extract";
import type { ParsedRef } from "../verify/types";
import { splitManuscriptParagraphs } from "./manuscript-paragraphs";
export { splitManuscriptParagraphs } from "./manuscript-paragraphs";

export interface InTextCitation {
  id: string;
  /** 含原始引注标记的完整句子 */
  sentence: string;
  /** 去掉方括号数字引注后的论断文本，便于直接送入论断核查 */
  cleanClaim: string;
  /** 关联到的参考文献序号（1-based，对应 ParsedRef.index） */
  refIndices: number[];
  /** 命中的引注标记，便于界面展示 */
  markers: string[];
  /** 每个原始标记实际命中的行 ID，供正文逐个点选。旧会话可能没有此字段。 */
  markerRefIndices?: Record<string, number[]>;
  paragraphIndex: number;
}

const MAX_CITATIONS = 60;
const MIN_SENTENCE_CHARS = 12;
const MAX_SENTENCE_CHARS = 420;

/** 常见缩写，不作为英文句号切分点 */
const ABBREV_RE = /(?:et al|Fig|Figs|Tab|Eq|Eqs|Ref|Refs|Dr|Mr|Ms|Prof|No|Vol|pp|vs|e\.g|i\.e|U\.S|U\.K|St|al|Inc|Ltd|Co)$/i;

/** 涵盖 ASCII 连字符、Unicode 连字符（U+2010/U+2011/U+2012）、en/em dash、数学减号（U+2212）及波浪号 */
export const RANGE_DASH_CLASS = String.raw`-\u2010\u2011\u2012\u2013\u2014\u2212~～－`;

const TRAILING_BRACKET_RE = new RegExp(
  `^\\s*[\\[［]\\s*[0-9０-９]+(?:\\s*[${RANGE_DASH_CLASS},，、;；]\\s*[0-9０-９]+)*\\s*[\\]］]`,
);
const NUMERIC_RANGE_PART_RE = new RegExp(`^(\\d{1,3})\\s*[${RANGE_DASH_CLASS}]\\s*(\\d{1,3})$`);

export const NUMERIC_CITE_RE = new RegExp(
  `[\\[［]\\s*([0-9０-９]{1,3}(?:\\s*[${RANGE_DASH_CLASS},，、;；]\\s*[0-9０-９]{1,3})*)\\s*[\\]］](?:\\s*[${RANGE_DASH_CLASS}]\\s*[\\[［]\\s*([0-9０-９]{1,3})\\s*[\\]］])?`,
  "g",
);
export const FULL_NUMERIC_MARKER_RE = new RegExp(
  `^[\\[［]\\s*[0-9０-９]{1,3}(?:\\s*[${RANGE_DASH_CLASS},，、;；]\\s*[0-9０-９]{1,3})*\\s*[\\]］](?:\\s*[${RANGE_DASH_CLASS}]\\s*[\\[［]\\s*[0-9０-９]{1,3}\\s*[\\]］])?$`,
);
export const PAREN_GROUP_RE = /[（(]([^（）()]{4,180})[）)]/g;
export const YEAR_TOKEN_RE = /(?<![\p{Script=Latin}\d])((?:18|19|20)\d{2})(?:([a-z])(?![\p{Script=Latin}\d]))?(?:年)?(?![\p{Script=Latin}\d])/giu;
export const TRAILING_YEAR_SUFFIX_RE = /^(?:\s*[,，、&]\s*|\s+and\s+)([a-z])(?![\p{Script=Latin}\d])/iu;

/** 将正文按段落切分为自然句，兼顾中英文标点与缩写保护 */
export function splitSentences(text: string): { text: string; paragraphIndex: number }[] {
  const paragraphs = splitManuscriptParagraphs(text);

  const out: { text: string; paragraphIndex: number }[] = [];
  paragraphs.forEach((para, paragraphIndex) => {
    let start = 0;
    for (let i = 0; i < para.length; i++) {
      const ch = para[i];
      const isZhEnd = ch === "。" || ch === "！" || ch === "？";
      const isEnEnd = (ch === "." || ch === "!" || ch === "?") && (i + 1 === para.length || /[\s”"'’）)\]]/.test(para[i + 1]));
      if (!isZhEnd && !isEnEnd) continue;
      if (ch === ".") {
        const before = para.slice(start, i);
        // 保护小数点（如 3.5、0.98）和常见英文缩写（如 et al.、Fig.）
        if (/\d$/.test(before) && /^\d/.test(para[i + 1] ?? "")) continue;
        if (ABBREV_RE.test(before)) continue;
        // 单大写字母缩写（如 W. H.）
        if (/(?:^|[\s(])[A-Z]$/.test(before)) continue;
      }
      // 句末紧跟的右引号、右括号或引注方括号（如 "...研究[1]。" 或 "...study [1]."）一起收进当前句
      let end = i + 1;
      while (end < para.length && /[”"'’）)]/.test(para[end])) end++;
      const trailingBracket = TRAILING_BRACKET_RE.exec(para.slice(end));
      if (trailingBracket) end += trailingBracket[0].length;
      const sentence = para.slice(start, end).trim();
      if (sentence.length >= MIN_SENTENCE_CHARS) out.push({ text: sentence, paragraphIndex });
      start = end;
      i = end - 1;
    }
    const tail = para.slice(start).trim();
    if (tail.length >= MIN_SENTENCE_CHARS) out.push({ text: tail, paragraphIndex });
  });
  return out;
}

/** 展开 [1, 3-5] 中的全部正整数编号；遇到数学区间如 [0, 1] 或异常跨度时整组忽略 */
export function expandNumericCitationGroup(group: string): number[] {
  const parts = group
    .normalize("NFKC")
    .split(/[,，、;；]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return [];

  const found: number[] = [];
  for (const part of parts) {
    const range = NUMERIC_RANGE_PART_RE.exec(part);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a < 1 || b < 1 || a > b || b - a > 15) return [];
      for (let n = a; n <= b; n++) found.push(n);
      continue;
    }
    if (/^\d{1,3}$/.test(part)) {
      const n = Number(part);
      if (n < 1) return [];
      found.push(n);
      continue;
    }
    return [];
  }
  return found;
}

const ZH_SINGLE_SPACE_NAME_RE =
  /^(?:[\u4e00-\u9fff](?:[ \t\u00a0\u3000]+[\u4e00-\u9fff]){1,2}|[\u4e00-\u9fff]{2}[ \t\u00a0\u3000]+[\u4e00-\u9fff]|[\u4e00-\u9fff][ \t\u00a0\u3000]+[\u4e00-\u9fff]{2})$/;
const ZH_NAME_UNIT = String.raw`[\u4e00-\u9fff](?:[ \t\u00a0\u3000]?[\u4e00-\u9fff]){1,3}`;
const ZH_NAME_UNIT_LAZY = String.raw`[\u4e00-\u9fff](?:[ \t\u00a0\u3000]?[\u4e00-\u9fff]){1,3}?`;
const ZH_COAUTHOR_SPLIT_RE = new RegExp(
  `^(${ZH_NAME_UNIT_LAZY})[ \\t\\u00a0\\u3000]*[和与及][ \\t\\u00a0\\u3000]*(${ZH_NAME_UNIT})`,
);

function normalizeChineseSingleAuthor(raw: string): string | null {
  const cleaned = raw.replace(/[ \t\u00a0\u3000]*等人?$/, "").trim();
  if (!cleaned) return null;
  if (ZH_SINGLE_SPACE_NAME_RE.test(cleaned)) {
    return cleaned.replace(/[ \t\u00a0\u3000]+/g, "");
  }
  const direct = /^([\u4e00-\u9fff]{2,4})/.exec(cleaned);
  return direct ? direct[1].replace(/(?<=^[\u4e00-\u9fff]{2,3})等人?$/, "") : null;
}

const SURNAME_PARTICLE_CASE = "(?:[Vv]an|VAN|[Vv]on|VON|[Dd]e|DE|[Dd]el|DEL|[Dd]ella|DELLA|[Dd]er|DER|[Dd]en|DEN|[Dd]a|DA|[Dd]i|DI|[Dd]u|DU|[Dd]os|DOS|[Dd]as|DAS|[Ll]a|LA|[Ll]e|LE|[Tt]en|TEN|[Tt]er|TER|[Bb]in|BIN|[Aa]l|AL|[Ee]l|EL)";
const PARTICLE_PREFIX_CASE = `(?:${SURNAME_PARTICLE_CASE}\\s+){1,3}`;
const PARTICLE_PREFIX_CI = "(?:(?:van|von|de|del|della|der|den|da|di|du|dos|das|la|le|ten|ter|bin|al|el)\\s+){1,3}";
const LEADING_PARTICLE_SURNAME_RE = new RegExp(
  `^(${PARTICLE_PREFIX_CASE}\\p{Lu}[\\p{Script=Latin}'’-]+)(?=\\s*(?:$|,|\\p{Lu}{1,4}(?:-\\p{Lu})?(?:\\s|,|$)|\\band\\b|\\bet\\s+al\\b|\\.\\s+(?:18|19|20)\\d{2}|\\(\\s*(?:18|19|20)\\d{2}))`,
  "u",
);
const FULL_NAME_SURNAME_RE = new RegExp(
  `^(?:(?!${SURNAME_PARTICLE_CASE}\\s+)(?:\\p{Lu}\\.\\s*|\\p{Lu}\\p{Ll}+\\s+)){1,3}((?:${PARTICLE_PREFIX_CASE})?\\p{Lu}[\\p{Script=Latin}'’-]+)(?=\\s*(?:$|,|\\band\\b|\\bet\\s+al\\b|\\.\\s+(?:18|19|20)\\d{2}|\\(\\s*(?:18|19|20)\\d{2}))`,
  "u",
);
const PAREN_PARTICLE_LATIN_RE = new RegExp(`^(${PARTICLE_PREFIX_CI}[\\p{Script=Latin}][\\p{Script=Latin}'’-]+)`, "iu");
const NARRATIVE_LATIN_RE = new RegExp(
  `((?:${PARTICLE_PREFIX_CI})?[\\p{Script=Latin}'’-]+)(?:\\s+(?:et\\s+al\\.?|(?:and|&)\\s+(?:${PARTICLE_PREFIX_CI})?[\\p{Script=Latin}'’-]+))?\\s*$`,
  "iu",
);

/** 提取某条参考文献的第一作者姓氏（中文或英文），供作者-年份引注匹配 */
export function firstAuthorKey(ref: ParsedRef): string | null {
  const source = stripReferenceNumbering(ref.authorsGuess || ref.raw).trim();
  if (/^[\u4e00-\u9fff]/.test(source)) {
    const firstSeg = source.split(/[,，、;；.．。:：(（\d]|(?:\s+(?:and|&|et\s+al\.?)\b)/i)[0].trim();
    const coauthor = ZH_COAUTHOR_SPLIT_RE.exec(firstSeg);
    if (coauthor) {
      const left = coauthor[1].replace(/[ \t\u00a0\u3000]+/g, "").replace(/等人?$/, "");
      const right = coauthor[2].replace(/[ \t\u00a0\u3000]+/g, "").replace(/等人?$/, "");
      if (left.length >= 2 && left.length <= 4 && right.length >= 2) return left;
    }
    const zh = normalizeChineseSingleAuthor(firstSeg);
    if (zh) return zh;
  }
  // 含介词的多词姓氏在前（van der Waals, J. D. / De La Cruz, M. / van der Waals JD）
  const leadingParticle = LEADING_PARTICLE_SURNAME_RE.exec(source);
  if (leadingParticle) return leadingParticle[1].replace(/\s+/g, " ").toLowerCase();
  // 全名或名字缩写在先（Mikel Artetxe, K. He, J. D. van der Waals, Maria De La Cruz），保留印在姓氏后的逗号、and 或年份作为边界。
  const fullName = FULL_NAME_SURNAME_RE.exec(source);
  if (fullName) return fullName[1].replace(/\s+/g, " ").toLowerCase();
  const en = /^([\p{Script=Latin}][\p{Script=Latin}'’-]+)/u.exec(source);
  return en ? en[1].toLowerCase() : null;
}

/** 提取参考文献年份后缀（如 2020a / 2020b），忽略 URL 与 DOI。 */
export function refYearSuffix(ref: ParsedRef): string | undefined {
  if (!ref.year) return undefined;
  const cleaned = ref.raw
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\b10\.\d{4,9}\/\S+/g, " ");
  const re = new RegExp(`(?:[(（]\\s*|[,，]\\s*|\\b)${ref.year}([a-z])(?=\\s*[)）,，.。;；:：年]|$)`, "i");
  return re.exec(cleaned)?.[1].toLowerCase();
}

/** 重号或同作者同年有多条时，不擅自挑一篇。 */
function addUnique<K>(map: Map<K, number | null>, key: K, index: number) {
  map.set(key, map.has(key) ? null : index);
}

/** 取年份前本组的第一作者，如 "(Smith & Jones, 2020; Li, 2021)"、"（张三和李四，2022）"、"（周志华，2016、王明等，2023）"。 */
export function parentheticalAuthor(text: string, chineseAuthors?: ReadonlySet<string>): string | undefined {
  const trimmed = text
    .replace(/^[\s,，、&;；]+/, "")
    .replace(
      /^(?:(?:and|&)\s+|e\.g\.,?\s*|cf\.?\s*|see\s+(?:also\s+)?|(?:参见|详见)\s*|[如见](?=[\u4e00-\u9fff]{2}|[\u4e00-\u9fff][ \t\u00a0\u3000][\u4e00-\u9fff]))/iu,
      "",
    )
    .trim();
  if (!trimmed) return undefined;

  if (/^[\u4e00-\u9fff]/.test(trimmed)) {
    const firstChunk = trimmed.split(/[,，、&;；]/)[0].trim();
    const coauthorSplit = ZH_COAUTHOR_SPLIT_RE.exec(firstChunk);
    if (coauthorSplit) {
      const leftCompact = coauthorSplit[1].replace(/[ \t\u00a0\u3000]+/g, "").replace(/等人?$/, "");
      const rightCompact = coauthorSplit[2].replace(/[ \t\u00a0\u3000]+/g, "").replace(/等人?$/, "");
      if (leftCompact.length >= 2 && leftCompact.length <= 4 && rightCompact.length >= 2) {
        return leftCompact;
      }
    }
    if (chineseAuthors?.size) {
      const compactAll = firstChunk.replace(/[ \t\u00a0\u3000]+/g, "");
      for (const known of chineseAuthors) {
        if (compactAll.startsWith(known) && /^[和与及][\u4e00-\u9fff]{2,}/.test(compactAll.slice(known.length))) {
          return known;
        }
      }
    }
    return normalizeChineseSingleAuthor(firstChunk) ?? undefined;
  }

  const latinParticle = PAREN_PARTICLE_LATIN_RE.exec(trimmed);
  if (latinParticle) return latinParticle[1].replace(/\s+/g, " ").toLowerCase();
  const latin = /^([\p{Script=Latin}'’-]+)/iu.exec(trimmed);
  return latin?.[1].toLowerCase();
}

/** 叙述式 "Smith et al. (2020)"、"van der Waals (1873)"、"据周志华（2016）" 或 "张三和李四（2022）"。 */
export function narrativeAuthor(
  before: string,
  chineseAuthors: ReadonlySet<string>,
): { author: string; prefix: string } | undefined {
  const latin = NARRATIVE_LATIN_RE.exec(before);
  if (latin) return { author: latin[1].replace(/\s+/g, " ").toLowerCase(), prefix: latin[0] };
  if (!chineseAuthors.size) return undefined;

  const coauthorChain = `(?:[ \\t\\u00a0\\u3000]*[和与及、&][ \\t\\u00a0\\u3000]*${ZH_NAME_UNIT}){1,3}`;
  const multiMatches: { author: string; prefix: string }[] = [];
  for (const author of chineseAuthors) {
    const authorPat = [...author].join("[ \\t\\u00a0\\u3000]?");
    const m = new RegExp(`(${authorPat}${coauthorChain}[ \\t\\u00a0\\u3000]*(?:等人?)?[ \\t\\u00a0\\u3000]*)$`).exec(before);
    if (m) multiMatches.push({ author, prefix: m[1] });
  }
  if (multiMatches.length > 0) {
    const maxPrefixLen = Math.max(...multiMatches.map((m) => m.prefix.length));
    const best = multiMatches.filter((m) => m.prefix.length === maxPrefixLen);
    return best.length === 1 ? best[0] : undefined;
  }

  const singleMatches: { author: string; prefix: string }[] = [];
  for (const author of chineseAuthors) {
    const authorPat = [...author].join("[ \\t\\u00a0\\u3000]?");
    const m = new RegExp(`(${authorPat}[ \\t\\u00a0\\u3000]*(?:等人?)?[ \\t\\u00a0\\u3000]*)$`).exec(before);
    if (m) singleMatches.push({ author, prefix: m[1] });
  }
  if (!singleMatches.length) return undefined;
  const maxAuthorLen = Math.max(...singleMatches.map((m) => m.author.length));
  const best = singleMatches.filter((m) => m.author.length === maxAuthorLen);
  return best.length === 1 ? best[0] : undefined;
}

/** 清理句中用于展示/核查的引注方括号，保留数学区间如 [0, 1] 与句意流畅 */
export function stripCitationMarkers(sentence: string): string {
  return sentence
    .replace(NUMERIC_CITE_RE, (full, first: string, second?: string) => {
      const group = second ? `${first}-${second}` : first;
      return expandNumericCitationGroup(group).length > 0 ? "" : full;
    })
    .replace(/\s+([，。；：！？.,;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

type CitationScope = { claim: string; scope: "sentence" | "clause" };
type MarkerSpan = { start: number; end: number; marker: string };

// Restrict projection to statements that do not tie the two halves together.
const DEPENDENT = /\b(?:if|unless|because|since|when|whenever|although|though|while|once|after|before|until|whether|that|which|who|whose|where|whereby|than|therefore|thereby|thus|hence|consequently|otherwise|respectively|together|jointly|either|neither|only|both)\b|如果|除非|若|因为|由于|因此|所以|从而|导致|因而|当.+时|虽然|尽管|只有|仅当|分别|共同|两者/iu;
const FINITE_VERB = /\b(?:is|are|was|were|did|does|had|has|have|show(?:ed|s)?|report(?:ed|s)?|found|finds?|observe[ds]?|detect(?:ed|s)?|record(?:ed|s)?|measure[ds]?|increase[ds]?|decrease[ds]?|reduce[ds]?|remain(?:ed|s)?|improve[ds]?|reach(?:ed|es)?|rose|fell|use[ds]?)\b/i;

function standaloneStatement(text: string): boolean {
  // Hide parenthetical author/year citations for the syntax check. A narrative author's name stays.
  const words = stripCitationMarkers(text).replace(/[（(][^()（）]*(?:18|19|20)\d{2}[^()（）]*[）)]/g, "").trim();
  if (/[,，;；:：]|\b(?:this|these|those|they|their|them|it|its|latter|former|also|instead|similarly|likewise|the same|the other)\b|^(?:而|也|其|这|该|前者|后者|在|对于|基于|针对|根据|鉴于|截至)|^(?:in|for|on|under|with|among|during|as|by|from|to|according|based|despite|given)\b/iu.test(words)) return false;
  if (/\p{Script=Han}/u.test(words)) {
    const predicate = /显示|发现|指出|报告|采用|使用|记录|测量|观察|检测|提高|降低|增加|减少|上升|下降|保持|改善|达到|呈现|支持|无变化/.exec(words);
    return !!predicate && predicate.index >= 2 && !/[的和与及]$/.test(words.slice(0, predicate.index)) && !/^(?:到|过|了)?的/.test(words.slice(predicate.index + predicate[0].length));
  }
  const predicate = FINITE_VERB.exec(words);
  if (!predicate || /\b(?:is|are|was|were|did|does|has|have|had|not|too|so)\W*$/i.test(words)) return false;
  // Embedded propositions (e.g. "no study found mortality increased") cannot license an assertion in isolation.
  const rest = words.slice(predicate.index + predicate[0].length).replace(/\b(?:an?|the) (?:increase|decrease|use|report|measure|record|show|rise|fall)\b/gi, "");
  const nextVerb = FINITE_VERB.exec(rest);
  if (nextVerb && (!/^(?:is|are|was|were|did|does|has|have|had)$/i.test(predicate[0]) || !/^\s*(?:not\s+)?$/i.test(rest.slice(0, nextVerb.index)))) return false;
  const subject = words.slice(0, predicate.index).trim();
  return /\p{L}/u.test(subject) && !/^(?:a|an|the)$/i.test(subject) && !/\b(?:a|an|the|of|for|by|in|to|and|or|with|without)$/.test(subject);
}

// A finite, affirmative list predicate can be copied verbatim onto either of two named items.
// Contrast with "did not include both", "compared both" or a shared trailing qualifier.
const LIST_PREFIX = /^((?:(?:the|our|previous|earlier|existing|current|published|standard|common|available)\s+)*(?:methods?|approaches?|protocols?|studies|experiments?|analyses|surveys?|tools?)(?:\s+(?:of|for|in)\s+[\p{L}-]+(?:\s+[\p{L}-]+){0,4})?\s+(?:(?:have|has|had)\s+)?(?:include[sd]?|use[sd]?))\s+both\s+([\p{L}][\p{L}\s-]*)$/iu;

function parallelListClaim(sentence: string, spans: MarkerSpan[], target: MarkerSpan): string | undefined {
  if (spans.length !== 2 || spans.some(({ marker }) => !/^[[(［（]/u.test(marker))) return;
  const [first, second] = spans;
  if (!/^\s*\.?\s*$/.test(sentence.slice(second.end))) return;
  const left = LIST_PREFIX.exec(sentence.slice(0, first.start).trim());
  const right = /^and\s+([\p{L}][\p{L}\s-]*)$/iu.exec(sentence.slice(first.end, second.start).trim());
  if (!left || !right) return;
  const parts = [left[1], left[2], right[1]];
  if (parts.some((part) => DEPENDENT.test(part) || /\b(?:and|or|not|no|never|few|without|cannot|must|could|may|might|would|seldom|\w+ly|fail\w*|lack\w*|exclud\w*|avoid\w*)\b/i.test(part))) return;
  if ([left[2], right[1]].some((item) => /\b(?:in|for|at|on|during|under|among|by|from|with|combined)\b/i.test(item))) return;
  return `${left[1]} ${target === first ? left[2] : right[1]}${sentence.trimEnd().endsWith(".") ? "." : ""}`;
}

/** Select a source-specific claim only when its occurrence and its independently stated content are unambiguous. */
export function citationScopeForRef(citation: InTextCitation, refIndex: number, marker?: string): CitationScope {
  const whole: CitationScope = { claim: citation.cleanClaim, scope: "sentence" };
  const { sentence, markers, markerRefIndices } = citation;
  if (!markerRefIndices || markers.length < 2 || !citation.refIndices.includes(refIndex) || /[…?!！？“”"«»]/u.test(sentence)) return whole;
  const spans: MarkerSpan[] = [];
  for (const mark of markers) {
    const start = sentence.indexOf(mark);
    if (!mark || !markerRefIndices[mark]?.length || start < 0 || start !== sentence.lastIndexOf(mark)) return whole;
    spans.push({ start, end: start + mark.length, marker: mark });
  }
  spans.sort((a, b) => a.start - b.start);
  if (spans.some((span, i) => i > 0 && span.start < spans[i - 1].end)) return whole;
  const targets = spans.filter((s) => (marker === undefined || marker === s.marker) && markerRefIndices[s.marker].includes(refIndex));
  if (targets.length !== 1) return whole;
  const target = targets[0];
  const listClaim = parallelListClaim(sentence, spans, target);
  if (listClaim) return { claim: listClaim, scope: "clause" };

  // Mask marker-internal punctuation while keeping the original UTF-16 offsets, including for author lists.
  let masked = sentence;
  for (const span of spans) masked = masked.slice(0, span.start) + "#".repeat(span.end - span.start) + masked.slice(span.end);
  if (DEPENDENT.test(masked) || /[()（）\[\]［］]/u.test(masked)) return whole;
  const separators = /[;；]\s*(?:(?:and|but|whereas)\s+|但是|而|但)?|,?\s+\b(?:and|but|whereas)\b\s+|，\s*(?:但是|而|但)?/giu;
  const possible: string[] = [];
  for (const split of masked.matchAll(separators)) {
    const end = split.index + split[0].length;
    const sides = [sentence.slice(0, split.index).trim(), sentence.slice(end).trim()];
    // Marker runs may close a clause together. Narrative author-year citations can also be its subject.
    if (!spans.every((s) => /^[#\s.。]*$/u.test(masked.slice(s.end, s.start < split.index ? split.index : sentence.length)) ||
      (/^\p{L}/u.test(s.marker) && !masked.slice(s.start < split.index ? 0 : end, s.start).trim()))) continue;
    if (!spans.some((s) => s.end <= split.index) || !spans.some((s) => s.start >= end) || !sides.every(standaloneStatement)) continue;
    const scoped = stripCitationMarkers(sides[target.start < split.index ? 0 : 1]);
    const period = /[.。]$/.exec(sentence.trimEnd())?.[0] ?? "";
    possible.push(/[.。]$/.test(scoped) ? scoped : scoped + period);
  }
  return possible.length === 1 ? { claim: possible[0], scope: "clause" } : whole;
}

/**
 * 从论文正文中提取所有可关联到给定参考文献列表的含引注句子。
 * 同一句引用多篇文献时会合并到一条记录，保留全部关联序号。
 */
export function extractInTextCitations(bodyText: string, refs: ParsedRef[]): InTextCitation[] {
  if (!bodyText.trim() || !refs.length) return [];
  const numberIndex = new Map<number, number | null>();
  const authorYearIndex = new Map<string, number | null>();
  const authorYearExact = new Map<string, number | null>();
  const chineseAuthors = new Set<string>();
  for (const ref of refs) {
    const number = printedReferenceNumber(ref);
    if (number !== undefined) addUnique(numberIndex, number, ref.index);
    const author = firstAuthorKey(ref);
    if (!author || !ref.year) continue;
    addUnique(authorYearIndex, `${author}|${ref.year}`, ref.index);
    const suffix = refYearSuffix(ref);
    if (suffix) addUnique(authorYearExact, `${author}|${ref.year}${suffix}`, ref.index);
    if (/\p{Script=Han}/u.test(author)) chineseAuthors.add(author);
  }

  const lookupAuthorYear = (author: string, year: string, suffix?: string) => {
    if (suffix) {
      const exact = authorYearExact.get(`${author}|${year}${suffix}`);
      if (exact !== undefined) return exact;
    }
    return authorYearIndex.get(`${author}|${year}`);
  };

  const sentences = splitSentences(bodyText);
  const results: InTextCitation[] = [];
  const seen = new Set<string>();

  for (const { text: rawSentence, paragraphIndex } of sentences) {
    if (results.length >= MAX_CITATIONS) break;
    const sentence = rawSentence.length > MAX_SENTENCE_CHARS ? `${rawSentence.slice(0, MAX_SENTENCE_CHARS)}…` : rawSentence;
    const indices = new Set<number>();
    const markerRefs = new Map<string, Set<number>>();
    function link(marker: string, index: number | null | undefined) {
      if (index == null) return;
      indices.add(index);
      const linked = markerRefs.get(marker) ?? new Set<number>();
      linked.add(index);
      markerRefs.set(marker, linked);
    }

    // 1. 数字方括号引注：[1]、[1, 3]、[1-3]、[1−3]（跳过数学区间 [0, 1]）
    for (const match of sentence.matchAll(NUMERIC_CITE_RE)) {
      const group = match[2] ? `${match[1]}-${match[2]}` : match[1];
      for (const number of expandNumericCitationGroup(group)) link(match[0], numberIndex.get(number));
    }

    // 2. 作者-年份括号与叙述式引注：(Walters & Wilder, 2023)、(Smith, 2020a, b)、（周志华，2016、王明等，2023年）、张三和李四(2022)
    if (authorYearIndex.size) {
      for (const match of sentence.matchAll(PAREN_GROUP_RE)) {
        const segments = match[1].split(/[;；]/);
        for (const segment of segments) {
          let end = 0;
          let author: string | undefined;
          let marker = match[0];
          for (const yearMatch of segment.matchAll(YEAR_TOKEN_RE)) {
            const yearIndex = yearMatch.index ?? 0;
            if (yearIndex < end) continue;
            const prefix = segment.slice(end, yearIndex);
            if (/[\p{L}]/u.test(prefix)) author = parentheticalAuthor(prefix, chineseAuthors);
            else if (end === 0 && segments.length === 1 && !prefix.trim()) {
              const named = narrativeAuthor(sentence.slice(0, match.index ?? 0), chineseAuthors);
              author = named?.author;
              if (named) marker = named.prefix + match[0];
            }
            const year = yearMatch[1];
            const suffix = yearMatch[2]?.toLowerCase();
            end = yearIndex + yearMatch[0].length;
            if (!author) continue;
            link(marker, lookupAuthorYear(author, year, suffix));
            if (suffix) {
              let extra = TRAILING_YEAR_SUFFIX_RE.exec(segment.slice(end));
              while (extra) {
                link(marker, lookupAuthorYear(author, year, extra[1].toLowerCase()));
                end += extra[0].length;
                extra = TRAILING_YEAR_SUFFIX_RE.exec(segment.slice(end));
              }
            }
          }
        }
      }
    }

    if (!indices.size) continue;
    const refIndices = [...indices].sort((a, b) => a - b);
    const cleanClaim = stripCitationMarkers(sentence);
    if (cleanClaim.length < 10) continue;
    const key = `${cleanClaim}|${refIndices.join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);

    results.push({
      id: `cite-${results.length + 1}`,
      sentence,
      cleanClaim,
      refIndices,
      markers: [...markerRefs.keys()],
      markerRefIndices: Object.fromEntries([...markerRefs].map(([marker, linked]) => [marker, [...linked]])),
      paragraphIndex,
    });
  }

  return results;
}
