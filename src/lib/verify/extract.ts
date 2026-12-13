// 本地解析：把参考文献列表切成条目，并从每条里抽出 DOI、年份、题名、作者段、文献类型。
// 这一步不调用任何外部服务，前端也会用它实时显示"识别到 N 条文献"。

import type { ParsedRef, RefKind } from "./types";
import { cjkRatio, tokenCount } from "./normalize";

const HEADER_RE = /^\s*(?:参\s*考\s*文\s*献|参\s*考\s*资\s*料|references?|bibliography|works\s+cited)\s*[:：]?\s*$/i;
// 行首序号：[1] ［1］ 1. 1、 1) (1) （1）；圆括号后紧跟冒号/逗号（如折行期号 "(3): 100-112."）不算条目序号
const BRACKET_MARKER_RE = /^\s*[[［]\s*[0-9０-９]{1,3}\s*[\]］]\s*/;
const MARKER_RE = /^\s*(?:[[［]\s*[0-9０-９]{1,3}\s*[\]］]|[(（]\s*[0-9０-９]{1,3}\s*[)）](?![:：,，;；])|[0-9０-９]{1,3}\s*[.．、)）](?![0-9０-９.．。]))\s*/;

function numberInMarker(marker: string): number {
  return Number(marker.normalize("NFKC").match(/\d+/)![0]);
}

/** 复制带自动编号的书目时，同一编号偶尔会出现两次，如 "[20] 20. U.S. Department ..."。 */
export function stripReferenceNumbering(line: string): string {
  const first = MARKER_RE.exec(line);
  if (!first) return line;
  const body = line.slice(first[0].length);
  const second = MARKER_RE.exec(body);
  return second && numberInMarker(first[0]) === numberInMarker(second[0]) ? body.slice(second[0].length) : body;
}

/** 旧报告有时把书目编号保留在 raw 中。只有原文提供的编号才能匹配正文 [n]。 */
export function printedReferenceNumber(ref: ParsedRef): number | undefined {
  if (ref.printedNumber !== undefined) return ref.printedNumber;
  const marker = ref.raw.match(MARKER_RE);
  return marker ? numberInMarker(marker[0]) : undefined;
}

/** 把粘贴进来的参考文献列表切成单条 */
export function splitReferenceEntries(text: string): { raw: string; printedNumber?: number }[] {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((l) => !HEADER_RE.test(l));

  const nonEmpty = lines.filter((l) => l.trim());
  const markedCount = nonEmpty.filter((l) => MARKER_RE.test(l)).length;

  let entries: string[];
  // 方括号是明确的书目边界；长 PDF 条目即使各自折成许多行，编号仍然有效。
  // 已确认是 [1]..[N] 方括号列表时，只以方括号行作为新条目起点，避免折行期号 "(3): 100-112." 拆出假条目。
  const bracketedCount = nonEmpty.filter((line) => BRACKET_MARKER_RE.test(line)).length;
  if (markedCount >= 2 && (bracketedCount >= 2 || markedCount >= nonEmpty.length * 0.3)) {
    const startRe = bracketedCount >= 2 ? BRACKET_MARKER_RE : MARKER_RE;
    // 有序号：以序号行作为新条目的开始，没有序号的行视为上一条的续行
    entries = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      if (startRe.test(line) || entries.length === 0) entries.push(line);
      else entries[entries.length - 1] += " " + line.trim();
    }
  } else if (/\n\s*\n/.test(text.trim())) {
    // 空行分隔的段落，每段一条
    entries = text
      .replace(/\r\n?/g, "\n")
      .split(/\n\s*\n/)
      .map((b) => b.split("\n").filter((l) => !HEADER_RE.test(l)).join(" "));
  } else {
    entries = nonEmpty;
  }

  return entries.map((entry) => {
    const marker = entry.match(MARKER_RE);
    const raw = stripReferenceNumbering(entry).replace(/\s+/g, " ").trim();
    return marker ? { raw, printedNumber: numberInMarker(marker[0]) } : { raw };
  }).filter((entry) => entry.raw.length >= 8);
}

export function splitReferences(text: string): string[] {
  return splitReferenceEntries(text).map((entry) => entry.raw);
}

/**
 * 提取 DOI。DOI 只取 ASCII 字符，粘在后面的全角括号、中文标点（〉》，。）自然被排除；
 * 排版软件换进去的 Unicode 连字符（U+2010、U+2011，Wiley 的 "10.2514/6.2009‐949"）先换回 "-"，软连字符删掉，
 * 否则 DOI 会在这里被截断；再去掉末尾标点（括号只在不配对时才去掉，因为有的 DOI 本身带括号）。
 */
