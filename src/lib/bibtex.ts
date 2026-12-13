// 导出 BibTeX：只导出数据库确认是同一篇的条目，字段全部取自数据库记录（和规范参考文献同一套规则），
// 没确认的条目不导出，只在文件开头的注释里列出序号和原因，不替用户猜。导入 Zotero、EndNote、JabRef 或 LaTeX 用。
import { localDate } from "./report-html";
import { rewritableRecord } from "./report";
import { printedReferenceNumber } from "./verify/extract";
import type { Author, ParsedRef, RefResult, WorkRecord } from "./verify/types";

const isCjk = (s: string) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(s);

const SPECIAL: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "&": "\\&",
  "%": "\\%",
  "$": "\\$",
  "#": "\\#",
  "_": "\\_",
  "^": "\\textasciicircum{}",
  "~": "\\textasciitilde{}",
};

/** BibTeX 的特殊字符：先去掉花括号（防注入与排版残留），再单遍转义 \ & % $ # _ ^ ~，换行压成空格 */
function escape(s: string): string {
  return s
    .replace(/[{}]/g, "")
    .replace(/[\\&%$#_^~]/g, (ch) => SPECIAL[ch])
    .replace(/\s+/g, " ")
    .trim();
}

/** 清理 doi / url 字段：去掉花括号并消除换行与空白，防止截断或注入新的 BibTeX 条目 */
function sanitizeLink(s: string): string {
  return s.replace(/[{}]/g, "").replace(/[\r\n\s]+/g, "").trim();
}

/** 作者：西文写成“姓, 名”；中文姓名、只有一个名字的机构作者整体加花括号，避免被拆成姓和名 */
function author(a: Author): string {
  if (isCjk(a.family) || !a.given) return `{${escape(a.family + (a.given && isCjk(a.family) ? a.given : ""))}}`;
  return `${escape(a.family)}, ${escape(a.given)}`;
}

function entryType(rec: WorkRecord): { type: string; venueField: string } {
  switch (rec.type) {
    case "proceedings-article":
    case "paper-conference":
    case "conference-paper":
      return { type: "inproceedings", venueField: "booktitle" };
    case "book":
    case "monograph":
    case "edited-book":
      return { type: "book", venueField: "publisher" };
    case "book-chapter":
      return { type: "incollection", venueField: "booktitle" };
    case "dissertation":
      return { type: "phdthesis", venueField: "school" };
    case "posted-content":
    case "preprint":
      return { type: "misc", venueField: "howpublished" };
    default:
      return { type: "article", venueField: "journal" };
  }
}

/** 26 进制字母后缀：0 -> a, ..., 25 -> z, 26 -> aa, 27 -> ab，避免超过 26 条时产出非法字符 `{` */
function alphaSuffix(n: number): string {
  let out = "";
  let k = n;
  do {
    out = String.fromCharCode(97 + (k % 26)) + out;
    k = Math.floor(k / 26) - 1;
  } while (k >= 0);
  return out;
}

/** 引用键：第一作者的西文姓 + 年份（如 lecun2015），中文作者或没有作者时用 ref + 原序号；重复时加 a、b、...、z、aa、ab */
function citeKey(rec: WorkRecord, index: number, used: Set<string>): string {
  const family = rec.authors[0]?.family ?? "";
  const ascii = isCjk(family) ? "" : family.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z]/g, "");
  const base = `${ascii || `ref${index}`}${rec.year ?? ""}`;
  let key = base;
  for (let i = 0; used.has(key); i++) key = base + alphaSuffix(i);
  used.add(key);
  return key;
}

function entry(rec: WorkRecord, key: string, note?: string): string {
  const { type, venueField } = entryType(rec);
  const title = rec.subtitle ? `${rec.title}: ${rec.subtitle}` : rec.title;
  const cleanDoi = rec.doi ? sanitizeLink(rec.doi) : undefined;
  const cleanUrl = !cleanDoi && rec.url ? sanitizeLink(rec.url) : undefined;
  const fields: [string, string | undefined][] = [
    ["author", rec.authors.length ? rec.authors.map(author).join(" and ") : undefined],
    ["title", escape(title)],
    [venueField, rec.venue ? escape(rec.venue) : undefined],
    ["year", rec.year ? String(rec.year) : undefined],
    ["volume", rec.volume ? escape(rec.volume) : undefined],
    ["number", rec.issue ? escape(rec.issue) : undefined],
    ["pages", rec.pages ? escape(rec.pages).replace(/\s*[-–—]+\s*/g, "--") : undefined],
    ["doi", cleanDoi || undefined],
    ["url", cleanUrl || undefined],
    ["note", note ? escape(note) : undefined],
  ];
  const body = fields.filter(([, v]) => v).map(([k, v]) => `  ${k} = {${v}}`).join(",\n");
  return `@${type}{${key},\n${body}\n}`;
}

export interface BibtexExport {
  text: string;
  exported: number;
  /** 没导出的条目序号 */
  skipped: number[];
}

export function buildBibtex(refs: ParsedRef[], results: Map<number, RefResult>, date = localDate()): BibtexExport {
  const used = new Set<string>();
  const entries: string[] = [];
  const skippedRefs: ParsedRef[] = [];
  for (const ref of refs) {
    const r = results.get(ref.index);
    const rec = rewritableRecord(r);
    if (!r || !rec) {
      skippedRefs.push(ref);
      continue;
    }
    const note = r.verdict === "retracted" ? "已撤稿 / 撤回" : r.verdict === "concern" ? "期刊发布关注声明" : undefined;
    entries.push(entry(rec, citeKey(rec, ref.index, used), note));
  }
  const skipped = skippedRefs.map(ref => ref.index);
  const usePositions = skippedRefs.every(ref => (printedReferenceNumber(ref) ?? ref.index) === ref.index);
  const labels = usePositions ? `第 ${skipped.join("、")} 条` : skippedRefs.map(ref => {
    const number = printedReferenceNumber(ref);
    return number === undefined ? `第 ${ref.index} 条` : `[${number}]`;
  }).join("、");
  const header = [
    `% 引用体检导出（${date}）：只含数据库确认是同一篇的 ${entries.length} 条，字段取自数据库记录。`,
    skipped.length ? `% 没有导出 ${skipped.length} 条（${labels}）：相近候选、查不到、待人工或数据库记录不全，请人工核对后自行补充。` : undefined,
  ].filter(Boolean).join("\n");
  return { text: `${header}\n\n${entries.join("\n\n")}\n`, exported: entries.length, skipped };
}
