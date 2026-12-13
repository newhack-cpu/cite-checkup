// 确定性正文引注 ↔ 文末参考文献双向交叉体检（纯本地规则、零外部依赖、100% 可复现）。
// 自动识别 4 类常见学位论文 / 期刊稿件引文结构错误：
// 1. 孤立正文引注（正文引用了但文末漏列）
// 2. 文末未引用条目（参考文献列了但正文从未引用）
// 3. 首次出现顺序乱序（GB/T 7714 顺序编码违例；自动豁免纯作者-年份制文稿）
// 4. 疑似重复著录（同 DOI 或同/缺省年份下归一化题名完全一致 / Jaccard >= 0.90）
import { printedReferenceNumber } from "../verify/extract";
import { normalizeText, stripRetractionPrefix } from "../verify/normalize";
import type { ParsedRef } from "../verify/types";
import {
  expandNumericCitationGroup,
  firstAuthorKey,
  FULL_NUMERIC_MARKER_RE,
  narrativeAuthor,
  NUMERIC_CITE_RE,
  PAREN_GROUP_RE,
  parentheticalAuthor,
  refYearSuffix,
  TRAILING_YEAR_SUFFIX_RE,
  YEAR_TOKEN_RE,
  type InTextCitation,
} from "./in-text";
import { splitManuscriptParagraphs } from "./manuscript-paragraphs";

export interface OrphanCitationIssue {
  /** 正文中出现但文末参考文献缺失的编号 */
  citedNumber: number;
  /** 首次命中的原始引注标记（如 "[14]" 或 "[1-3]"） */
  marker: string;
  /** 正文中累计出现次数 */
  occurrences: number;
  /** 首次出现的段落下标（与 splitManuscriptParagraphs 对齐） */
  paragraphIndex: number;
  /** 首次出现处的前后文摘录 */
  excerpt: string;
}

export interface UncitedReferenceIssue {
  /** 对应 ParsedRef.index（1-based 行 ID，便于 onFocusRef 跳转） */
  refIndex: number;
  /** 展示标签（如 "[2]" 或 "第 2 条"） */
  label: string;
  /** 原稿书目编号（如有） */
  printedNumber?: number;
  /** 题名或原文摘要 */
  preview: string;
}

export interface OutOfOrderCitationIssue {
  /** 首次出现位置偏晚的引注编号（如 4 在 [5] 之后首次出现） */
  citedNumber: number;
  /** 对应的参考文献行 ID（如有） */
  refIndex?: number;
  /** 在它之前已首次出现过的最大引注编号（如 5） */
  precededByNumber: number;
  /** 前序最大编号对应的参考文献行 ID（如有） */
  precededByRefIndex?: number;
  /** 首次命中的原始标记 */
  marker: string;
  /** 首次出现的段落下标 */
  paragraphIndex: number;
  /** 首次出现处的前后文摘录 */
  excerpt: string;
}

export interface DuplicateReferenceIssue {
  /** 重复对的第一条参考文献行 ID */
  firstRefIndex: number;
  /** 重复对的第二条参考文献行 ID */
  secondRefIndex: number;
  /** 第一条展示标签 */
  firstLabel: string;
  /** 第二条展示标签 */
  secondLabel: string;
  /** 判定依据：同 DOI 或归一化题名高度一致 */
  reason: "same_doi" | "similar_title";
  /** 同 DOI 重复时的归一化 DOI */
  doi?: string;
  /** 题名重复时的相似度（完全一致为 1，否则为 >= 0.90 的 Jaccard 系数） */
  similarity?: number;
  /** 题名或原文摘要 */
  titlePreview: string;
}

export interface ManuscriptConsistencyOptions {
  /** 导入原稿识别出的参考文献总条数；大于当前批次 refs.length 时（如超 80 条分批核验），避免误报其他批次内的编号为孤立引注 */
  totalImportedRefs?: number;
}

