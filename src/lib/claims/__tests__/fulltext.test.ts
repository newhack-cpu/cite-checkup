import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { arxivFullText, arxivIdFromDoi, europePmcFullText, jatsToText, MAX_FULLTEXT_CHARS, plosFullText } from "../fulltext";
import { citedContext } from "../retrieval";
import { fetchDoiEvidence } from "../sources";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

// A real PDF parse starts a fresh worker that loads PDF.js; under a busy parallel run that can exceed the default 5 s.
// Above parsePdf's own 25 s limit, so a hung parse still fails with its TIMEOUT error rather than a bare test timeout.
const PDF_TIMEOUT = 30_000;

const SECTION = "Participants who slept more than seven hours recalled 18% more words than those who slept less than five hours. ".repeat(6);
const JATS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE article PUBLIC "-//NLM//DTD JATS (Z39.96) Journal Archiving and Interchange DTD v1.2 20190208//EN" "JATS-archivearticle1.dtd">
<article><front><journal-meta><journal-title-group><journal-title>Journal of Tests</journal-title></journal-title-group></journal-meta>
<article-meta><article-id pub-id-type="doi">10.1234/sleep</article-id><title-group><article-title>Sleep and <italic>recall</italic></article-title></title-group>
<contrib-group><contrib contrib-type="author"><name><surname>Smith</surname><given-names>Jane</given-names></name></contrib></contrib-group>
<abstract><p>We studied sleep and recall in 240 adults.</p></abstract></article-meta></front>
<body><sec><title>Results</title><p>${SECTION}</p>
<table-wrap><caption><p>Table 1. Recall by sleep group.</p></caption><table><tr><td>99.9 secret cell</td></tr></table></table-wrap>
<p>The effect<xref ref-type="bibr">[3]</xref> was smaller in older adults.</p></sec></body>
<back><ref-list><ref><mixed-citation>Unrelated reference text.</mixed-citation></ref></ref-list></back>
<sub-article><body><p>Peer review correspondence.</p></body></sub-article></article>`;

type Route = [RegExp, () => Response];
function serve(routes: Route[]) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    calls.push(`${url.hostname}${url.pathname}`);
    expect(init?.redirect).toBe(url.hostname === "journals.plos.org" ? "manual" : "error");
    const route = routes.find(([re]) => re.test(`${url.hostname}${url.pathname}${url.search}`));
    if (!route) throw new Error(`Unexpected request: ${url.href}`);
    return route[1]();
  }));
  return calls;
}
const xml = (body: string) => new Response(body, { headers: { "Content-Type": "application/xml" } });
const epmc = (result: Record<string, unknown>) => Response.json({ resultList: { result: [result] } });
const OA = { doi: "10.1234/sleep", pmcid: "PMC123456", isOpenAccess: "Y", inEPMC: "Y" };

describe("JATS full text", () => {
  const nested = jatsToText([
    "<article><body><sec><title>Study A</title><p>🚲 A speech test.</p></sec>",
    "<sec><title>Study <italic>B</italic></title><sec><title>Procedure</title>",
    "<p>Lengthy preface. Written test.</p></sec><p>Other tasks.</p></sec><p>Final.</p></body></article>",
  ].join(""));
  const passage = { id: "c", sourceId: "s", text: nested.text.slice(nested.text.indexOf("Written")), start: nested.text.indexOf("Written"), end: nested.text.length, score: 1 };
  const cite = (quote: string) => {
    const start = nested.text.indexOf(quote);
    return { quote, sourceId: "s", chunkId: "c", start, end: start + quote.length };
  };
  it("recovers the enclosing experiment even when a chunk starts mid-section, without rewriting its text", () => {
    expect(citedContext(passage, [cite("Written test.")], nested.sections))
      .toBe('Quote 1 — section path: ["Study B","Procedure"]\n' + passage.text);
    expect(nested.text.slice(passage.start, passage.end)).toBe(passage.text);
    expect(citedContext(passage, [cite("Written test.")])).toBe(passage.text);
  });
  it("binds each section to its own quote and never carries a child heading past its closing tag", () => {
    const quotes = [cite("Other tasks."), cite("Written test."), cite("Final.")];
    expect(citedContext(passage, quotes, nested.sections)).toBe(
      'Quote 1 — section path: ["Study B"]\nQuote 2 — section path: ["Study B","Procedure"]\n' + passage.text,
    );
    expect(citedContext(passage, [cite("Written test.\nOther tasks.")], nested.sections))
      .toBe('Quote 1 — section path: ["Study B"]\n' + passage.text);
    expect(citedContext(passage, [cite("Final.")], nested.sections)).toBe(passage.text);
  });

  it("keeps the title, abstract, section headings, paragraphs and captions, but drops references, table cells and authors", () => {
    const { title, text } = jatsToText(JATS);
    expect(title).toBe("Sleep and recall");
    expect(text).toContain("## Abstract\nWe studied sleep and recall in 240 adults.");
    expect(text).toContain("## Results");
    expect(text).toContain("Table 1. Recall by sleep group.");
    expect(text).toContain("The effect[3] was smaller in older adults.");
    for (const dropped of ["secret cell", "Unrelated reference", "Smith", "Journal of Tests", "Peer review correspondence"]) expect(text).not.toContain(dropped);
  });

  it("rejects a DOCTYPE with an internal subset", () => {
    expect(() => jatsToText(`<!DOCTYPE article [<!ENTITY x SYSTEM "file:///etc/passwd">]><article><body><p>&x;</p></body></article>`)).toThrow();
  });

  it("reads only the principal article author's preferred name or group, preserving text and quote offsets", () => {
    const person = '<name name-style="western"><surname>Zitterbart</surname><given-names>Daniel P.</given-names></name>';
    const decoy = '<contrib-group><contrib contrib-type="author"><name><surname>Unrelated</surname></name></contrib></contrib-group>';
    const byline = `<contrib-group><contrib contrib-type="author">${person}<xref ref-type="aff">1</xref><aff>Wrong Lab</aff></contrib>
      <contrib contrib-type="author"><collab>Ocean <italic>Tracking</italic> Consortium<xref>5</xref><aff>University</aff></collab></contrib>
      <contrib contrib-type="author"><name-alternatives><name name-style="eastern"><surname>王</surname><given-names>明</given-names></name><string-name>Transliterated</string-name></name-alternatives></contrib>
      <contrib contrib-type="author"><string-name>V. O’Connor</string-name></contrib>
      <contrib contrib-type="editor">${person}</contrib><contrib contrib-type="reviewer"><collab>Review Board</collab></contrib>
      <contrib>${person}</contrib><contrib contrib-type="author"><aff><name><surname>Wrong</surname></name></aff></contrib></contrib-group>`;
    const xml = JATS.replace(/<contrib-group>[\s\S]*?<\/contrib-group>/, byline)
      .replace("<sub-article>", `<sub-article><front><article-meta>${decoy}</article-meta></front>`)
      .replace("<ref-list>", `<ref-list>${decoy}`);
    const article = jatsToText(xml);
    expect(article.authors).toEqual(["Daniel P. Zitterbart", "Ocean Tracking Consortium", "王 明", "V. O’Connor"]);
    expect(article.text).toBe(jatsToText(JATS).text);
    expect(jatsToText(JATS.replace('contrib-type="author"', 'contrib-type="editor"'))).not.toHaveProperty("authors");
  });

  it("bounds the author list without changing the order of names", () => {
    const groups = Array.from({ length: 26 }, (_, i) => `Group ${i + 1}`);
    const xml = JATS.replace(/<contrib-group>[\s\S]*?<\/contrib-group>/, `<contrib-group>${groups.map(name => `<contrib contrib-type="author"><collab>${name}</collab></contrib>`).join("")}</contrib-group>`);
    expect(jatsToText(xml).authors).toEqual(groups.slice(0, 24));
  });

  it("recognizes Europe's PMC3106014 group-level author role while dropping its separately labeled academic editor", () => {
    const members = ["Zitterbart", "Wienecke", "Butler", "Fabry"].map(family => `<contrib><name><surname>${family}</surname></name></contrib>`).join("");
    const editors = '<contrib-group content-type="editor"><contrib><name><surname>Perc</surname></name></contrib></contrib-group>';
    const groups = `<contrib-group content-type="author">${members}<contrib contrib-type="editor"><collab>Excluded</collab></contrib></contrib-group>${editors}`;
    const xml = JATS.replace(/<contrib-group>[\s\S]*?<\/contrib-group>/, groups);
    expect(jatsToText(xml).authors).toEqual(["Zitterbart", "Wienecke", "Butler", "Fabry"]);
  });

  it.each([
    '<contrib contrib-type="author"><aff>Missing Name Institute</aff></contrib>',
    `<contrib contrib-type="author"><collab>${"x".repeat(121)}</collab></contrib>`,
    '<contrib><name><surname>Unknown Role</surname></name></contrib>',
  ])("stops at an unresolved byline position so later names are never promoted", (unresolved) => {
    const first = '<contrib contrib-type="author"><collab>First Consortium</collab></contrib>';
    const later = '<contrib contrib-type="author"><collab>Later Consortium</collab></contrib>';
    const xml = (members: string) => JATS.replace(/<contrib-group>[\s\S]*?<\/contrib-group>/, `<contrib-group>${members}</contrib-group>`);
    expect(jatsToText(xml(unresolved + later))).not.toHaveProperty("authors");
    expect(jatsToText(xml(first + unresolved + later)).authors).toEqual(["First Consortium"]);
  });
});

describe("Europe PMC open full text", () => {
  it("fetches the JATS full text of an open-access record with the same DOI", async () => {
    const calls = serve([
      [/^www\.ebi\.ac\.uk\/europepmc\/webservices\/rest\/search/, () => epmc(OA)],
      [/^www\.ebi\.ac\.uk\/europepmc\/webservices\/rest\/PMC123456\/fullTextXML/, () => xml(JATS)],
    ]);
    const full = await europePmcFullText("10.1234/sleep");
    expect(full).toMatchObject({ kind: "europepmc_fulltext", url: "https://europepmc.org/article/PMC/PMC123456" });
    expect(full?.authors).toEqual(["Jane Smith"]);
    expect(full!.text).toContain("recalled 18% more words");
    expect(calls).toHaveLength(2);
  });

  it.each([
    [{ ...OA, doi: "10.1234/another" }],
    [{ ...OA, isOpenAccess: "N" }],
    [{ ...OA, pmcid: undefined }],
  ])("returns null instead of another or a closed paper (case %#)", async (hit) => {
    serve([[/search/, () => epmc(hit)]]);
    expect(await europePmcFullText("10.1234/sleep")).toBeNull();
  });

  it("also checks the returned XML identity after a matching search hit", async () => {
    serve([[/search/, () => epmc(OA)], [/fullTextXML/, () => xml(JATS.replace("10.1234/sleep", "10.1234/unrelated"))]]);
    expect(await europePmcFullText(OA.doi)).toBeNull();
  });

  it("uses the same DOI's ordered core authorList where the XML provides no attributable author roles", async () => {
    const doi = "10.1371/journal.pone.0020260";
    const author = [{ firstName: "Daniel P", lastName: "Zitterbart", fullName: "Zitterbart DP" }, { firstName: "Barbara", lastName: "Wienecke" },
      { collectiveName: "Observation Group" }, {}, { fullName: "Later Author" }];
    const noRoles = JATS.replace(OA.doi, doi).replace('contrib-type="author"', 'contrib-type="editor"');
    const calls = serve([[/search.*resultType=core/, () => epmc({ ...OA, doi, authorList: { author } })], [/fullTextXML/, () => xml(noRoles)]]);
    const full = await europePmcFullText(doi);
    expect(full?.authors).toEqual(["Daniel P Zitterbart", "Barbara Wienecke", "Observation Group"]);
    expect(calls).toHaveLength(2);
  });
});

describe("arXiv preprint full text", () => {
  it("reads arXiv identifiers only from arXiv DOIs", () => {
    expect(arxivIdFromDoi("10.48550/arxiv.2507.06185")).toBe("2507.06185");
    expect(arxivIdFromDoi("10.48550/arXiv.hep-th/9901001")).toBe("hep-th/9901001");
    expect(arxivIdFromDoi("10.1038/s41598-023-41032-5")).toBeUndefined();
    expect(arxivIdFromDoi("10.48550/arxiv.2507.06185/../x")).toBeUndefined();
  });

  it("parses the PDF with the import pipeline and keeps hidden instructions out of the evidence", async () => {
    const pdf = new Uint8Array(await readFile(new URL("../../documents/__tests__/fixtures/preprint-hidden.pdf", import.meta.url)));
    serve([[/^export\.arxiv\.org\/pdf\/2501\.00001$/, () => new Response(pdf, { headers: { "Content-Type": "application/pdf" } })]]);
    const full = await arxivFullText("2501.00001");
    expect(full!.text).toContain("recalled 18% more words");
    expect(full!.text).not.toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
    expect(full!.warnings.join("")).toMatch(/隐藏文字.*像写给 AI 的指令/);
  }, PDF_TIMEOUT);

  it("refuses responses that are not PDFs", async () => {
    serve([[/^export\.arxiv\.org\/pdf\//, () => new Response("<html>", { headers: { "Content-Type": "text/html" } })]]);
    await expect(arxivFullText("2501.00001")).rejects.toMatchObject({ code: "SOURCE_UNAVAILABLE" });
  });

  it("clips >160,000-character arXiv PDFs cleanly to MAX_FULLTEXT_CHARS instead of failing TEXT_TOO_LONG", async () => {
    // Build a valid multi-page uncompressed PDF containing ~175,000 extracted characters (> 160,000 import limit)
    const buildLongPdf = (pages: number, linesPerPage: number): Uint8Array<ArrayBuffer> => {
      const objects: string[] = [];
      const addObj = (body: string) => { objects.push(body); return objects.length; };
      const fontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
      const pageIds: number[] = [];
      const pagesIdPlaceholder = objects.length + 1 + pages * 2;
      const line = "Participants who slept seven hours recalled 18 percent more words in this controlled replication study. ";
      for (let p = 0; p < pages; p++) {
        const ops = ["BT /F1 6 Tf 12 780 Td 7 TL"];
        for (let l = 0; l < linesPerPage; l++) ops.push(`(Page ${p + 1} line ${l + 1}: ${line}) Tj T*`);
        ops.push("ET");
        const stream = ops.join("\n");
        const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
        const pageId = addObj(`<< /Type /Page /Parent ${pagesIdPlaceholder} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`);
        pageIds.push(pageId);
      }
      const pagesId = addObj(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`);
      expect(pagesId).toBe(pagesIdPlaceholder);
      const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);

      let out = "%PDF-1.4\n";
      const offsets: number[] = [0];
      objects.forEach((body, idx) => {
        offsets.push(Buffer.byteLength(out, "latin1"));
        out += `${idx + 1} 0 obj\n${body}\nendobj\n`;
      });
      const xrefOffset = Buffer.byteLength(out, "latin1");
      out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i <= objects.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
      out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
      const buf = Buffer.from(out, "latin1");
      const bytes = new Uint8Array(new ArrayBuffer(buf.byteLength));
      bytes.set(buf);
      return bytes;
    };

    const longPdf = buildLongPdf(22, 80);
    serve([[/^export\.arxiv\.org\/pdf\/2501\.99999$/, () => new Response(longPdf, { headers: { "Content-Type": "application/pdf" } })]]);
    const full = await arxivFullText("2501.99999");
    expect(full).not.toBeNull();
    expect(full!.kind).toBe("arxiv_fulltext");
    expect(full!.text.length).toBeGreaterThan(100_000);
    expect(full!.text.length).toBeLessThanOrEqual(MAX_FULLTEXT_CHARS);
    expect(full!.text).toContain("recalled 18 percent more words");
    expect(full!.warnings.join("")).toContain("只取前 150,000 个字符");
  }, PDF_TIMEOUT);
});

