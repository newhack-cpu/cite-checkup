// Server only. 开放获取全文：Europe PMC / PLOS 的 JATS XML、arXiv 预印本 PDF。
// 固定主机、限制大小与时间；只有 PLOS 官方下载允许跳转一次到同篇文章的固定存储端点。
// 取不到全文时返回 null，由调用方退回摘要；全文出错不会让整次核查失败。
import { SaxesParser } from "saxes";
import { importDocument } from "../documents/import";
import { ClaimError } from "./errors";
import { readBoundedBytes, readBoundedJson, retryableTransport, withDeadline } from "./io";
import { normalizeDoi, record } from "./request";
import { normalizeEvidence, type SectionRange } from "./retrieval";
import { MAX_AUTHOR_CHARS, MAX_AUTHORS, orderedAuthors, personalName } from "./source-authors";

const ALLOWED_HOSTS = new Set(["www.ebi.ac.uk", "export.arxiv.org", "journals.plos.org", "pmc.ncbi.nlm.nih.gov", "pmc-oa-opendata.s3.amazonaws.com"]);
const PLOS_CORPUS_HOST = "corpus-prod.f505aadad1e46610c8f8563037eb3c4b.r2.cloudflarestorage.com";
const MAX_XML_BYTES = 6 * 1024 * 1024;
const MAX_PDF_BYTES = 8 * 1024 * 1024;
/** 证据正文上限是 160,000 字符，留一点余量给标题 */
export const MAX_FULLTEXT_CHARS = 150_000;

export interface FullText {
  kind: "europepmc_fulltext" | "pmc_oa_fulltext" | "plos_fulltext" | "arxiv_fulltext";
  text: string;
  sections?: SectionRange[];
  title?: string;
  authors?: string[];
  url: string;
  warnings: string[];
}

async function fetchAllowed<T>(
  url: URL,
  accept: string,
  parent: AbortSignal | undefined,
  perAttemptMs: number,
  read: (response: Response, signal: AbortSignal) => Promise<T>,
  redirectTarget?: (location: string) => URL | undefined,
  totalMs = perAttemptMs * 2 + (redirectTarget ? 4_000 : 2_000),
) {
  if (url.protocol !== "https:" || !ALLOWED_HOSTS.has(url.hostname) || url.username || url.password || url.port) {
    throw new ClaimError("SOURCE_UNAVAILABLE", "全文数据源不在允许范围内");
  }
  return withDeadline(async (signal) => {
    async function request(target: URL, redirect: RequestRedirect) {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        try {
          return await withDeadline(async (attemptSignal) => {
            const response = await fetch(target.toString(), {
              signal: attemptSignal,
              redirect,
              cache: "no-store",
              headers: { Accept: accept, "User-Agent": "cite-checkup/0.1 academic-evidence-check" },
            });
            if (attemptSignal.aborted) {
              void response.body?.cancel().catch(() => {});
              attemptSignal.throwIfAborted();
            }
            return response;
          }, signal, perAttemptMs);
        } catch (error) {
          signal.throwIfAborted();
          const attemptTimedOut = error instanceof ClaimError && error.code === "TIMEOUT";
          if (attempt > 0 || (!retryableTransport(error) && !attemptTimedOut)) {
            if (attemptTimedOut) throw error;
            throw new ClaimError("SOURCE_UNAVAILABLE", "开放全文数据源连接失败");
          }
        }
      }
    }
    let response = await request(url, redirectTarget ? "manual" : "error");
    if (redirectTarget && [301, 302, 303, 307, 308].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      const target = redirectTarget(response.headers.get("location") ?? "");
      if (!target) throw new ClaimError("SOURCE_UNAVAILABLE", "全文下载地址与请求的来源不一致");
      response = await request(target, "error");
    }
    if (response.status === 404) { void response.body?.cancel().catch(() => {}); return null; }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ClaimError("SOURCE_UNAVAILABLE", "开放全文数据源暂时不可用");
    }
    return withDeadline((readSignal) => read(response, readSignal), signal, perAttemptMs);
  }, parent, totalMs);
}

// ---- Europe PMC / PLOS：JATS XML ----