export interface ManuscriptConsistencyReport {
  /** 孤立正文引注（正文引用了但文末漏列） */
  orphanInText: OrphanCitationIssue[];
  /** 文末未引用条目（参考文献列了但正文从未引用） */
  uncitedBibliography: UncitedReferenceIssue[];
  /** 首次出现顺序乱序（GB/T 7714 顺序编码违例） */
  outOfOrder: OutOfOrderCitationIssue[];
  /** 疑似重复著录（同 DOI 或高相似度归一化题名重复） */
  duplicateRefs: DuplicateReferenceIssue[];
  /** 是否检出数字顺序编码引注（作者-年份制文稿为 false） */
  hasNumericStyle: boolean;
  /** 4 类问题总数 */
  totalIssues: number;
  /** 4 类问题全部为 0 时为 true */
  consistent: boolean;
  /** 当前仅核验整篇原稿参考文献的其中一批（totalImportedRefs > refs.length） */
  partialBatch?: boolean;
}

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CJK_SPLIT_RE = /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+)/;

const MIN_TITLE_LENGTH = 12;
const TITLE_JACCARD_THRESHOLD = 0.9;

const CHINESE_PART_MAP: Record<string, string> = {
  "一": "1",
  "二": "2",
  "三": "3",
  "四": "4",
  "五": "5",
  "六": "6",
  "七": "7",
  "八": "8",
  "九": "9",
  "十": "10",
  "上": "shang",
  "中": "zhong",
  "下": "xia",
  "续": "xu",
};

const ROMAN_PART_MAP: Record<string, string> = {
  I: "1",
  II: "2",
  III: "3",
  IV: "4",
  V: "5",
  VI: "6",
  VII: "7",
  VIII: "8",
  IX: "9",
  X: "10",
};

function canonicalPartToken(token: string): string {
  const nfkc = token.normalize("NFKC").trim();
  if (CHINESE_PART_MAP[nfkc]) return CHINESE_PART_MAP[nfkc];
  const upper = nfkc.toUpperCase();
  if (ROMAN_PART_MAP[upper]) return ROMAN_PART_MAP[upper];
  return nfkc.toLowerCase();
}

/** 识别系列论文/分篇编号（如 (一)/(二)、（上）/（下）、Part I/Part II、I/II、1/2），防止误判为重复著录。 */
function extractSeriesPart(rawTitle?: string): string | undefined {
  if (!rawTitle) return undefined;
  const title = rawTitle.normalize("NFKC").trim().replace(/[.。:：;；\s]+$/, "");
  if (!title) return undefined;

  const explicitEn = /\b(?:part|pt\.?|vol(?:ume)?\.?|book|section|series)\s*(?:no\.?\s*)?(X|IX|VIII|VII|VI|IV|V|III|II|I|\d{1,2}|[A-D])\b/i.exec(title);
  if (explicitEn) return canonicalPartToken(explicitEn[1]);

  const parenPart = /[（(]\s*([一二三四五六七八九十上中下续]|X|IX|VIII|VII|VI|IV|V|III|II|I|\d{1,2}|[A-D])\s*[）)]/.exec(title);
  if (parenPart) return canonicalPartToken(parenPart[1]);

  const explicitZh = /(?:(?:第|之)\s*([一二三四五六七八九十]|\d{1,2})(?:\s*(?:部分|篇|卷|册|辑|章))?|([上中下续])\s*(?:篇|卷|册|部|辑)|续\s*([一二三四五六七八九十]|\d{1,2}))$/.exec(title);
  if (explicitZh) return canonicalPartToken(explicitZh[1] ?? explicitZh[2] ?? explicitZh[3]);

  const trailingRoman = /(?:^|[\s:：,，\-–—/])(X|IX|VIII|VII|VI|IV|V|III|II|I)$/.exec(title);
  if (trailingRoman) return canonicalPartToken(trailingRoman[1]);

  const trailingNum = /(?:[\s:：,，\-–—]|[\u4e00-\u9fff])(\d{1,2})$/.exec(title);
  if (trailingNum) return canonicalPartToken(trailingNum[1]);

  return undefined;
}