export function extractDoi(s: string): string | undefined {
  const normalized = s.replace(/\u00ad/g, "").replace(/[\u2010\u2011]/g, "-");
  // 支持 SICI DOI 中的尖括号段（如 <509::AID-SMJ882>）以及 URL 百分号编码（如 10.1002%2Fasi.23561、%28SICI%29）
  const m = normalized.match(/\b(10\.\d{4,9}(?:\/|%2f)(?:[^\s"<>\u0080-\uFFFF]|<(?![/!?])[^\s"<>\u0080-\uFFFF]*[\d:;][^\s"<>\u0080-\uFFFF]*>|>(?=\S))+)/i);
  if (!m) return undefined;
  let doi = m[1].replace(/%([0-9a-f]{2})/gi, (full, hex: string) => {
    const code = parseInt(hex, 16);
    if (code >= 0x21 && code <= 0x7e && code !== 0x22 && code !== 0x25) return String.fromCharCode(code);
    return full;
  });
  for (;;) {
    const last = doi[doi.length - 1];
    if (".,;:]}>'".includes(last)) {
      if (last === ">") {
        const open = (doi.match(/</g) ?? []).length;
        const close = (doi.match(/>/g) ?? []).length;
        if (close <= open) break;
      }
      doi = doi.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const open = (doi.match(/\(/g) ?? []).length;
      const close = (doi.match(/\)/g) ?? []).length;
      if (close > open) {
        doi = doi.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return /^10\.\d{4,9}\/\S+$/.test(doi) ? doi.toLowerCase() : undefined;
}

export function extractArxivId(s: string): string | undefined {
  const m =
    s.match(/arxiv(?:\.org\/(?:abs|pdf)\/|\s*[:：]?\s*)(\d{4}\.\d{4,5})(?:v\d+)?/i) ??
    s.match(/10\.48550\/arxiv\.(\d{4}\.\d{4,5})/i);
  return m?.[1];
}

/** 提取出版年份。优先找带括号或位于逗号之间的年份，避免把页码、卷号或题名内括号年份当成出版年 */
export function extractYear(s: string, now = new Date()): number | undefined {
  const maxYear = now.getFullYear() + 1;
  const ok = (y: number) => y >= 1800 && y <= maxYear;
  // 去掉 URL 和 DOI，里面的数字容易误判；再拆开粘在字母后面的年份（Materials2024）
  const text = s
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\b10\.\d{4,9}(?:\/|%2f)\S+/gi, " ")
    .replace(/(\p{L})((?:18|19|20)\d{2})(?!\d)/gu, "$1 $2");
  const patterns = [
    /[(（]\s*((?:18|19|20)\d{2})[a-z]?\s*(?:,[^)）]{0,30})?[)）](?=\s*(?:[.。,，;；:]|$))/, // APA: (2019). · 物理: (2022).
    /[,，]\s*((?:18|19|20)\d{2})\s*[,，(（:：;；.。]/, // GB/T: 刊名, 2019, 41(3)
    /[(（]\s*((?:18|19|20)\d{2})[a-z]?\s*(?:,[^)）]{0,30})?[)）](?![\p{L}])/u, // 无标点 APA: Author (2019) Title（排除题名内 "(1999)的"）
    /\b((?:18|19|20)\d{2})[a-z]?\s*[.。]/, // 2019.
    /\b((?:18|19|20)\d{2})\b/,
  ];
  const findIn = (segment: string): number | undefined => {
    for (const re of patterns) {
      const m = segment.match(re);
      if (m && ok(Number(m[1]))) return Number(m[1]);
    }
    return undefined;
  };
  // GB/T 条目带 [J]/[M]/[C] 等类型标识时，出版年位于标识之后，优先在标识后查找，避免题名内 "(1999)" 盖过出版年
  const gbt = text.normalize("NFKC").match(GBT_MARKER_RE);
  if (gbt && gbt.index !== undefined) {
    const after = text
      .normalize("NFKC")
      .slice(gbt.index + gbt[0].length)
      .replace(ACCESS_DATE_RE, " ")
      .replace(/\[\s*(?:18|19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}\s*\]/g, " ");
    const afterYear = findIn(after);
    if (afterYear !== undefined) return afterYear;
  }
  return findIn(text);
}

const GBT_TYPE: Record<string, RefKind> = {
  J: "journal",
  M: "book",
  C: "conference",
  A: "conference",
  D: "thesis",
  S: "standard",
  P: "patent",
  R: "report",
  N: "newspaper",
  EB: "web",
  DB: "web",
  CP: "software",
  Z: "unknown",
};

const GBT_MARKER_RE = /\[\s*(J|M|C|A|D|S|P|R|N|EB|DB|CP|Z)\s*(?:\/\s*(?:OL|CD|MT|DK))?\s*\]/i;

/** 计算机等领域的主要会议：开放数据库收录很全，查不到才有参考意义 */
const MAJOR_VENUES =
  "CVPR|ICCV|ECCV|NeurIPS|NIPS|ICML|ICLR|AAAI|IJCAI|ACL|EMNLP|NAACL|COLING|KDD|SIGIR|SIGMOD|VLDB|ICDE|WWW|CHI|UIST|ICSE|FSE|OSDI|SOSP|NSDI|SIGCOMM|INFOCOM|ICRA|IROS|MICCAI|ISCA|MICRO|DAC";
// 只在 "in CVPR" "Proc. ACL" "NeurIPS 2017" 这类上下文里认缩写，避免把网址里的 www、医学里的 ACL 当成会议
export const MAJOR_VENUE_RE = new RegExp(
  `(?:\\b[Ii]n:?\\s+(?:[Pp]roc(?:eedings|\\.)?\\s+(?:of\\s+)?)?(?:the\\s+)?(?:\\d{4}\\s+)?(?:${MAJOR_VENUES})\\b)|(?:\\b(?:${MAJOR_VENUES})\\s*['’]?\\s*(?:\\d{2}|(?:19|20)\\d{2})\\b)|(?:\\((?:${MAJOR_VENUES})\\)\\s*,?\\s*(?:19|20)\\d{2})`,
);

const CONFERENCE_RE = /\b(?:in:?\s+)?proc(?:eedings|\.)|\bconference\b|\bsymposium\b|\bworkshop\b|\bcongress\b|会议|论文集/i;
// 名字里带 Proceedings 的期刊
const JOURNAL_PROCEEDINGS_RE =
  /proceedings of the (?:national academy|royal society|ieee\b(?!\s+(?:international|conference|symposium|workshop)))|proc\.?\s*natl\.?\s*acad|proc\.?\s*r\.?\s*soc|\bpnas\b/i;

/** 期刊论文常见的 "卷(期): 页" 写法，满足任意一种就按期刊论文处理 */
const JOURNAL_PATTERNS = [
  /\b\d{1,4}\s*\(\s*[\dA-Za-z][\dA-Za-z -]{0,9}\)\s*[,:]\s*[eEsS]?\d/, // APA / Springer：9(8), 1735 · 51(Suppl 1):S48
  /\b\d{1,4}\s*\(\s*\d{1,4}\s*\)\s*(?:\(\s*(?:18|19|20)\d{2}\s*\)\s*)?[eE]?\d{3,}/, // Elsevier：6 (8) (2012) 1449–58 · 277 (2021) 118830
  /\b(?:18|19|20)\d{2}\s*(?:[A-Z][a-z]{2}\s*\d{0,2}\s*)?;\s*(?:\d{1,4}|[IVXLC]{1,6})\b/, // Vancouver：2012;6(8):1449 · 2021;11 · 2021;VIII
  /\b\d{1,4}\s*,\s*[eE]?\d{1,7}(?:\s*[-–]\s*\d+)?\s*\(\s*(?:18|19|20)\d{2}\s*\)/, // 物理 / 化学：19, 3942 (2022)
  /[A-Za-z.]\s+\d{1,4}\s*(?:\([^)]{1,10}\))?\s*:\s*[eE]?\d{1,7}/, // Springer：J Manuf Process 27:37–62 · Cureus 17: e77202
  /\p{L}(?:18|19|20)\d{2}\s+(?:\d{1,4}|n\/a)\s+[eE]?\d{3,}/u, // Wiley 粘连写法：Electrochimica Acta2023 439 141730
  /\bvol\.?\s*\d+.*\b(?:pp?\.|no\.)\s*\d+/i, // IEEE：vol. 521, no. 7553, pp. 436-444
  /,\s*(?:18|19|20)\d{2}\s*,\s*\d{1,4}\s*(?:\(\s*\d{1,4}\s*\))?\s*:\s*\d/, // GB/T 无类型标识：刊名, 2017, 33(2): 10-17
  /,\s*\d{1,4}(?:\s*[-–]\s*\d{1,4})?\s*:\s*\d{1,5}\s*[-–]\s*\d/, // 中文：学报, 56: 297–307 · 新疆文物, 1–2: 105–121
  /\(\s*(?:18|19|20)\d{2}[a-z]?\s*\)\s*[.,].+,\s*(?:\d{1,4}|e\d{3,})\s*\.?\s*$/, // MDPI：(2022). 题名. Cells, 11. · Small, e2400278.
];

const THESIS_RE =
  /\b(?:ph\.?\s?d|m\.?\s?sc|msc|master'?s?|doctoral|bachelor'?s?|diploma|honou?rs)\.?\s+(?:thesis|dissertation)\b|\bdissertations?\b|\bthesis\b|学位论文|硕士论文|博士论文|硕士学位|博士学位/i;
const STANDARD_CODE_RE = /\b(?:ASTM|ISO|IEC|ANSI|DIN|JIS|BS|EN|GB\/T|GB\/Z|GB|IEEE Std|SAE)\s?[A-Z]?\s?\d{2,}/;
const STANDARD_WORD_RE = /\bstandard (?:test )?(?:methods?|specifications?|practices?|guides?)\b|\bstandard no\.|国家标准|行业标准/i;
const PATENT_RE = /\bpatent\b|专利|\b(?:US|CN|EP|WO|JP)\s?\d{6,}\s?[A-Z]?\d?\b/;
const LEGAL_RE =
  /\b(?:directive|regulation\s*\((?:eu|ec|eec)\)|regulation no\.?|act of \d{4}|official journal of the european|federal register|public law \d|code of federal regulations|statute|decree)\b|法律|法规|条例/i;
const SOFTWARE_RE =
  /\b(?:software|computer program|r package|python package|source code|zenodo)\b|\b(?:version|revision|release)\s+[a-z]?\.?\d+(?:\.\d+)*\b|\bv\d+\.\d+(?:\.\d+)?\b|\bgaussian\s+\d{2}\b|\bR[\s-]+Core[\s-]+Team\b|\bR Foundation for Statistical Computing\b|github\.com|r-project\.org/i;
// CRAN 参考手册的题名写法 "Package vegan." "Package ‘vegan’,"：包名小写开头，紧跟句号或逗号（区分大小写）
const SOFTWARE_NAME_RE = /\bPackage\s+['‘’"]?[a-z][\w.]*['’"]?\s*[.,;]|\bCRAN\b/;
const BOOK_RE =
  /\b(?:press|publishers?|publishing|verlag|isbn)\b|出版社|\bin:?\s.+\((?:eds?|hrsg)\.?\)|\((?:eds?)\.?\)|\bed(?:s|ition)?\.\s|\b\d+(?:st|nd|rd|th)\s+ed(?:ition|\.)|\/978-\d/i;
const WEB_RE =
  /\b(?:retrieved|accessed|available (?:online|at|from)|last (?:accessed|visited)|online:)\b|\[www document\]|\burl\s*[:〈<(]|访问日期|引用日期/i;
const REPORT_RE =
  /\b(?:report|white paper|working paper|technical note|policy brief|fact sheet|briefing paper|discussion paper|guidelines?|yearbook)\b|报告|年鉴|白皮书/i;
// 德语等外文的报告用词、政府机构，以及 "Bull. No. 46" 这类报告编号
const REPORT_EXTRA_RE =
  /\b(?:berichte?|forschungsbericht|arbeitsbericht|abschlussbericht|schriftenreihe|gutachten|bundesanstalt|bundesamt|bundesministerium|umweltbundesamt|rapport|informe)\b|\b(?:bull(?:etin)?|rep(?:ort)?|tech(?:nical)?\.?\s*rep(?:ort)?)\.?\s*no\.?\s*\d/i;
// 引文末尾的发布机构是国际组织或政府机构（"..., FAO." "World Bank, 2019."），通常是报告
const ORG_PUBLISHER_RE =
  /(?:^|[,.;:]\s*)(?:FAO|WHO|UNESCO|UNICEF|UNDP|UNEP|UNHCR|UNFPA|UN-Habitat|OECD|IMF|IPCC|IEA|IRENA|ILO|WTO|USDA|USGS|EPA|NOAA|CDC|NIH|NICE|Eurostat|World Bank|European Commission|United Nations|Food and Agriculture Organi[sz]ation(?: of the United Nations)?|World Health Organi[sz]ation)\b[^.]{0,40}\.?\s*$/;
// 在会议上宣读、展示但没有正式出版的报告或海报
const PRESENTATION_RE =
  /\b(?:paper|poster|talk|oral presentation|keynote|abstract)\s+presented\s+(?:at|to)\b|\bpresented\s+at\b|\bposter\s+(?:session|presentation)\b|会议报告|会议海报/i;
// 出版社名紧跟分号、冒号或逗号（ACS："Indoles; Elsevier, 1996"；Vancouver 章节："... Degeneration: Springer; 2008"）
const PUBLISHER_RE =
  /\b(?:Springer(?:-Verlag)?|Elsevier|Wiley(?:-VCH|-Blackwell|-Interscience)?|John Wiley|Routledge|SAGE|Taylor (?:&|and) Francis|Chapman (?:&|and) Hall(?:\/CRC)?|CRC|Pergamon|Butterworth(?:-Heinemann)?|Birkh[aä]user|De Gruyter|Palgrave(?: Macmillan)?|Macmillan|World Scientific|Humana|Thieme|Karger|Mosby|Saunders|Lippincott|McGraw[- ]Hill|Pearson|Prentice[- ]Hall|Addison[- ]Wesley|Marcel Dekker|Kluwer|Nova Science|IGI Global|Woodhead)\b\s*(?:[;:,]|\.?\s*$)/;
// 机构作者：开头就是部委、机构、协会这类名称；或是全大写的机构缩写，后面紧跟年份或句号（"IHO (2000)." "IMO (2006)." "WHO. Global ..."）。
// 个人姓氏全大写时后面跟的是名的缩写（"LECUN Y," "SILVA, J."），不会被当成机构
const ORG_AUTHOR_RE =
  /^(?:the\s+)?(?:[A-Z][\w&'’.-]*\s+){0,4}(?:Organi[sz]ation|Department|Ministry|Office|Agency|Bureau|Council|Commission|Parliament|Institute|Centers?|Centres?|Association|Foundation|Society|Administration|Authority|Board|Committee|Union|Bank|Fund|Programme|Program|Service)\b|^[A-Z]{2,6}(?:\s*\(\s*(?:18|19|20)\d{2}[a-z]?\s*\)|\.\s+(?:(?:18|19|20)\d{2}\b|\p{Lu}))/u;
// 档案、手稿：叶码（"fol. 3r" "ff. 12v"）、带图书馆或档案馆名称的馆藏号（"Nationalbibliothek … Cod. 11158" "British Library MS 123"），
// 以及未发表的手稿（APA 的 "Unpublished manuscript" "Manuscript in preparation" "Manuscript submitted for publication"）
const ARCHIVE_RE =
  /\bf(?:ol)?s?\.\s*\d+\s*[rv]\b|\bff\.\s*\d+\s*[rv]\b|\b(?:unpublished\s+manuscript|manuscript\s+(?:in\s+preparation|submitted)|handschrift|nachlass)\b/i;
const SHELFMARK_RE = /\b(?:Cod(?:ex)?|MSS?|Ms)\.?\s+(?:\p{Lu}[\p{L}]*\.\s*){0,3}\d+/u;
const LIBRARY_RE = /bibliothek|librar(?:y|ies)|biblioth[eè]que|biblioteca|archiv|archives?\b|staatsarchiv|record office/i;
// 访问日期（"Accessed on 31 August, 2023" "[cited 2023 Aug 31]"）里的年份不是卷号
const ACCESS_DATE_RE = /\b(?:accessed|retrieved|last\s+(?:accessed|visited|viewed))\b[^.;]{0,40}?\b(?:18|19|20)\d{2}\b|\[cited\b[^\]]{0,30}\]/gi;

/** 署名是机构名称（"World Health Organization. 1978. ..."），而不是个人 */
export function organizationAuthor(s: string): boolean {
  return ORG_AUTHOR_RE.test(stripFootnoteMarker(s.normalize("NFKC").trim()));
}

/** 机构或网站自己发布的内容：开头的署名和末尾的发布者是同一个名称（"D&D Beyond.2022.“…”D&D Beyond."） */
function selfPublished(t: string): boolean {
  const head = t.match(/^([^.,;:(\d]{3,60}?)\s*[.,(]/)?.[1].trim().toLowerCase();
  const tail = t.match(/[.”"]\s*([^.,;:”"\d]{3,60}?)\s*\.?\s*$/)?.[1].trim().toLowerCase();
  return !!head && head === tail;
}

const PREPRINT_RE = /arxiv|preprint|预印本|ssrn|biorxiv|medrxiv|chemrxiv|research square|techrxiv|\b10\.1101\/|\b10\.48550\/arxiv\./i;

/** 文献类型：GB/T 7714 类型标识优先，其次看"卷(期): 页"这类期刊特征，最后看关键词 */
export function detectKind(s: string): RefKind {
  const t = s.normalize("NFKC");
  const m = t.match(GBT_MARKER_RE);
  if (m) {
    const code = m[1].toUpperCase();
    // 只有 [J]/[EB]/[Z] 标识之后的出处段本身是预印本平台（如 "[J]. arXiv preprint arXiv:1706.03762"）才按预印本处理；
    // 题名中含 "arXiv"/"预印本" 但发表在正式期刊/会议/图书的，保留显式 GB/T 类型标识
    if ((code === "J" || code === "EB" || code === "Z") && m.index !== undefined) {
      const afterMarker = t.slice(m.index + m[0].length);
      if (PREPRINT_RE.test(afterMarker)) return "preprint";
    }
    return GBT_TYPE[code] ?? "unknown";
  }
  if (PREPRINT_RE.test(t)) return "preprint";
  if (THESIS_RE.test(t)) return "thesis";
  if (PRESENTATION_RE.test(t) && !/\bproc(?:eedings|\.)/i.test(t)) return "presentation";
  // 机构发布的会议宣言、决议（"World Health Organization. 1978. Declaration of Alma Ata: International Conference on ..."）
  // 不是会议论文：机构署名、又没有 "In:" "Proceedings" 这类收录信息时，不按会议论文处理
  const institutional = ORG_AUTHOR_RE.test(t) && !/\bproc(?:eedings|\.)|\bin:\s/i.test(t);
  if ((CONFERENCE_RE.test(t) && !JOURNAL_PROCEEDINGS_RE.test(t) && !institutional) || MAJOR_VENUE_RE.test(t)) return "conference";
  // 期刊特征只在去掉普通网址和访问日期后找：新闻网页末尾的 "Accessed on 31 August, 2023." 会被当成 "刊名, 卷号."
  const core = t.replace(/https?:\/\/(?!(?:dx\.)?doi\.org\/)\S+/gi, " ").replace(ACCESS_DATE_RE, " ");
  if (JOURNAL_PATTERNS.some((re) => re.test(core))) return "journal";
  if (ARCHIVE_RE.test(t) || (SHELFMARK_RE.test(t) && LIBRARY_RE.test(t))) return "archive";
  if (STANDARD_CODE_RE.test(t) || STANDARD_WORD_RE.test(t)) return "standard";
  if (PATENT_RE.test(t)) return "patent";
  if (LEGAL_RE.test(t)) return "legal";
  if (SOFTWARE_RE.test(t) || SOFTWARE_NAME_RE.test(t)) return "software";
  if (BOOK_RE.test(t) || PUBLISHER_RE.test(t)) return "book";
  if (WEB_RE.test(t)) return "web";
  if (REPORT_RE.test(t) || REPORT_EXTRA_RE.test(t) || ORG_AUTHOR_RE.test(t) || ORG_PUBLISHER_RE.test(t)) return "report";
  if (selfPublished(t)) return "web";
  // 只有普通网址、没有 DOI，多半是网页
  const urls = t.replace(/https?:\/\/(?:dx\.)?doi\.org\/\S+/gi, " ");
  if (/https?:\/\/|www\.\w/i.test(urls) && !/\b10\.\d{4,9}\//.test(t)) return "web";
  return "unknown";
}

// ---------- 作者段 ----------

const PARTICLE = "(?:(?:[Vv]an|[Vv]on|[Dd]e|[Dd]el|[Dd]ella|[Dd]er|[Dd]en|[Dd]a|[Dd]i|[Dd]u|[Dd]os|[Dd]as|[Ll]a|[Ll]e|[Tt]en|[Tt]er|[Bb]in|[Aa]l|[Ee]l)\\s+)*";
const SURNAME = "\\p{Lu}[\\p{L}'’\\-]+(?:\\s+\\p{Lu}[\\p{L}'’\\-]+){0,2}";
const INITIAL = "\\p{Lu}\\.?\\s?-?\\s?";
const VANCOUVER_NAME = `${PARTICLE}${SURNAME}\\s+\\p{Lu}{1,4}(?:-\\p{Lu})?`;
const INITIAL_FIRST_NAME = `(?:\\p{Lu}\\.\\s?-?\\s?){1,4}${PARTICLE}${SURNAME}`;
const CJK_NAME = "[\\p{Script=Han}]{1,2}\\s?[\\p{Script=Han}]{1,3}";
const INITIAL_FIRST_NAME_RE = new RegExp(`^${INITIAL_FIRST_NAME}$`, "u");
const CORPORATE_ABBR_PREFIX_RE = /^(?:U\.S\.A?\.|U\.K\.|E\.U\.|U\.N\.)(?=\s|$)/i;
// 句点后面不算题名结束的缩写：称谓（Dr. Jekyll）、No.、Vol.、vs.、国别/机构缩写（U.S.、U.K.、E.U.）等
const TITLE_ABBREVIATION_RE = /(?:^|[\s(\[])(?:Dr|Mr|Mrs|Ms|Mx|Prof|St|Sr|Jr|Mt|vs|cf|No|Nos|Vol|Vols|Fig|Figs|Eq|Eqs|Ch|Sec|Pt|ca|approx|U\.S|U\.K|E\.U|U\.N|e\.g|i\.e)$/i;
const NAME_PATTERNS = [
  new RegExp(`^${VANCOUVER_NAME}$`, "u"), // Vancouver / GB/T：Belzer C · de Vos WM · Richard J-C · LECUN Y
  INITIAL_FIRST_NAME_RE, // 名缩写在前：A. Meftahi · D.D. Fang · C.-R. Cho
  new RegExp(`^${PARTICLE}${SURNAME},\\s*(?:${INITIAL}){1,4}$`, "u"), // APA / Springer：Ostolaza, M. · Spierings, A.B.L.G.
  new RegExp(`^${CJK_NAME}$`, "u"), // 中文：宫鹏 · 王 韦韦
];
const ET_AL_RE = /^(?:et\s+al\.?|等人?)$/i;
const ELLIPSIS_RE = /^(?:\.{3}|\.\s+\.\s+\.|…)$/;
const LEADING_ELLIPSIS_RE = /^\s*(?:\.{3}|\.\s+\.\s+\.|…)(?:\s+|(?=&)|$)/;
const LEADING_CONJ_RE = /^\s*(?:and\s+|&\s*(?=\S))/i;
const INITIALS_ONLY_RE = new RegExp(`^(?:${INITIAL}){1,4}$`, "u");
const SURNAME_ONLY_RE = new RegExp(`^${PARTICLE}${SURNAME}$`, "u");
// " R. J. Indoles" / " Z. A survey..." / " G. mRNA..." / " G. (Re)thinking..."：带点缩写后紧跟题名起点，排除作者连接词
const INITIALS_THEN_TITLE_RE =
  /^\s*(?:\p{Lu}\.(?:\s?-?\s?\p{Lu}\.){0,3})(?=(?:\s+(?!(?:and|et\s+al\.?)\b|(?:van|von|de|del|della|der|den|da|di|du|dos|das|la|le)\s+\p{Lu})(?:\p{Lu}(?!\.)|\p{Ll}(?!\.)|["“(\d])|\s*\p{Script=Han}))/u;
// 最后一位作者后面紧跟 ". 题名" 或 "。题名"（Vancouver / GB/T / 中文）
const LAST_NAME_THEN_TITLE_RE = new RegExp(`^(${VANCOUVER_NAME}|${CJK_NAME}|et\\s+al|等人?)[.．。]\\s*\\S`, "u");
// 名缩写在前（如 "I. Polosukhin. Attention is all you need[C]."、"E. I. Wilder. Title."），仅当后续确为题名而非期刊缩写（如 "J. Nanostruct. Chem. 8"）时才切分
const INITIAL_FIRST_THEN_TITLE_RE = new RegExp(`^(${INITIAL_FIRST_NAME})[.．。]\\s*\\S`, "u");
// 片段以姓名开头，后面却不是 ". 题名"（"Counterfeit X | 2015"、"J. Nanostruct. Chem."）：作者段在哪结束说不清
const NAME_PREFIX_RE = new RegExp(
  `^(?:${VANCOUVER_NAME}|${INITIAL_FIRST_NAME}|${CJK_NAME})(?![\\p{L}])`,
  "u",
);

function isName(seg: string): boolean {
  const s = seg.replace(/\s+et\s+al\.?$/i, "").trim();
  if (CORPORATE_ABBR_PREFIX_RE.test(s)) return false;
  if (INITIAL_FIRST_NAME_RE.test(s) && (ORG_AUTHOR_RE.test(s) || TITLE_ABBREVIATION_RE.test(s))) return false;
  return ET_AL_RE.test(s) || ELLIPSIS_RE.test(s) || NAME_PATTERNS.some((re) => re.test(s));
}

/** 按逗号、分号、and、& 切分，并把 APA 的 "Surname" + "I." 拼回一段 */
function nameSegments(text: string): string[] {
  const parts = text
    .split(/\s*(?:[,;，、]|\s&\s)\s*|\s+and\s+/)
    .map((p) => {
      const trimmed = p.trim();
      if (!trimmed || ELLIPSIS_RE.test(trimmed)) return trimmed;
      return trimmed.replace(LEADING_ELLIPSIS_RE, "").replace(LEADING_CONJ_RE, "").trim();
    })
    .filter(Boolean);
  const merged: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const next = parts[i + 1];
    if (next && INITIALS_ONLY_RE.test(next) && SURNAME_ONLY_RE.test(parts[i]) && !INITIALS_ONLY_RE.test(parts[i])) {
      merged.push(`${parts[i]}, ${next}`);
      i++;
    } else {
      merged.push(parts[i]);
    }
  }
  return merged;
}

function isAuthorList(text: string): boolean {
  const segs = nameSegments(text.replace(/[.:\s]+$/, ""));
  return segs.length > 0 && segs.every(isName) && segs.some((s) => !ET_AL_RE.test(s) && !ELLIPSIS_RE.test(s));
}

/**
 * 作者段大多是姓名：个别片段是单名作者或复姓（Elsevier 写法的 "Tejwani, A., Tikeshwari, Kanti Deb, M."），
 * 对不上姓名格式时仍算作者段。不像姓名的片段只能是一两个大写开头的词，不能带数字，也不能多
 */
function mostlyNames(text: string): boolean {
  const segs = nameSegments(text.replace(/[.:\s]+$/, ""));
  if (segs.length < 3) return false;
  const odd = segs.filter((s) => !isName(s) && !INITIALS_ONLY_RE.test(s));
  return odd.length <= Math.max(1, Math.floor(segs.length / 4))
    && odd.every((s) => /^\p{Lu}[\p{L}'’-]*(?:\s\p{Lu}[\p{L}'’-]*)?$/u.test(s));
}

interface Span {
  text: string;
  /** 作者段在原文中的结束位置 */
  end: number;
}

/** 从开头逐段累加姓名，遇到第一个不像姓名的片段就停（它通常是题名或刊名） */
function leadingNames(t: string): Span | undefined {
  if (CORPORATE_ABBR_PREFIX_RE.test(t)) return undefined;
  const segs = [...t.matchAll(/[^,;，、]+/g)].map((m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
  let end = -1;
  let real = 0;
  let afterEllipsis = false;
  for (let i = 0; i < segs.length && i < 160; i++) {
    const rawSeg = segs[i].text.trim();
    // 作者之间多出来的空逗号（"Wang X, , Zhang C, and Bao N."）不是作者段的结束
    if (!rawSeg) continue;
    if (ELLIPSIS_RE.test(rawSeg)) {
      if (real === 0) return undefined;
      end = segs[i].end;
      afterEllipsis = true;
      continue;
    }
    const ellipsisPrefix = LEADING_ELLIPSIS_RE.exec(segs[i].text);
    if (ellipsisPrefix && real === 0) return undefined;
    const restAfterEllipsis = ellipsisPrefix ? segs[i].text.slice(ellipsisPrefix[0].length) : segs[i].text;
    const hadEllipsis = Boolean(ellipsisPrefix) || afterEllipsis;
    const hadConj = LEADING_CONJ_RE.test(restAfterEllipsis);
    const seg = restAfterEllipsis.replace(LEADING_CONJ_RE, "").trim();
    if (!seg) {
      if (ellipsisPrefix) {
        end = segs[i].end;
        afterEllipsis = true;
      }
      continue;
    }
    afterEllipsis = false;
    if (CORPORATE_ABBR_PREFIX_RE.test(seg)) return undefined;
    const next = segs[i + 1]?.text.trim();
    // APA 的 "Surname, I." 被逗号拆成了两段
    if (next && SURNAME_ONLY_RE.test(seg) && INITIALS_ONLY_RE.test(next)) {
      end = segs[i + 1].end;
      real++;
      i++;
      continue;
    }
    // ACS："Sundberg, R. J. Indoles; Elsevier"：缩写后面直接接题名，作者段到缩写为止
    if (next && SURNAME_ONLY_RE.test(seg)) {
      const acs = segs[i + 1].text.match(INITIALS_THEN_TITLE_RE);
      if (acs) {
        end = segs[i + 1].start + acs[0].length;
        real++;
        break;
      }
      // 紧跟的片段以带点缩写开头（疑似 "Surname, I." 续接作者）却未能确认题名边界：绝不截断丢掉该合著者
      if (/^\p{Lu}\./u.test(next)) return undefined;
    }
    if (isName(seg)) {
      end = segs[i].end;
      if (!ET_AL_RE.test(seg) && !ELLIPSIS_RE.test(seg)) real++;
      continue;
    }
    const tail = seg.match(LAST_NAME_THEN_TITLE_RE);
    if (tail && !CORPORATE_ABBR_PREFIX_RE.test(tail[1])) {
      end = segs[i].start + segs[i].text.indexOf(tail[1]) + tail[1].length;
      if (!ET_AL_RE.test(tail[1])) real++;
    } else {
      const initTail = seg.match(INITIAL_FIRST_THEN_TITLE_RE);
      const initEnd = initTail ? segs[i].start + segs[i].text.indexOf(initTail[1]) + initTail[1].length : -1;
      const afterInit = initEnd > 0 ? t.slice(initEnd).replace(/^[.．。]\s*/, "") : "";
      if (
        initTail
        && !CORPORATE_ABBR_PREFIX_RE.test(initTail[1])
        && !TITLE_ABBREVIATION_RE.test(initTail[1])
        && !ORG_AUTHOR_RE.test(initTail[1])
        && hasTitleAfterAuthor(afterInit)
      ) {
        end = initEnd;
        real++;
      } else if (NAME_PREFIX_RE.test(seg) || (real > 0 && (hadConj || hadEllipsis))) {
        // 宁可不给作者段（比对时退回整条原文），也不能截掉后面的作者，否则查不出编造的合著者
        return undefined;
      }
    }
    break;
  }
  return real > 0 && end > 0 && !afterEllipsis ? { text: t.slice(0, end).trim(), end } : undefined;
}

function authorSpan(t: string): Span | undefined {
  // APA：作者段到 "(年份)" 之前
  const apa = t.match(/^(.{2,400}?)\s*\(\s*(?:18|19|20)\d{2}[a-z]?(?:\s*,[^)]{0,30})?\s*\)/);
  if (apa && isAuthorList(apa[1])) return { text: apa[1], end: apa[1].length };
  // IEEE：作者段到引号之前
  const ieee = t.match(/^(.{2,400}?),?\s*[“"]/);
  if (ieee && isAuthorList(ieee[1])) return { text: ieee[1], end: ieee[1].length };
  // Springer：作者段以 "M.:" 这样的冒号结束
  const colon = t.match(/^(.{2,400}?\.)\s*:\s/);
  if (colon && isAuthorList(colon[1])) return { text: colon[1], end: colon[1].length };
  // Elsevier / Harvard："Surname, I., Surname, I., 2024. Title. Journal"：作者段到 ", 年份." 之前（视频示例 B004 的单名作者）
  const harvard = t.match(/^(.{2,400}?),\s*(?:18|19|20)\d{2}[a-z]?[.．。]\s+\S/);
  if (harvard && mostlyNames(harvard[1])) return { text: harvard[1], end: harvard[1].length };
  return leadingNames(t);
}

/**
 * 取出作者段。只在能确认边界时返回，宁可返回 undefined 让比对退回整条原文，
 * 也不能把题名、刊名混进作者段（否则会把真实文献误判成"作者不符"）。
 */
export function guessAuthors(s: string): string | undefined {
  const span = authorSpan(stripFootnoteMarker(s.normalize("NFKC").trim()));
  return span?.text.replace(/[,.:;。\s]+$/, "").trim() || undefined;
}

/** 条目开头粘着的上标脚注字母（"aSundberg, R. J."）：一个小写字母紧贴大写开头的姓 */
export function stripFootnoteMarker(s: string): string {
  return s.replace(/^[a-z](?=\p{Lu}\p{Ll}{2,}[,\s])/u, "");
}

// ---------- 题名、期刊 ----------

/**
 * 题名里单个大写字母后的句点是缩写，不是题名结束：物种名 "E. coli"（后面接小写词），
 * 植物命名人 "Pinus radiata, D. Don final harvest"（学名之后，后面接姓氏和小写词）
 */
function initialInTitle(before: string, after: string): boolean {
  if (!/(?:^|[\s(])\p{Lu}$/u.test(before)) return false;
  return /^\s+(?!doi\b)\p{Ll}/u.test(after)
    || (/\b\p{Lu}\p{Ll}+\s+\p{Ll}{3,},?\s+\p{Lu}$/u.test(before) && /^\s+\p{Lu}\p{Ll}+\s+\p{Ll}/u.test(after));
}

/**
 * 从开头取到题名结束：全角中文句号“。”直接切分（中文排版不留空格），西文 . ? ! 需要后面跟着空白（或文末），至少 min 个字符。
 * 跳过缩写后的句点，以及 "high temperature: 2. Experimental" "Part II. Methods" 这类分部编号。
 */
function untilTitleEnd(s: string, min: number, max = 400): string | undefined {
  const end = /。|[.?!．](?=\s|$)|[.?!](?=\p{Script=Han})/gu;
  for (let m = end.exec(s); m; m = end.exec(s)) {
    if (m.index < min) continue;
    if (m.index > max) return undefined;
    const before = s.slice(0, m.index);
    if (m[0] === "." && (TITLE_ABBREVIATION_RE.test(before) || /[:：]\s*(?:\d{1,2}|[IVX]{1,4})$/.test(before) || /\bpart\s+(?:\d{1,2}|[IVX]{1,4})$/i.test(before)
      || initialInTitle(before, s.slice(m.index + 1)))) continue;
    return before;
  }
  return undefined;
}

/** 排除纯卷期页码、裸年份开头或 DOI（保留 "3D Gaussian Splatting"、"5G wireless..."、"2019-nCoV..." 等数字开头题名） */
function looksLikeNonTitleNumericStart(s: string): boolean {
  return /^\d+(?:\s*[,.:;()–-]\s*\d+|\s*$)/.test(s)
    || /^(?:18|19|20)\d{2}\b(?![-–]\p{L})/u.test(s)
    || /^10\.\d{4,9}\//.test(s);
}

/**
 * 题名候选的基本检查：有足够的文字，不能是 "19, 3942 (2022)" 这种刊名卷页，也不能是网址；
 * 只由一两个字母的碎片组成的（"Journal Pre-proof" 水印的残字 "l P re of"）不是题名
 */
function plausibleTitle(x: string): boolean {
  const s = x.trim();
  if (looksLikeNonTitleNumericStart(s)) return false;
  if (/\(\s*(?:18|19|20)\d{2}\s*\)|\b\d{1,4}\s*,\s*\d+\s*$/.test(s)) return false;
  if (/^(?:https?:\/\/|www\.)/i.test(s)) return false;
  const words = s.match(/\p{L}{2,}/gu) ?? [];
  const han = s.match(/\p{Script=Han}/gu)?.length ?? 0;
  return (words.length >= 3 && words.some((w) => w.length >= 3)) || han >= 6;
}

/** 启发式猜题名。猜不准没关系，后面的匹配主要拿数据库题名去原文里找 */
export function guessTitle(s: string): string | undefined {
  // 中文期刊的英文译名常带 "(in Chinese)" 后缀，不属于题名；
  // Elsevier 写法 "题名, in: 会议名 / 书名, 2021." 里 ", in:" 之后是收录它的会议或图书
  return rawTitle(s)?.split(/,\s+in:\s/i)[0].replace(/\s*\(in chinese\)\s*$/i, "").trim() || undefined;
}

/** 判断 "I. Polosukhin. ..." 之后确实接题名，而非缩写刊名续段（如 "J. Nanostruct. Chem. 8, 311 (2018)"） */
function hasTitleAfterAuthor(afterDot: string): boolean {
  if (!afterDot) return false;
  const gbt = afterDot.match(GBT_MARKER_RE);
  if (gbt && gbt.index !== undefined && gbt.index >= 4) {
    const before = afterDot.slice(0, gbt.index).trim();
    if (before.length >= 4 && !looksLikeNonTitleNumericStart(before)) return true;
  }
  const title = untilTitleEnd(afterDot, 6);
  return !!title && plausibleTitle(title);
}

function rawTitle(s: string): string | undefined {
  const t = s.normalize("NFKC").trim();
  const span = authorSpan(t);
  // GB/T 7714：作者. 题名[J]. 刊名, 年, 卷(期): 页码.（支持全角句号“。”以及带缩写点的西文作者段）
  const gbtMarker = t.match(GBT_MARKER_RE);
  if (gbtMarker && gbtMarker.index !== undefined && gbtMarker.index >= 4) {
    const beforeMarker = t.slice(0, gbtMarker.index);
    if (span && span.end < gbtMarker.index) {
      const title = beforeMarker
        .slice(span.end)
        .replace(/^[\s.,:;．，。]+/, "")
        .replace(/^(?:et\s+al|等人?)[.．。,]?\s*/i, "")
        .replace(/^(?:\(\s*(?:18|19|20)\d{2}[a-z]?(?:\s*,[^)]{0,30})?\s*\)|(?:18|19|20)\d{2}[a-z]?)\s*[.．。,，]?\s*/, "")
        .trim();
      if (title.length >= 4) return title;
    }
    const sepRe = /[.．。]\s*/g;
    for (let m = sepRe.exec(beforeMarker); m; m = sepRe.exec(beforeMarker)) {
      const head = beforeMarker.slice(0, m.index);
      const tail = beforeMarker.slice(m.index + m[0].length).trim();
      if (!head || tail.length < 4) continue;
      if (m[0][0] === "." && (/^[,，]/.test(tail) || /(?:^|[\s,(&])\p{Lu}$/u.test(head) || TITLE_ABBREVIATION_RE.test(head))) {
        continue;
      }
      return tail;
    }
  }
  // APA：Author, A. (2019). Title. Journal...（兼容中文全角括号与句号“（2022）。”）
  const apaYear = t.match(/\(\s*(?:18|19|20)\d{2}[a-z]?(?:\s*,[^)]{0,30})?\s*\)\s*[.,。．]?\s*/);
  const apa = apaYear ? untilTitleEnd(t.slice(apaYear.index! + apaYear[0].length), 1, 2000) : undefined;
  if (apa && (apa.length >= 8 || /\p{Script=Han}{6}/u.test(apa)) && plausibleTitle(apa)) return apa.trim();
  // IEEE / MLA：题名在引号里（引号前须为字段边界，且无内标点的引号后不能直接续接小写题名正文）
  const quoted = t.match(/(?:^|[,.;:：)）]\s*|\b(?:18|19|20)\d{2}[a-z]?\s+)[“"](.{8,}?)([,.?!]?)[”"]/u);
  if (quoted) {
    const afterQuote = t.slice(quoted.index! + quoted[0].length);
    const midSentence = !quoted[2] && /^\s+(?!in(?::|\s)|vol\.|no\.|pp?\.)\p{Ll}/u.test(afterQuote);
    if (!midSentence) return quoted[1].trim();
  }
  // Vancouver / Springer / 物理期刊 / 中文无类型标识：作者段之后到下一个句号
  if (span) {
    const rest = t.slice(span.end).replace(/^[\s.,:;．，。]+/, "").replace(/^(?:et\s+al|等人?)[.．。,]?\s*/i, "")
      .replace(/^(?:18|19|20)\d{2}[.．。]\s*/, "");
    let title = untilTitleEnd(rest, 6);
    // GB/T 类型标识 [J] [M] 也是题名的结束
    const marker = rest.search(/\s*\[[A-Z]{1,2}(?:\/[A-Z]{2})?\]/);
    if (marker >= 6 && marker <= 400 && (title === undefined || marker < title.length)) title = rest.slice(0, marker);
    // ACS："Density Estimation ...; Chapman & Hall/CRC: 1986"，分号后面是出版社；"In 书名; ..." 是所在的书，不是本文题名；
    // Vancouver 的软件、网页："Maps: Draw Geographical Maps; 2022."。分号后面紧跟小写字母时是题名里的标点
    // （"oral squamous cell carcinoma; a preliminary report"，B014），不在这里截断
    title = title?.split(/;\s(?!\p{Ll})/u)[0].replace(/^\(?eds?\.?\)?\s+/i, "");
    if (title && /^in:?\s/i.test(title)) title = undefined;
    if (title && plausibleTitle(title)) return title.trim();
  }
  return undefined;
}

const BIBLIO_ABBREVIATION_RE = /^(?:no|nos|vol|vols|pp?|art|ed|eds|suppl|iss|issue|ch|chap)$/i;
const JOURNAL_WORD_RE = /\b(?:journal|review|letters|annals|transactions|bulletin|quarterly|magazine|acta)\b/i;

/** 启发式猜期刊名：GB/T 取 [J]. 之后到逗号；其他格式取题名之后到卷号前 */
export function guessVenue(s: string, titleGuess?: string): string | undefined {
  const t = s.normalize("NFKC");
  const gbt = t.match(/\[J(?:\/OL)?\]\s*[.．。]\s*([^,，.．。\d]{2,}?)\s*[,，]/i);
  if (gbt) return gbt[1].trim();
  if (titleGuess) {
    const at = t.indexOf(titleGuess);
    if (at >= 0) {
      const rest = t
        .slice(at + titleGuess.length)
        .replace(/^\s*\(in chinese\)/i, "")
        .replace(/^\s*\[[A-Z]{1,2}(?:\/[A-Z]{2})?\]/i, "")
        .replace(/^\s*[,.;:?!”"．。]+\s*/, "");
      if (/^(in:?\s|proceedings|proc\.|https?:)/i.test(rest)) return undefined;
      const m = rest.match(/^([^,，(\d]{2,}?)\s*(?:[,，]|\(|\d)/);
      // "no. 2012" "vol. 3" 这类书目缩写不是刊名
      if (m) return m[1].replace(/[.\s]+$/, "").trim().replace(BIBLIO_ABBREVIATION_RE, "") || undefined;
      // 刊名在引文末尾、后面没有卷期页码（"... Songliao Basin. Earth Sci. Front." "... Journal of Artificial Intelligence Research."）；
      // 要求中间有 "Sci. " 这样的缩写词或 Journal、Review 这类刊名用词，避免把末尾的出版社名（Springer Nature）、机构名当成刊名
      const tail = rest.match(/^(\p{Lu}[^,，()\d\[\]]{1,80}?)[.。．\s]*$/u)?.[1].trim();
      if (tail && (/\b\p{Lu}\p{Ll}{0,8}\.\s/u.test(tail) || JOURNAL_WORD_RE.test(tail))) return tail;
    }
  }
  return undefined;
}

export function parseReference(raw: string, index: number, printedNumber?: number): ParsedRef {
  const doi = extractDoi(raw);
  const arxivId = extractArxivId(raw);
  const kind = detectKind(raw);
  const titleGuess = guessTitle(raw);
  const zh = cjkRatio(raw) > 0.15 || /\p{Script=Han}{4,}/u.test(raw) || /\(in chinese\)/i.test(raw);
  return {
    index,
    ...(printedNumber !== undefined && { printedNumber }),
    raw,
    doi: doi ?? (arxivId ? `10.48550/arxiv.${arxivId}` : undefined),
    arxivId,
    year: extractYear(raw),
    titleGuess,
    authorsGuess: guessAuthors(raw),
    venueGuess: kind === "journal" || kind === "unknown" ? guessVenue(raw, titleGuess) : undefined,
    kind,
    lang: zh ? "zh" : "en",
  };
}

export function parseReferenceList(text: string): ParsedRef[] {
  return splitReferenceEntries(text).map(({ raw, printedNumber }, i) => parseReference(raw, i + 1, printedNumber));
}

/**
 * 只有一个名称、没有作者、年份和 DOI 的条目（"Nutrition landscape information system (NLiS)"）：
 * 相近的候选和查不到都说明不了什么，核验引擎直接判无法核验，AI 辅助解析也不发送这类条目。
 */
export function nameOnly(ref: ParsedRef): boolean {
  return !ref.year && !ref.authorsGuess && !ref.doi && tokenCount(ref.raw) <= 8;
}

/**
 * 看起来不是参考文献，而是一段正文（把论文段落粘进了参考文献框）：没有年份、DOI、arXiv 编号、网址和 [J] 这类类型标识，
 * 而且像连贯的句子——中文带句号“。”，或英文有两句以上、每句十个以上小写词。只用来提醒和改写结论，不阻止核查
 */
export function notReference(ref: ParsedRef): boolean {
  if (ref.year || ref.doi || ref.arxivId || /https?:\/\/|www\./i.test(ref.raw) || GBT_MARKER_RE.test(ref.raw)) return false;
  if (/。/.test(ref.raw)) return true;
  const longSentences = ref.raw.split(/[.!?]\s+/).filter((s) => (s.match(/\b\p{Ll}{2,}\b/gu)?.length ?? 0) >= 10);
  return longSentences.length >= 2;
}