// 只保留正文：题名、摘要、各节标题和段落、图表标题；参考文献、表格内容、公式、作者信息等跳过
const SKIP = new Set(["ref-list", "back", "table", "thead", "tbody", "disp-formula", "inline-formula", "mml:math", "tex-math", "contrib-group", "aff", "author-notes",
  "fn-group", "permissions", "funding-group", "journal-meta", "history", "kwd-group", "supplementary-material", "object-id", "pub-date", "counts", "custom-meta-group",
  "processing-meta", "sub-article", "response"]);
const BLOCKS = new Set(["p", "title", "article-title", "caption", "list-item", "def", "term", "label", "table-wrap", "fig", "sec"]);
// <front> 里只要题名和摘要；文章编号、卷期、日期、期刊信息等元数据不进正文
const FRONT_KEEP = new Set(["title-group", "abstract", "trans-abstract"]);

const NAME_PARTS = new Set(["given-names", "surname", "prefix", "suffix"]);
const NAME_FORMAT = new Set(["bold", "italic", "roman", "sc", "named-content"]);

/** Capture one primary byline name as metadata while the evidence parser skips the entire contributor group. */
function bylineName(tag: string, depth: number, eastern: boolean) {
  const parts = new Map<string, string>();
  let size = 0;
  return {
    depth,
    append(path: string[], text: string) {
      const part = path[depth];
      const structured = tag !== "collab" && NAME_PARTS.has(part);
      const formatting = path.slice(structured ? depth + 1 : depth);
      if ((!structured && tag === "name") || !formatting.every((t) => NAME_FORMAT.has(t))) return;
      size += text.length;
      if (size <= MAX_AUTHOR_CHARS * 3) {
        const key = structured ? part : "plain";
        parts.set(key, (parts.get(key) ?? "") + text);
      }
    },
    display() {
      if (size > MAX_AUTHOR_CHARS * 3) return;
      const order = eastern ? ["prefix", "surname", "given-names", "suffix"] : ["prefix", "given-names", "surname", "suffix"];
      const assembled = parts.has("surname") || parts.has("given-names")
        ? order.map(k => parts.get(k)).filter(Boolean).join(" ")
        : parts.get("plain") ?? "";
      const name = assembled.replace(/\s+/g, " ").trim();
      return name.length <= MAX_AUTHOR_CHARS && /\p{L}/u.test(name) ? name : undefined;
    },
  };
}