function extractAuthorKeys(ref: ParsedRef): Set<string> {
  const keys = new Set<string>();
  const first = firstAuthorKey(ref);
  if (first) keys.add(first);
  if (ref.authorsGuess) {
    for (const seg of ref.authorsGuess.split(/[,，、;；&]|\band\b/i)) {
      const trimmed = seg.trim();
      if (!trimmed || /^et\s+al\.?$/i.test(trimmed)) continue;
      if (/^[\u4e00-\u9fff]/.test(trimmed)) {
        const cleaned = trimmed.replace(/[ \t\u00a0\u3000]*等人?$/, "").replace(/[ \t\u00a0\u3000]+/g, "");
        if (cleaned.length >= 2 && cleaned.length <= 4 && /^[\u4e00-\u9fff]+$/.test(cleaned)) keys.add(cleaned);
      } else {
        const words = trimmed.match(/[\p{Script=Latin}][\p{Script=Latin}'’-]+/gu);
        if (!words?.length) continue;
        for (const word of words) {
          if (word.length >= 2) keys.add(word.toLowerCase());
        }
      }
    }
  }
  return keys;
}

function authorsOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const key of a) {
    if (b.has(key)) return true;
  }
  return false;
}

/** 提取页码区间或文章号（用于同刊同题异作者时区分不同文章）。 */
function extractPageRange(raw: string): string | undefined {
  const cleaned = raw
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\b10\.\d{4,9}\/\S+/g, " ");
  const range = /(?:[:：]\s*|pp?\.\s*|,\s*)(\d{1,5})\s*[-\u2010\u2011\u2012\u2013\u2014\u2212~～]\s*(\d{1,5})(?!\d)/.exec(cleaned);
  if (range) return `${range[1]}-${range[2]}`;
  return undefined;
}

function addToBucket(map: Map<string, number[]>, key: string, index: number) {
  const list = map.get(key) ?? [];
  list.push(index);
  map.set(key, list);
}

const PARTICLE_PREFIX_SRC = String.raw`(?:(?:[Vv]an|[Vv]on|[Dd]e|[Dd]el|[Dd]ella|[Dd]er|[Dd]en|[Dd]a|[Dd]i|[Dd]u|[Dd]os|[Dd]as|[Ll]a|[Ll]e|[Tt]en|[Tt]er|[Bb]in|[Aa]l|[Ee]l)\s+){1,3}`;
const LATIN_SURNAME_SRC = String.raw`(?:${PARTICLE_PREFIX_SRC})?[\p{Lu}][\p{Script=Latin}'’-]+`;
const ZH_AUTHOR_SRC = String.raw`[\u4e00-\u9fff]{2,4}(?:(?:[和与及、][\u4e00-\u9fff]{2,4}){1,3}(?:等人?)?|等人?)?`;

const EXPLICIT_AUTHOR_YEAR_SEG_RE = new RegExp(
  `^[\\s,，、]*(?:(?:e\\.g\\.,?|cf\\.?|see(?:\\s+also)?|参见|详见)\\s*)?(?:${LATIN_SURNAME_SRC}(?:\\s+(?:(?:and|&)\\s+${LATIN_SURNAME_SRC}|et\\s+al\\.?))?|${ZH_AUTHOR_SRC})\\s*[,，]\\s*(?:18|19|20)\\d{2}[a-z]?年?(?:\\s*[,，]\\s*[a-z](?!\\p{Script=Latin}))*\\s*$`,
  "u",
);

const NARRATIVE_AUTHOR_YEAR_BEFORE_RE = new RegExp(
  `(?:${LATIN_SURNAME_SRC}\\s+(?:et\\s+al\\.?|(?:and|&)\\s+${LATIN_SURNAME_SRC})|${PARTICLE_PREFIX_SRC}[\\p{Lu}][\\p{Script=Latin}'’-]+|[\\u4e00-\\u9fff]{2,4}(?:(?:[和与及、][\\u4e00-\\u9fff]{2,4}){1,3}(?:等人?)?|等))\\s*$`,
  "u",
);