const publisherDoi = "10.1371/journal.pone.0000101";
const corpusHost = "corpus-prod.f505aadad1e46610c8f8563037eb3c4b.r2.cloudflarestorage.com";
const corpusUrl = `https://${corpusHost}/${publisherDoi}/1/pone.0000101.xml?signature=temporary`;
const jatsFor = (doi: string) => JATS.replace("10.1234/sleep", doi);
const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location } });

describe("PLOS publisher JATS", () => {
  it("uses just the official HTTPS manuscript link and one exact-article corpus download", async () => {
    const calls = serve([
      [/^journals\.plos\.org\/plosone\/article\/file\?id=10\.1371%2Fjournal\.pone\.0000101&type=manuscript$/, () => redirect(corpusUrl)],
      [/^corpus-prod\..*\/1\/pone\.0000101\.xml\?signature=temporary$/, () => xml(jatsFor(publisherDoi))],
    ]);
    const full = await plosFullText(publisherDoi);
    expect(full?.authors).toEqual(["Jane Smith"]);
    expect(full).toMatchObject({ kind: "plos_fulltext", title: "Sleep and recall", url: `https://journals.plos.org/plosone/article?id=${encodeURIComponent(publisherDoi)}` });
    expect(full?.warnings.join("")).toContain("PLOS 出版社");
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(full)).not.toContain("temporary");
  });

  it.each([
    corpusUrl.replace("https:", "http:"), corpusUrl.replace(corpusHost, corpusHost + ".example.org"),
    corpusUrl.replace(corpusHost, "user@" + corpusHost), corpusUrl.replace(corpusHost, corpusHost + ":444"),
    corpusUrl.replace("0000101/", "0000102/"), corpusUrl.replace("0000101.xml", "0000102.xml"),
    corpusUrl.replace("/1/", "/1/more/"), "not-an-absolute-url",
  ])("declines an unapproved download target without fetching it (case %#)", async (location) => {
    const calls = serve([[/journals\.plos\.org/, () => redirect(location)]]);
    await expect(plosFullText(publisherDoi)).rejects.toMatchObject({ code: "SOURCE_UNAVAILABLE" });
    expect(calls).toHaveLength(1);
  });

  it("rejects a second hop", async () => {
    const calls = serve([[/journals\.plos\.org/, () => redirect(corpusUrl)], [/^corpus-prod\./, () => redirect("https://example.org/other")]]);
    await expect(plosFullText(publisherDoi)).rejects.toMatchObject({ code: "SOURCE_UNAVAILABLE" });
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["10.9999/journal.pone.0000101"], ["10.1371/journal.zzzz.0000101"],
    ["10.1371/journal.pone.0000101.r001"], ["10.1371/journal.pone.0000101/other"],
  ])("skips unknown journal and non-article identifiers without any requests (%s)", async (id) => {
    const calls = serve([]);
    expect(await plosFullText(id)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it.each([
    JATS.replace("Unrelated reference text.", publisherDoi),
    JATS.replace("<body>", `<body><p>${publisherDoi}</p>`),
    JATS.replace("<sub-article>", `<sub-article><front><article-meta><article-id pub-id-type="doi">${publisherDoi}</article-id></article-meta></front>`),
    jatsFor(publisherDoi).replace('pub-id-type="doi"', 'pub-id-type="publisher-id"'),
    jatsFor(publisherDoi).replace("<title-group>", '<article-id pub-id-type="doi">10.1234/other</article-id><title-group>'),
    jatsFor(publisherDoi).replace(/<body>[\s\S]+?<\/body>/, "").replace("We studied sleep", SECTION),
  ])("requires an unambiguous primary JATS DOI and actual body text (case %#)", async (body) => {
    serve([[/journals\.plos\.org/, () => xml(body)]]);
    expect(await plosFullText(publisherDoi)).toBeNull();
  });

  it.each([
    () => new Response(JATS, { headers: { "Content-Type": "text/html" } }),
    () => new Response(JATS, { headers: { "Content-Type": "text/xml", "Content-Length": String(6 * 1024 * 1024 + 1) } }),
    () => new Response(new Uint8Array(6 * 1024 * 1024 + 1), { headers: { "Content-Type": "text/xml" } }),
  ])("limits the content type and both declared and streamed size (case %#)", async (badResponse) => {
    serve([[/journals\.plos\.org/, badResponse]]);
    await expect(plosFullText(publisherDoi)).rejects.toMatchObject({ code: "SOURCE_UNAVAILABLE" });
  });
});

describe("verified full text reuse", () => {
  const doi = (n: number) => "10.1371/journal.pone." + String(n).padStart(7, "0");
  const unavailable = () => new Response(null, { status: 503 });

  it("starts a publisher fallback when Europe PMC stalls and cancels the pending search after success", async () => {
    vi.useFakeTimers();
    const id = doi(211);
    let repositorySignal: AbortSignal | undefined;
    const fetcher = vi.fn(async (input: string, init: RequestInit) => {
      if (new URL(input).hostname === "journals.plos.org") return xml(jatsFor(id));
      repositorySignal = init.signal!;
      return new Promise<Response>((_resolve, reject) => repositorySignal!.addEventListener("abort", () => reject(repositorySignal!.reason), { once: true }));
    });
    vi.stubGlobal("fetch", fetcher);
    const task = fetchDoiEvidence(id);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await task).source.kind).toBe("plos_fulltext");
    expect(repositorySignal?.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("waits for a slow matching repository article when the publisher fallback fails", async () => {
    vi.useFakeTimers();
    const id = doi(212);
    let finish!: (response: Response) => void;
    const fetcher = vi.fn(async (input: string) => {
      if (new URL(input).hostname === "journals.plos.org") return unavailable();
      if (input.includes("fullTextXML")) return xml(jatsFor(id));
      return new Promise<Response>((resolve) => { finish = resolve; });
    });
    vi.stubGlobal("fetch", fetcher);
    const task = fetchDoiEvidence(id);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fetcher).toHaveBeenCalledTimes(2);
    finish(epmc({ ...OA, doi: id }));
    expect((await task).source.kind).toBe("europepmc_fulltext");
    expect((await fetchDoiEvidence(id)).source.kind).toBe("europepmc_fulltext");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("recovers from a repository outage, isolates DOI keys and returns the original provenance without new requests", async () => {
    const id = doi(201);
    const calls = serve([[/www\.ebi\.ac\.uk/, unavailable], [/journals\.plos\.org/, () => xml(jatsFor(id))],
      [/api\.crossref\.org/, () => Response.json({ message: { DOI: id, abstract: "A short database-only abstract." } })]]);
    const first = await fetchDoiEvidence(id);
    expect(calls).toHaveLength(2);
    const metadata = structuredClone(first.source);
    expect(metadata).toMatchObject({ kind: "plos_fulltext", scope: "full_text", doi: id, authors: ["Jane Smith"] });
    expect(first.warnings.join("")).not.toContain("改用数据库摘要");
    first.warnings.push("local mutation");
    first.source.title = "local mutation";
    first.source.authors!.push("local mutation");
    const hit = await fetchDoiEvidence(`https://doi.org/${id.toUpperCase()}`);
    expect(hit.source).toEqual(metadata);
    hit.source.authors!.splice(0);
    expect((await fetchDoiEvidence(id)).source.authors).toEqual(["Jane Smith"]);
    expect(hit.warnings).not.toContain("local mutation");
    expect(hit.text).toEqual(first.text);
    await expect(fetchDoiEvidence(id, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(2);
    const abstract = await fetchDoiEvidence(id, undefined, { fullText: false });
    expect(abstract.source.scope).toBe("abstract");
    expect(calls).toHaveLength(3);
    await expect(fetchDoiEvidence(doi(202))).rejects.toMatchObject({ code: "SOURCE_UNAVAILABLE" });
  });

  it("retries the next time after a mismatch and abstract fallback", async () => {
    const id = doi(203);
    let expectedId = doi(204);
    const calls = serve([[/www\.ebi\.ac\.uk/, unavailable], [/journals\.plos\.org/, () => xml(jatsFor(expectedId))],
      [/^pmc\.ncbi\.nlm\.nih\.gov\/tools\/idconv\//, () => Response.json({ status: "ok", records: [] })],
      [/api\.crossref\.org/, () => Response.json({ message: { DOI: id, abstract: "A short database-only abstract." } })]]);
    expect((await fetchDoiEvidence(id)).source.scope).toBe("abstract");
    expectedId = id;
    expect((await fetchDoiEvidence(id)).source.kind).toBe("plos_fulltext");
    expect(calls.map(call => call.split("/")[0])).toEqual([
      "www.ebi.ac.uk", "journals.plos.org", "pmc.ncbi.nlm.nih.gov", "api.crossref.org",
      "www.ebi.ac.uk", "journals.plos.org",
    ]);
  });

  it("aborts an ongoing read without caching it or fetching an abstract; an independent request can retry", async () => {
    const id = doi(205);
    const controller = new AbortController();
    let publisherStarted!: () => void;
    let finish!: (response: Response) => void;
    const started = new Promise<void>((resolve) => { publisherStarted = resolve; });
    const fetcher = vi.fn(async (input: string) => {
      if (new URL(input).hostname === "www.ebi.ac.uk") return unavailable();
      publisherStarted();
      return new Promise<Response>((resolve) => { finish = resolve; });
    });
    vi.stubGlobal("fetch", fetcher);
    const task = fetchDoiEvidence(id, controller.signal);
    await started;
    controller.abort();
    await expect(task).rejects.toMatchObject({ name: "AbortError" });
    finish(xml(jatsFor(id)));
    expect(fetcher).toHaveBeenCalledTimes(2);
    const retry = serve([[/www\.ebi\.ac\.uk/, unavailable], [/journals\.plos\.org/, () => xml(jatsFor(id))]]);
    expect((await fetchDoiEvidence(id)).source.kind).toBe("plos_fulltext");
    expect(retry).toHaveLength(2);
  });

  it("expires entries after 15 minutes and caps the cache at 32 articles", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      return url.hostname === "www.ebi.ac.uk" ? unavailable() : xml(jatsFor(url.searchParams.get("id")!));
    });
    vi.stubGlobal("fetch", fetcher);
    const ids = Array.from({ length: 33 }, (_, i) => doi(i + 301));
    for (const id of ids) await fetchDoiEvidence(id);
    const coldCalls = fetcher.mock.calls.length;
    await fetchDoiEvidence(ids[1]);
    expect(fetcher).toHaveBeenCalledTimes(coldCalls);
    await fetchDoiEvidence(ids[0]);
    expect(fetcher).toHaveBeenCalledTimes(coldCalls + 2);
    vi.setSystemTime(Date.now() + 15 * 60_000);
    await fetchDoiEvidence(ids[1]);
    expect(fetcher).toHaveBeenCalledTimes(coldCalls + 4);
  });
});

describe("DOI evidence with open full text first", () => {
  const crossref = (message: Record<string, unknown>) => Response.json({ message: { DOI: "10.1234/sleep", title: ["Sleep and recall"], ...message } });

  it.each([true, false])("uses Crossref's existing byline for formal JATS only after a matching DOI (match %s)", async (same) => {
    const doi = `10.1234/metadata-${same}`;
    serve([[/api\.crossref\.org/, () => crossref({ DOI: same ? doi : "10.1234/another", author: [{ family: "Author", given: "First" }] })],
      [/search/, () => epmc({ ...OA, doi })], [/fullTextXML/, () => xml(JATS.replace(OA.doi, doi).replace('contrib-type="author"', 'contrib-type="editor"'))]]);
    const { source } = await fetchDoiEvidence(doi);
    expect(source.kind).toBe("europepmc_fulltext");
    expect(source.authors).toEqual(same ? ["First Author"] : undefined);
  });

  it("prefers Europe PMC full text over the Crossref abstract", async () => {
    serve([
      [/^api\.crossref\.org\/works\//, () => crossref({ abstract: "<jats:p>Short abstract about sleep.</jats:p>" })],
      [/^www\.ebi\.ac\.uk\/.*\/search/, () => epmc(OA)],
      [/^www\.ebi\.ac\.uk\/.*\/fullTextXML/, () => xml(JATS)],
    ]);
    const evidence = await fetchDoiEvidence("10.1234/sleep");
    expect(evidence.source).toMatchObject({ kind: "europepmc_fulltext", scope: "full_text", title: "Sleep and recall", label: "Europe PMC 开放全文" });
    expect(evidence.text).toContain("## Results");
  });

  it("falls back to the abstract when there is no open full text, and says so when the attempt failed", async () => {
    serve([
      [/^api\.crossref\.org\/works\//, () => crossref({ DOI: "10.1234/abstract", abstract: "<jats:p>Short abstract about sleep and memory.</jats:p>" })],
      [/^www\.ebi\.ac\.uk\/.*\/search/, () => new Response("busy", { status: 503 })],
    ]);
    const evidence = await fetchDoiEvidence("10.1234/abstract");
    expect(evidence.source).toMatchObject({ kind: "crossref_abstract", scope: "abstract" });
    expect(evidence.warnings.join("")).toContain("开放全文获取未完成");
  });

  it("uses the arXiv preprint the publisher registered when the published version has no open full text", async () => {
    const pdf = new Uint8Array(await readFile(new URL("../../documents/__tests__/fixtures/preprint-hidden.pdf", import.meta.url)));
    serve([
      [/^api\.crossref\.org\/works\//, () => crossref({ DOI: "10.1234/preprint", author: [{ family: "Published Author" }], relation: { "has-preprint": [{ "id-type": "doi", id: "10.48550/arXiv.2501.00001", "asserted-by": "subject" }] } })],
      [/^www\.ebi\.ac\.uk\/.*\/search/, () => Response.json({ resultList: { result: [] } })],
      [/^pmc\.ncbi\.nlm\.nih\.gov\/tools\/idconv\//, () => Response.json({ status: "ok", records: [] })],
      [/^export\.arxiv\.org\/pdf\/2501\.00001$/, () => new Response(pdf, { headers: { "Content-Type": "application/pdf" } })],
    ]);
    const evidence = await fetchDoiEvidence("10.1234/preprint");
    expect(evidence.source).toMatchObject({ kind: "arxiv_fulltext", scope: "full_text", url: "https://arxiv.org/abs/2501.00001" });
    expect(evidence.source.authors).toBeUndefined();
    expect(evidence.warnings.join("")).toContain("正式发表版本没有可读取的开放全文");
    expect(evidence.warnings.join("")).toContain("预印本 2501.00001");
  }, PDF_TIMEOUT);

  it("truthfully notes formal OA fetch failure when falling back to a publisher-registered arXiv preprint", async () => {
    const pdf = new Uint8Array(await readFile(new URL("../../documents/__tests__/fixtures/preprint-hidden.pdf", import.meta.url)));
    serve([
      [/^api\.crossref\.org\/works\//, () => crossref({ DOI: "10.1234/preprint-fail", relation: { "has-preprint": [{ "id-type": "doi", id: "10.48550/arXiv.2501.00002" }] } })],
      [/^www\.ebi\.ac\.uk\/.*\/search/, () => new Response("gateway timeout", { status: 504 })],
      [/^export\.arxiv\.org\/pdf\/2501\.00002$/, () => new Response(pdf, { headers: { "Content-Type": "application/pdf" } })],
    ]);
    const evidence = await fetchDoiEvidence("10.1234/preprint-fail");
    expect(evidence.source).toMatchObject({ kind: "arxiv_fulltext", scope: "full_text", url: "https://arxiv.org/abs/2501.00002" });
    expect(evidence.warnings.join("")).toContain("开放全文获取失败或超时");
    expect(evidence.warnings.join("")).toContain("预印本 2501.00002");
    expect(evidence.warnings.join("")).not.toContain("正式发表版本没有可读取的开放全文");
  }, PDF_TIMEOUT);

  it("gives Europe PMC search retry a full per-attempt budget instead of starving attempt 1 after a 10s connect timeout", async () => {
    vi.useFakeTimers();
    let searchAttempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname.includes("/search")) {
        searchAttempts++;
        if (searchAttempts === 1) {
          await new Promise((resolve) => setTimeout(resolve, 10_000));
          throw new TypeError("connect timeout", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
        }
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return epmc(OA);
      }
      return xml(JATS);
    }));
    const pending = europePmcFullText("10.1234/sleep");
    await vi.advanceTimersByTimeAsync(15_500);
    const full = await pending;
    expect(searchAttempts).toBe(2);
    expect(full).toMatchObject({ kind: "europepmc_fulltext", url: "https://europepmc.org/article/PMC/PMC123456" });
  });
});