/** JATS XML → 纯文本（"## 节标题" + 段落）。拒绝带内部子集的 DOCTYPE，层级和元素数有上限 */
export function jatsToText(xml: string): { title?: string; authors?: string[]; text: string; sections: SectionRange[]; primaryDoi?: string; hasBodyText: boolean } {
  const parser = new SaxesParser();
  const path: string[] = [];
  const lines: string[] = [];
  const sections: SectionRange[] = [];
  const openSections = new Map<number, SectionRange>();
  let lineStart = 0;
  function pushLine(line: string) {
    lines.push(line);
    lineStart += line.length + 1; // includes the newline before the next block
  }
  let skip = 0;
  let elements = 0;
  let buffer = "";
  let title: string | undefined;
  let inArticleTitle = false;
  let idText: string | undefined;
  const primaryIds: string[] = [];
  const authors: string[] = [];
  let bylineEnded = false;
  let groupRole: string | undefined;
  let author: { display?: string; name?: ReturnType<typeof bylineName> } | undefined;
  let hasBodyText = false;
  const flush = (prefix = "") => {
    const line = buffer.replace(/\s+/g, " ").trim();
    if (line) pushLine(prefix + line);
    buffer = "";
  };
  parser.on("doctype", (doctype) => {
    if (doctype.includes("[")) throw new ClaimError("SOURCE_UNAVAILABLE", "全文 XML 含内部实体声明，已拒绝");
  });
  parser.on("opentag", (tag) => {
    if (++elements > 300_000 || path.length > 200) throw new ClaimError("SOURCE_UNAVAILABLE", "全文 XML 结构过于复杂");
    path.push(tag.name);
    if (idText !== undefined) throw new ClaimError("SOURCE_UNAVAILABLE", "全文 XML 的文章 DOI 格式不正确");
    if (tag.name === "contrib-group" && path.length === 4 && path.join("/") === "article/front/article-meta/contrib-group") groupRole = tag.attributes["content-type"];
    if (!bylineEnded && authors.length < MAX_AUTHORS && tag.name === "contrib" && path.length === 5 &&
        path.join("/") === "article/front/article-meta/contrib-group/contrib") {
      const role = tag.attributes["contrib-type"]?.trim();
      // Europe PMC may put the author/editor role on the entire group (e.g. PMC3106014).
      if (groupRole !== "editor" && groupRole !== "reviewer") {
        if (role === "author" || (!role && groupRole === "author")) author = {};
        else if (!role) bylineEnded = true;
      }
    }
    if (author && !author.display && !author.name && (path.length === 6 || (path.length === 7 && path[5] === "name-alternatives")) &&
        ["name", "string-name", "collab"].includes(tag.name)) author.name = bylineName(tag.name, path.length, tag.attributes["name-style"] === "eastern");
    if (skip || SKIP.has(tag.name)) { skip++; return; }
    if (tag.name === "article-id" && tag.attributes["pub-id-type"] === "doi" &&
        path.length === 4 && path[0] === "article" && path[1] === "front" && path[2] === "article-meta") idText = "";
    if (tag.name === "article-title" && path.includes("title-group") && title === undefined) inArticleTitle = true;
    if (BLOCKS.has(tag.name) || tag.name === "abstract") flush();
    if (tag.name === "abstract" && !path.slice(0, -1).includes("abstract")) pushLine("## Abstract");
  });
  parser.on("closetag", (tag) => {
    if (tag.name === "contrib-group" && path.length === 4) groupRole = undefined;
    if (author?.name?.depth === path.length) {
      author.display = author.name.display();
      author.name = undefined;
    }
    if (author && path.length === 5 && tag.name === "contrib") {
      if (author.display) authors.push(author.display);
      else bylineEnded = true; // Keep a contiguous prefix so later authors retain their printed positions.
      author = undefined;
    }
    if (idText !== undefined && path.length === 4 && tag.name === "article-id") {
      primaryIds.push(idText);
      idText = undefined;
    }
    path.pop();
    if (skip) { skip--; return; }
    if (tag.name === "article-title" && inArticleTitle) {
      title = buffer.replace(/\s+/g, " ").trim() || undefined;
      buffer = "";
      inArticleTitle = false;
      return;
    }
    // 节标题单独成行并加 "## "，方便模型和用户看到片段出自哪一节
    if (tag.name === "title" && path.at(-1) === "sec") {
      const heading = buffer.replace(/\s+/g, " ").trim();
      flush("## ");
      if (path[1] === "body" && heading && heading.length <= 120 && lineStart < MAX_FULLTEXT_CHARS) {
        openSections.set(path.length, { heading, start: lineStart, end: lineStart });
      }
    } else if (BLOCKS.has(tag.name)) flush();
    if (tag.name === "sec") {
      const section = openSections.get(path.length + 1);
      openSections.delete(path.length + 1);
      if (section && lineStart - 1 > section.start && sections.length < 2048) {
        section.end = lineStart - 1;
        sections.push(section);
      }
    }
  });
  const text = (value: string) => {
    author?.name?.append(path, value);
    if (skip) return;
    if (idText !== undefined && path.length === 4) idText += value;
    if (path[0] !== "article" || (path[1] !== "body" && path[1] !== "front")) return;
    if (path.includes("front") && !path.some((name) => FRONT_KEEP.has(name))) return;
    if (path[1] === "body" && path.includes("p") && value.trim()) hasBodyText = true;
    buffer += value;
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.write(xml).close();
  flush();
  return { title, sections, ...(authors.length > 0 && { authors }), text: normalizeEvidence(lines.join("\n")), primaryDoi: primaryIds.length === 1 ? normalizeDoi(primaryIds[0]) : undefined, hasBodyText };
}

function readJats(response: Response, signal: AbortSignal) {
  return readBoundedBytes(response, signal, MAX_XML_BYTES, /^(?:application|text)\/xml\b/i);
}

function checkedJats(bytes: Uint8Array, doi: string, kind: Exclude<FullText["kind"], "arxiv_fulltext">, url: string): FullText | null {
  const { title, authors, text, sections, primaryDoi, hasBodyText } = jatsToText(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (primaryDoi !== doi || !hasBodyText || text.length < 500) return null;
  const provider = kind === "plos_fulltext" ? "PLOS 出版社" : kind === "pmc_oa_fulltext" ? "PMC 开放存储" : "Europe PMC";
  const warnings = [`证据来自 ${provider} 的开放获取全文（JATS XML），已核对文章主 DOI。已去掉参考文献列表、同行评审附件、表格内容和公式；图表只保留标题。`];
  if (text.length > MAX_FULLTEXT_CHARS) warnings.push(`全文较长，只取前 ${MAX_FULLTEXT_CHARS.toLocaleString()} 个字符，后面的章节未参与检索。`);
  return { kind, ...(sections.length && { sections }), text: text.slice(0, MAX_FULLTEXT_CHARS), title: title?.slice(0, 500), ...(authors && { authors }), url, warnings };
}

export async function europePmcFullText(doi: string, signal?: AbortSignal): Promise<FullText | null> {
  const search = new URL("https://www.ebi.ac.uk/europepmc/webservices/rest/search");
  search.searchParams.set("query", `DOI:"${doi}"`);
  search.searchParams.set("format", "json");
  search.searchParams.set("resultType", "core");
  search.searchParams.set("pageSize", "1");
  const found = await fetchAllowed(search, "application/json", signal, 12_000, (response, s) => readBoundedJson(response, s, 800_000));
  const hit = record(found) && record(found.resultList) && Array.isArray(found.resultList.result) ? found.resultList.result[0] : undefined;
  if (!record(hit) || typeof hit.doi !== "string" || normalizeDoi(hit.doi) !== doi) return null;
  // 只有开放获取子集（isOpenAccess=Y 且全文在 Europe PMC）才提供全文 XML
  if (typeof hit.pmcid !== "string" || !/^PMC\d{1,10}$/.test(hit.pmcid) || hit.isOpenAccess !== "Y" || hit.inEPMC !== "Y") return null;
  const url = new URL(`https://www.ebi.ac.uk/europepmc/webservices/rest/${hit.pmcid}/fullTextXML`);
  const bytes = await fetchAllowed(url, "application/xml", signal, 18_000, readJats, undefined, 36_000);
  const full = bytes && checkedJats(bytes, doi, "europepmc_fulltext", `https://europepmc.org/article/PMC/${hit.pmcid}`);
  if (full && !full.authors && record(hit.authorList)) {
    const authors = orderedAuthors(hit.authorList.author, row => personalName(row.firstName, row.lastName) ?? row.collectiveName ?? row.fullName);
    if (authors) full.authors = authors;
  }
  return full;
}

/** The ID converter, bucket metadata and primary article DOI must all agree.
 * PMC publishes versioned objects as binary/octet-stream. Never follow a URL in the metadata. */
export async function pmcOaFullText(doi: string, parent?: AbortSignal): Promise<FullText | null> {
  parent?.throwIfAborted();
  if (normalizeDoi(doi) !== doi || doi.includes(",")) return null;
  return withDeadline(async signal => {
    const lookup = new URL("https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/");
    lookup.search = new URLSearchParams({ ids: doi, format: "json", versions: "yes", tool: "cite-checkup" }).toString();
    const data = await fetchAllowed(lookup, "application/json", signal, 6_000,
      (r, s) => readBoundedJson(r, s, 65536), undefined, 8_000);
    if (data === null) return null;
    const invalid = () => new ClaimError("SOURCE_UNAVAILABLE", "PMC 当前版本映射未能通过核验");
    if (!record(data) || data.status !== "ok" || !Array.isArray(data.records) || data.records.length > 1) throw invalid();
    if (!data.records.length) return null;
    const row = data.records[0];
    if (record(row) && row.status === "error" && row["requested-id"] === doi &&
        !row.doi && !row.pmcid && typeof row.errmsg === "string" && /^Identifier not found in PMC\.?$/i.test(row.errmsg)) return null;
    if (!record(row) || row.errmsg || (row.status !== undefined && row.status !== "ok") ||
      typeof row.doi !== "string" || normalizeDoi(row.doi) !== doi ||
      (row["requested-id"] !== undefined && (typeof row["requested-id"] !== "string" || normalizeDoi(row["requested-id"]) !== doi)) ||
      typeof row.pmcid !== "string" || !/^PMC[1-9]\d{0,9}$/.test(row.pmcid) || !Array.isArray(row.versions)) throw invalid();
    const current = row.versions.filter(v => record(v) && v.current === true);
    const version = current[0];
    if (current.length !== 1 || !record(version) || typeof version.pmcid !== "string" ||
        !/^PMC[1-9]\d{0,9}\.[1-9]\d{0,4}$/.test(version.pmcid) || !version.pmcid.startsWith(row.pmcid + ".") ||
        (version.doi !== undefined && (typeof version.doi !== "string" || normalizeDoi(version.doi) !== doi))) throw invalid();
    const id = version.pmcid;
    const key = `https://pmc-oa-opendata.s3.amazonaws.com/${id}/${id}`;
    const meta = await fetchAllowed(new URL(key + ".json"), "*/*", signal, 5_000, async (r, s) => {
      const bytes = await readBoundedBytes(r, s, 65536, /^(?:(?:binary|application)\/octet-stream|application\/json)(?:\s*;|$)/i);
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    });
    if (meta === null) return null;
    if (!record(meta) || meta.pmcid !== row.pmcid || meta.version !== Number(id.split(".")[1]) ||
        typeof meta.doi !== "string" || normalizeDoi(meta.doi) !== doi) throw invalid();
    if (meta.is_pmc_openaccess !== true ||
        meta.is_manuscript !== false || meta.is_retracted !== false) return null;
    const bytes = await fetchAllowed(new URL(key + ".xml"), "*/*", signal, 8_000, (r, s) =>
      readBoundedBytes(r, s, MAX_XML_BYTES, /^(?:(?:binary|application)\/octet-stream|(?:application|text)\/xml)(?:\s*;|$)/i));
    signal.throwIfAborted();
    const full = bytes && checkedJats(bytes, doi, "pmc_oa_fulltext", `https://pmc.ncbi.nlm.nih.gov/articles/${row.pmcid}/`);
    if (bytes && !full) throw invalid();
    if (full) full.warnings.push(`本次读取 PMC 开放存储中的当前版本 ${id}，已核对版本元数据及原文 DOI。`);
    return full;
  }, parent, 16_000);
}

const PLOS_JOURNALS: Readonly<Record<string, string>> = {
  pone: "plosone", pbio: "plosbiology", pmed: "plosmedicine", pcbi: "ploscompbiol", pgen: "plosgenetics",
  ppat: "plospathogens", pntd: "plosntds", pclm: "climate", pdig: "digitalhealth", pgph: "globalpublichealth",
  pstr: "sustainabilitytransformation", pwat: "water", pcsy: "complexsystems", pmen: "mentalhealth",
  pesy: "ecosystems", page: "agingandhealth",
};

export function plosJournal(doi: string): string | undefined {
  const code = /^10\.1371\/journal\.([a-z]{4})\.\d{7}$/.exec(doi)?.[1];
  return code && PLOS_JOURNALS[code];
}

export async function plosFullText(doi: string, signal?: AbortSignal): Promise<FullText | null> {
  const journal = plosJournal(doi);
  if (!journal) return null;
  const article = new URL(`https://journals.plos.org/${journal}/article`);
  article.searchParams.set("id", doi);
  const download = new URL(article);
  download.pathname += "/file";
  download.searchParams.set("type", "manuscript");
  // The publisher signs the download at its fixed corpus bucket. Never follow a second hop or expose the signed URL.
  const file = doi.slice("10.1371/journal.".length) + ".xml";
  const bytes = await fetchAllowed(download, "application/xml", signal, 14_000, readJats, (location) => {
    if (!URL.canParse(location)) return undefined;
    const target = new URL(location);
    const [, prefix, articleId, version, filename, ...extra] = target.pathname.split("/");
    return target.protocol === "https:" && target.hostname === PLOS_CORPUS_HOST && !target.username && !target.password && !target.port && !target.hash &&
      doi === prefix + "/" + articleId && /^[1-9]\d{0,5}$/.test(version) && filename === file && !extra.length ? target : undefined;
  }, 32_000);
  return bytes && checkedJats(bytes, doi, "plos_fulltext", article.href);
}

/** Give Europe PMC a head start. A stalled repository must not consume the entire source budget before trying the publisher. */
export async function repositoryOrPlosFullText(doi: string, parent?: AbortSignal): Promise<FullText | null> {
  return firstVerifiedArticle(doi, plosFullText, parent);
}

/** Give the primary repository a head start, then cancel the slower read after a verified match. */
export function repositoryOrPmcFullText(doi: string, parent?: AbortSignal) {
  return withDeadline(s => firstVerifiedArticle(doi, pmcOaFullText, s), parent, 21_000);
}

async function firstVerifiedArticle(doi: string, backup: typeof plosFullText, parent?: AbortSignal): Promise<FullText | null> {
  const done = new AbortController();
  const signal = parent ? AbortSignal.any([parent, done.signal]) : done.signal;
  signal.throwIfAborted();
  const repository = europePmcFullText(doi, signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const missing = new Error("No matching article");
  const requireArticle = (value: FullText | null) => {
    if (!value) throw missing;
    return value;
  };
  try {
    const early = await Promise.race([repository.catch(() => null), new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 1_500);
    })]);
    signal.throwIfAborted();
    if (early) return early;
    return await Promise.any([repository.then(requireArticle), backup(doi, signal).then(requireArticle)]);
  } catch (error) {
    parent?.throwIfAborted();
    if (error instanceof AggregateError && error.errors.every((cause) => cause === missing)) return null;
    throw new ClaimError("SOURCE_UNAVAILABLE", "开放全文获取未完成");
  } finally {
    clearTimeout(timer);
    done.abort();
  }
}