/** 正文是否包含任意可识别的作者-年份引注（即便未命中当前分批切片中的参考文献） */
function hasRecognizedAuthorYearCitation(paragraphs: readonly string[]): boolean {
  for (const paragraph of paragraphs) {
    for (const match of paragraph.matchAll(PAREN_GROUP_RE)) {
      const inner = match[1].trim();
      if (/^(?:18|19|20)\d{2}[a-z]?年?$/i.test(inner)) {
        const before = paragraph.slice(0, match.index ?? 0);
        if (NARRATIVE_AUTHOR_YEAR_BEFORE_RE.test(before)) return true;
        continue;
      }
      for (const segment of inner.split(/[;；]/)) {
        if (EXPLICIT_AUTHOR_YEAR_SEG_RE.test(segment)) return true;
      }
    }
  }
  return false;
}

/** 直接扫描全正文（不受 MAX_CITATIONS=60 截断，并支持同作者同年及 2020a/2020b 分桶）以收集作者-年份已引文献 */
function collectAuthorYearCitedIndices(paragraphs: readonly string[], refs: readonly ParsedRef[]): Set<number> {
  const cited = new Set<number>();
  const authorYearExact = new Map<string, number[]>();
  const authorYearBase = new Map<string, number[]>();
  const chineseAuthors = new Set<string>();

  for (const ref of refs) {
    const author = firstAuthorKey(ref);
    if (!author || !ref.year) continue;
    addToBucket(authorYearBase, `${author}|${ref.year}`, ref.index);
    const suffix = refYearSuffix(ref);
    if (suffix) addToBucket(authorYearExact, `${author}|${ref.year}${suffix}`, ref.index);
    if (/\p{Script=Han}/u.test(author)) chineseAuthors.add(author);
  }
  if (!authorYearBase.size) return cited;

  const mark = (author: string, year: string, suffix?: string) => {
    const hits = suffix
      ? authorYearExact.get(`${author}|${year}${suffix}`) ?? authorYearBase.get(`${author}|${year}`)
      : authorYearBase.get(`${author}|${year}`);
    if (!hits) return;
    for (const idx of hits) cited.add(idx);
  };

  for (const paragraph of paragraphs) {
    for (const match of paragraph.matchAll(PAREN_GROUP_RE)) {
      const segments = match[1].split(/[;；]/);
      for (const segment of segments) {
        let end = 0;
        let author: string | undefined;
        for (const yearMatch of segment.matchAll(YEAR_TOKEN_RE)) {
          const yearIndex = yearMatch.index ?? 0;
          if (yearIndex < end) continue;
          const prefix = segment.slice(end, yearIndex);
          if (/[\p{L}]/u.test(prefix)) {
            author = parentheticalAuthor(prefix, chineseAuthors);
          } else if (end === 0 && segments.length === 1 && !prefix.trim()) {
            author = narrativeAuthor(paragraph.slice(0, match.index ?? 0), chineseAuthors)?.author;
          }
          const year = yearMatch[1];
          const suffix = yearMatch[2]?.toLowerCase();
          end = yearIndex + yearMatch[0].length;
          if (!author) continue;
          mark(author, year, suffix);

          // 支持省略年份的后缀并列写法，如 "(Smith, 2020a, b)" 或 "Smith (2020a, b, c)"
          if (suffix) {
            let extra = TRAILING_YEAR_SUFFIX_RE.exec(segment.slice(end));
            while (extra) {
              mark(author, year, extra[1].toLowerCase());
              end += extra[0].length;
              extra = TRAILING_YEAR_SUFFIX_RE.exec(segment.slice(end));
            }
          }
        }
      }
    }
  }
  return cited;
}

function refOriginalNumber(ref: ParsedRef): number | undefined {
  const printed = printedReferenceNumber(ref);
  if (printed !== undefined) return printed;
  const withOriginal = ref as ParsedRef & { originalIndex?: number };
  return typeof withOriginal.originalIndex === "number" ? withOriginal.originalIndex : undefined;
}

