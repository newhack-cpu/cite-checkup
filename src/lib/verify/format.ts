// 用数据库记录生成规范引文。只做格式化，不补造任何数据库里没有的信息。

import { compact, isCjk } from "./normalize";
import type { Author, WorkRecord } from "./types";

function isCjkName(a: Author): boolean {
  return isCjk(a.family[0]);
}

function initials(given: string | undefined, withDots: boolean): string {
  if (!given) return "";
  return given
    .split(/\s+/)
    .filter(Boolean)
    .map((part) =>
      part
        .split("-")
        .map((p) => (p[0] ? p[0].toUpperCase() + (withDots ? "." : "") : ""))
        .join("-"),
    )
    .join(withDots ? " " : "");
}

function gbtAuthor(a: Author): string {
  if (isCjkName(a)) return compact(a.family + (a.given ?? ""));
  const ini = initials(a.given, false);
  return `${a.family.toUpperCase()}${ini ? " " + ini : ""}`;
}

function apaAuthor(a: Author): string {
  if (isCjkName(a)) return compact(a.family + (a.given ?? ""));
  const ini = initials(a.given, true);
  return ini ? `${a.family}, ${ini}` : a.family;
}

function gbtType(rec: WorkRecord): string {
  switch (rec.type?.toLowerCase()) {
    case "proceedings-article":
    case "paper-conference":
    case "conference-paper":
    case "proceedings":
      return "C";
    case "book":
    case "monograph":
    case "edited-book":
    case "reference-book":
    case "book-chapter":
    case "book-section":
    case "book-part":
    case "reference-entry":
      return "M";
    case "report":
    case "report-component":
    case "report-series":
    case "working-paper":
      return "R";
    case "dataset":
      return "DS";
    case "software":
      return "CP";
    case "database":
      return "DB";
    case "standard":
      return "S";
    case "patent":
      return "P";
    case "posted-content":
    case "preprint":
      return "EB/OL";
    case "article":
      return rec.source === "doi-csl" ? "EB/OL" : "J";
    case "dissertation":
    case "thesis":
      return "D";
    default:
      return "J";
  }
}

/** GB/T 7714-2015 顺序编码制 */
export function formatGbt(rec: WorkRecord): string {
  const zh = rec.authors.some(isCjkName);
  const names = rec.authors.slice(0, 3).map(gbtAuthor);
  let authors = names.join(", ");
  if (rec.authors.length > 3) authors += zh ? ", 等" : ", et al";
  const type = gbtType(rec);
  const title = (rec.subtitle ? `${rec.title}: ${rec.subtitle}` : rec.title).replace(/\s+/g, " ").trim().replace(/\.+$/, "");
  const cleanVenue = rec.venue?.replace(/[.,\s]+$/, "").trim();
  const yearText = rec.year ? String(rec.year) : "";
  const pages = rec.pages?.trim();
  let pub = "";
  if (type === "C") {
    const parts: string[] = [];
    if (cleanVenue) parts.push(`//${cleanVenue}.`);
    const loc = yearText ? `${yearText}${pages ? `: ${pages}` : ""}` : pages ?? "";
    if (loc) parts.push(`${loc}.`);
    pub = parts.join(" ");
  } else {
    // 中文期刊常只有期号：“民俗研究, 1997(1): 16-34.”
    const volIssue = rec.volume ? `${rec.volume}${rec.issue ? `(${rec.issue})` : ""}` : "";
    const yearIssue = yearText
      ? `${yearText}${!rec.volume && rec.issue ? `(${rec.issue})` : ""}`
      : !rec.volume && rec.issue
        ? `(${rec.issue})`
        : "";
    const head = [cleanVenue, yearIssue, volIssue].filter(Boolean).join(", ");
    if (head) pub = `${head}${pages ? `: ${pages}` : ""}.`;
    else if (pages) pub = `${pages}.`;
  }
  const parts = [
    `${authors ? authors + ". " : ""}${title}[${type}].`,
    pub,
    rec.doi ? `DOI: ${rec.doi}.` : "",
  ].filter(Boolean);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** APA 第 7 版 */
export function formatApa(rec: WorkRecord): string {
  const names = rec.authors.map(apaAuthor);
  let authors: string;
  if (names.length <= 1) authors = names[0] ?? "";
  else if (names.length <= 20) authors = names.slice(0, -1).join(", ") + ", & " + names[names.length - 1];
  else authors = names.slice(0, 19).join(", ") + ", . . . " + names[names.length - 1];
  const title = (rec.subtitle ? `${rec.title}: ${rec.subtitle}` : rec.title).replace(/\s+/g, " ").trim().replace(/\.+$/, "");
  const titleEnd = /[?!？！]$/.test(title) ? "" : ".";
  const pages = rec.pages?.trim().replace(/-/g, "–");
  let s = `${authors ? authors + " " : ""}(${rec.year ?? "n.d."}). ${title}${titleEnd}`;
  const cleanVenue = rec.venue?.replace(/[.,\s]+$/, "").trim();
  if (cleanVenue) {
    const volIssue = rec.volume
      ? `${rec.volume}${rec.issue ? `(${rec.issue})` : ""}`
      : rec.issue
        ? `(${rec.issue})`
        : "";
    const parts = [cleanVenue, volIssue, pages].filter(Boolean);
    s += ` ${parts.join(", ")}.`;
  }
  if (rec.doi) s += ` https://doi.org/${rec.doi}`;
  return s.replace(/\s+/g, " ").trim();
}

/** 引文是中文或 GB/T 格式就给 GB/T，否则给 APA */
export function suggestCitation(rec: WorkRecord, raw: string): string {
  const gbtLike = /\[(?:J|M|C|D|S|P|R|N|EB|DS|CP|DB|Z)(?:\/OL)?\]/i.test(raw) || /[一-鿿]/.test(raw);
  return gbtLike ? formatGbt(rec) : formatApa(rec);
}