// ---- arXiv：预印本 PDF ----

const ARXIV_ID_RE = /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?$/i;

/** DOI 10.48550/arXiv.2507.06185 → 2507.06185；不是 arXiv DOI 时返回 undefined */
export function arxivIdFromDoi(doi: string): string | undefined {
  const id = doi.match(/^10\.48550\/arxiv\.(.+)$/i)?.[1];
  return id && ARXIV_ID_RE.test(id) ? id : undefined;
}

export async function arxivFullText(id: string, signal?: AbortSignal): Promise<FullText | null> {
  if (!ARXIV_ID_RE.test(id)) return null;
  const url = new URL(`https://export.arxiv.org/pdf/${id}`);
  const bytes = await fetchAllowed(url, "application/pdf", signal, 20_000, (response, s) => readBoundedBytes(response, s, MAX_PDF_BYTES, /^application\/pdf\b/i), undefined, 40_000);
  if (!bytes) return null;
  signal?.throwIfAborted();
  let imported;
  try {
    imported = await importDocument(
      new File([bytes as Uint8Array<ArrayBuffer>], `arxiv-${id.replace(/\//g, "_")}.pdf`, { type: "application/pdf" }),
      signal,
      { maxFileBytes: MAX_PDF_BYTES, truncateAtChars: MAX_FULLTEXT_CHARS },
    );
  } catch {
    signal?.throwIfAborted();
    return null;
  }
  const warnings = ["证据来自 arXiv 预印本 PDF 的文字层，可能与正式发表的版本不同；公式、表格和图片未读取，多栏排版可能打乱顺序。"];
  if (imported.hidden) {
    warnings.push(`该 PDF 含 ${imported.hidden.total} 处读者看不见的隐藏文字${imported.hidden.instructions ? `（其中 ${imported.hidden.instructions} 处像写给 AI 的指令）` : ""}，已从证据中排除。`);
  }
  const text = imported.text;
  const clipped = text.length > MAX_FULLTEXT_CHARS || imported.truncated === true;
  if (clipped) warnings.push(`全文较长，只取前 ${MAX_FULLTEXT_CHARS.toLocaleString()} 个字符，后面的章节未参与检索。`);
  if (text.length < 500) return null;
  return { kind: "arxiv_fulltext", text: text.length > MAX_FULLTEXT_CHARS ? text.slice(0, MAX_FULLTEXT_CHARS) : text, url: `https://arxiv.org/abs/${id}`, warnings };
}