function formatRefLabel(ref: ParsedRef): string {
  const num = refOriginalNumber(ref);
  return num === undefined ? `第 ${ref.index} 条` : `[${num}]`;
}

function refPreview(ref: ParsedRef, maxLen = 72): string {
  const text = (ref.titleGuess || ref.raw).replace(/\s+/g, " ").trim();
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function makeExcerpt(paragraph: string, start: number, length: number, radius = 24): string {
  const from = Math.max(0, start - radius);
  const to = Math.min(paragraph.length, start + length + radius);
  const prefix = from > 0 ? "…" : "";
  const suffix = to < paragraph.length ? "…" : "";
  return `${prefix}${paragraph.slice(from, to).trim()}${suffix}`;
}

function normalizeDoi(doi?: string): string | undefined {
  if (!doi) return undefined;
  const cleaned = doi
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi\s*[:：]\s*/i, "")
    .replace(/[.,;:\s]+$/, "")
    .toLowerCase();
  return cleaned.startsWith("10.") ? cleaned : undefined;
}

function normalizeTitleForCompare(title: string): string {
  return normalizeText(stripRetractionPrefix(title));
}

function titleTokens(normTitle: string): Set<string> {
  const tokens = new Set<string>();
  for (const piece of normTitle.split(" ")) {
    if (!piece) continue;
    for (const part of piece.split(CJK_SPLIT_RE)) {
      if (!part) continue;
      if (CJK_CHAR_RE.test(part[0])) {
        if (part.length === 1) {
          tokens.add(part);
        } else {
          for (let i = 0; i < part.length - 1; i++) {
            tokens.add(part.slice(i, i + 2));
          }
        }
      } else {
        tokens.add(part);
      }
    }
  }
  return tokens;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of small) {
    if (large.has(token)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * 对论文正文与文末参考文献执行确定性双向交叉体检。
 * - 不调用任何外部接口或大模型，结果 100% 确定且可复现；
 * - 严格尊重原稿书目编号（printedNumber / originalIndex ?? index）；
 * - 纯作者-年份制文稿自动跳过数字孤立引注与 GB/T 7714 顺序编码检查，避免误报数学区间或表格脚注。
 */
export function auditManuscriptConsistency(
  bodyText: string,
  citations: readonly InTextCitation[],
  refs: readonly ParsedRef[],
  options?: ManuscriptConsistencyOptions,
): ManuscriptConsistencyReport {
  const totalImportedRefs =
    typeof options?.totalImportedRefs === "number" && Number.isFinite(options.totalImportedRefs)
      ? Math.floor(options.totalImportedRefs)
      : undefined;
  const partialBatch = totalImportedRefs !== undefined && totalImportedRefs > refs.length;

  if (!refs.length) {
    return {
      orphanInText: [],
      uncitedBibliography: [],
      outOfOrder: [],
      duplicateRefs: [],
      hasNumericStyle: false,
      totalIssues: 0,
      consistent: true,
      ...(partialBatch ? { partialBatch: true } : {}),
    };
  }

  const paragraphs = bodyText.trim() ? splitManuscriptParagraphs(bodyText) : [];
  const citedByBodyAuthorYear = paragraphs.length ? collectAuthorYearCitedIndices(paragraphs, refs) : new Set<number>();
  const bodyHasAuthorYearCitation =
    citedByBodyAuthorYear.size > 0 || (paragraphs.length > 0 && hasRecognizedAuthorYearCitation(paragraphs));

  const hasExplicitNumbers = refs.some((ref) => refOriginalNumber(ref) !== undefined);
  const hasExtractedNumeric = citations.some((c) => c.markers.some((m) => FULL_NUMERIC_MARKER_RE.test(m)));
  const isAuthorYearOnly =
    !hasExplicitNumbers && !hasExtractedNumeric && (citations.length > 0 || bodyHasAuthorYearCitation);

  const numberToRefs = new Map<number, ParsedRef[]>();
  for (const ref of refs) {
    const num = hasExplicitNumbers ? refOriginalNumber(ref) : isAuthorYearOnly ? undefined : ref.index;
    if (num === undefined) continue;
    const list = numberToRefs.get(num) ?? [];
    list.push(ref);
    numberToRefs.set(num, list);
  }

  const orphanMap = new Map<number, OrphanCitationIssue>();
  const outOfOrder: OutOfOrderCitationIssue[] = [];
  const citedByBodyNumeric = new Set<number>();
  const seenFirstAppearance = new Set<number>();
  let bodyHasNumericCitation = false;
  let maxSeenNumber = 0;
  let maxSeenRefIndex: number | undefined;

  if (paragraphs.length && !isAuthorYearOnly) {
    paragraphs.forEach((paragraph, paragraphIndex) => {
      for (const match of paragraph.matchAll(NUMERIC_CITE_RE)) {
        const rawGroup = match[2] ? `${match[1]}-${match[2]}` : match[1];
        const numbers = expandNumericCitationGroup(rawGroup);
        if (!numbers.length) continue;
        bodyHasNumericCitation = true;

        const marker = match[0];
        const excerpt = makeExcerpt(paragraph, match.index ?? 0, marker.length);

        for (const num of numbers) {
          const matchedRefs = numberToRefs.get(num);
          if (!matchedRefs || matchedRefs.length === 0) {
            if (partialBatch && totalImportedRefs !== undefined && num >= 1 && num <= totalImportedRefs) {
              continue;
            }
            const existing = orphanMap.get(num);
            if (existing) {
              existing.occurrences += 1;
            } else {
              orphanMap.set(num, {
                citedNumber: num,
                marker,
                occurrences: 1,
                paragraphIndex,
                excerpt,
              });
            }
            continue;
          }

          for (const ref of matchedRefs) citedByBodyNumeric.add(ref.index);

          if (!seenFirstAppearance.has(num)) {
            seenFirstAppearance.add(num);
            if (num < maxSeenNumber) {
              outOfOrder.push({
                citedNumber: num,
                refIndex: matchedRefs[0].index,
                precededByNumber: maxSeenNumber,
                precededByRefIndex: maxSeenRefIndex,
                marker,
                paragraphIndex,
                excerpt,
              });
            } else {
              maxSeenNumber = num;
              maxSeenRefIndex = matchedRefs[0].index;
            }
          }
        }
      }
    });
  }

  // 规则 2：文末未引用条目（只要正文包含任意可识别引注即启用，即便在分批核验中未命中当前批次切片；空正文或未识别格式仍静默）
  const uncitedBibliography: UncitedReferenceIssue[] = [];
  const bodyHasRecognizedCitation =
    citations.length > 0 || bodyHasNumericCitation || bodyHasAuthorYearCitation;
  if (bodyHasRecognizedCitation) {
    const citedIndices = new Set<number>(citedByBodyNumeric);
    for (const idx of citedByBodyAuthorYear) citedIndices.add(idx);
    for (const cite of citations) {
      for (const idx of cite.refIndices) citedIndices.add(idx);
    }
    for (const ref of refs) {
      if (!citedIndices.has(ref.index)) {
        uncitedBibliography.push({
          refIndex: ref.index,
          label: formatRefLabel(ref),
          printedNumber: refOriginalNumber(ref),
          preview: refPreview(ref),
        });
      }
    }
  }

  // 规则 4：疑似重复著录（同归一化 DOI，或同/缺省年份下归一化题名完全一致 / Jaccard >= 0.90）
  // 排除：不同 DOI、系列/分篇题名（(一)/(二)、(上)/(下)、Part I/II 等）、以及不同作者的同名通用题名/学位论文
  const prepared = refs.map((ref) => {
    const normTitle = ref.titleGuess ? normalizeTitleForCompare(ref.titleGuess) : "";
    const normRaw = !ref.titleGuess ? normalizeText(ref.raw) : "";
    return {
      ref,
      label: formatRefLabel(ref),
      doi: normalizeDoi(ref.doi),
      normTitle,
      tokens: normTitle.length >= MIN_TITLE_LENGTH ? titleTokens(normTitle) : null,
      normRaw,
      seriesPart: extractSeriesPart(ref.titleGuess),
      authors: extractAuthorKeys(ref),
      normVenue: ref.venueGuess ? normalizeText(ref.venueGuess) : "",
      pageRange: extractPageRange(ref.raw),
    };
  });

  const duplicateRefs: DuplicateReferenceIssue[] = [];
  for (let i = 0; i < prepared.length; i++) {
    const a = prepared[i];
    for (let j = i + 1; j < prepared.length; j++) {
      const b = prepared[j];

      if (a.doi && b.doi) {
        if (a.doi === b.doi) {
          duplicateRefs.push({
            firstRefIndex: a.ref.index,
            secondRefIndex: b.ref.index,
            firstLabel: a.label,
            secondLabel: b.label,
            reason: "same_doi",
            doi: a.doi,
            titlePreview: refPreview(a.ref),
          });
        }
        // 两条文献各自带有不同的明确 DOI，必然不是同一篇文献
        continue;
      }

      const yearCompatible = a.ref.year === undefined || b.ref.year === undefined || a.ref.year === b.ref.year;
      if (!yearCompatible) continue;

      if (a.normTitle.length >= MIN_TITLE_LENGTH && b.normTitle.length >= MIN_TITLE_LENGTH) {
        if (a.seriesPart !== b.seriesPart) continue;

        const hasAuthorConflict = a.authors.size > 0 && b.authors.size > 0 && !authorsOverlap(a.authors, b.authors);
        if (hasAuthorConflict) {
          if (a.ref.kind === "thesis" || b.ref.kind === "thesis") continue;
          const sameVenue = Boolean(a.normVenue && b.normVenue && a.normVenue === b.normVenue);
          if (!sameVenue) continue;
          if (a.pageRange && b.pageRange && a.pageRange !== b.pageRange) continue;
        }

        if (a.normTitle === b.normTitle) {
          duplicateRefs.push({
            firstRefIndex: a.ref.index,
            secondRefIndex: b.ref.index,
            firstLabel: a.label,
            secondLabel: b.label,
            reason: "similar_title",
            similarity: 1,
            titlePreview: refPreview(a.ref),
          });
          continue;
        }
        if (a.tokens && b.tokens) {
          const similarity = jaccardSimilarity(a.tokens, b.tokens);
          if (similarity >= TITLE_JACCARD_THRESHOLD) {
            duplicateRefs.push({
              firstRefIndex: a.ref.index,
              secondRefIndex: b.ref.index,
              firstLabel: a.label,
              secondLabel: b.label,
              reason: "similar_title",
              similarity: Math.round(similarity * 100) / 100,
              titlePreview: refPreview(a.ref),
            });
          }
        }
      } else if (!a.ref.titleGuess && !b.ref.titleGuess && a.normRaw.length >= MIN_TITLE_LENGTH && a.normRaw === b.normRaw) {
        duplicateRefs.push({
          firstRefIndex: a.ref.index,
          secondRefIndex: b.ref.index,
          firstLabel: a.label,
          secondLabel: b.label,
          reason: "similar_title",
          similarity: 1,
          titlePreview: refPreview(a.ref),
        });
      }
    }
  }

  const orphanInText = [...orphanMap.values()];
  const hasNumericStyle = !isAuthorYearOnly && (seenFirstAppearance.size > 0 || orphanInText.length > 0 || bodyHasNumericCitation);
  const totalIssues =
    orphanInText.length + uncitedBibliography.length + outOfOrder.length + duplicateRefs.length;

  return {
    orphanInText,
    uncitedBibliography,
    outOfOrder,
    duplicateRefs,
    hasNumericStyle,
    totalIssues,
    consistent: totalIssues === 0,
    ...(partialBatch ? { partialBatch: true } : {}),
  };
}
