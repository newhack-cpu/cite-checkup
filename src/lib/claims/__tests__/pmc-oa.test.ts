import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchDoiEvidence } from "../sources";
import { pmcOaFullText, repositoryOrPmcFullText } from "../fulltext";

const doi = "10.5555/recovery-031";
const pmcid = "PMC1234567";
const version = { pmcid: pmcid + ".3", doi, current: true };
const mapping = { pmcid, doi, "requested-id": doi, versions: [{ ...version, current: false, pmcid: pmcid + ".1" }, version] };
const meta = { pmcid, doi, version: 3, is_pmc_openaccess: true, is_manuscript: false, is_retracted: false };
const passage = "Participants were independently assessed during the study. ".repeat(12);
const xml = (id = doi, hasBody = true) => `<article><front><article-meta><article-id pub-id-type="doi">${id}</article-id><abstract><p>${passage}</p></abstract></article-meta></front><body>${hasBody ? "<p>" + passage + "</p>" : ""}</body><back><ref-list><ref>${doi}</ref></ref-list></back></article>`;
const binary = (text: string) => new Response(text, { headers: { "Content-Type": "binary/octet-stream" } });
function start(row: unknown = mapping, metadata: unknown = meta, body = xml()) {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, options) => {
    const url = new URL(String(input));
    if (options?.redirect !== "error") throw new Error("Unexpected redirect handling");
    if (url.hostname === "api.crossref.org") return Response.json({ message: { DOI: doi, abstract: "Abstract reports an independent assessment." } });
    if (url.hostname === "www.ebi.ac.uk") return Response.json({ resultList: { result: [] } });
    if (url.hostname === "pmc.ncbi.nlm.nih.gov") return Response.json({ status: "ok", records: row === null ? [] : [row] });
    if (url.hostname !== "pmc-oa-opendata.s3.amazonaws.com") throw new Error("Unknown repository");
    if (url.pathname === "/PMC1234567.3/PMC1234567.3.json") return binary(JSON.stringify(metadata));
    if (url.pathname === "/PMC1234567.3/PMC1234567.3.xml") return binary(body);
    throw new Error("Wrong object version");
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("versioned PMC open access recovery", () => {
  it("keeps an ordinary unmapped DOI distinct from an unavailable service", async () => {
    start(null);
    const evidence = await fetchDoiEvidence(doi);
    expect(evidence.source.scope).toBe("abstract");
    expect(evidence.warnings.join("")).not.toContain("未完成");
  });

  it.each([{}, { status: "error", errmsg: "temporary lookup failure" }, { doi: "10.5555/different" },
    { ...mapping, pmcid: "PMC123/other" }, { ...mapping, versions: [version, version] },
    { ...mapping, versions: [{ ...version, current: false }] },
    { ...mapping, versions: [{ ...version, pmcid: "PMC987.3" }] }])("rejects malformed or ambiguous mapping %j", async row => {
    const fetcher = start(row);
    const evidence = await fetchDoiEvidence(doi);
    expect(evidence.source.scope).toBe("abstract");
    expect(evidence.warnings.join("")).toContain("开放全文获取未完成");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each([{ is_manuscript: true }, { is_pmc_openaccess: false }, { is_retracted: true },
    { version: 1 }, { pmcid: "PMC333" }, { doi: "10.5555/wrong" }])("does not download disallowed XML %j", async change => {
    const fetcher = start(mapping, { ...meta, ...change });
    expect(await pmcOaFullText(doi).catch(() => null)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([xml("10.5555/citing-article"), xml(doi, false)])("requires both the primary DOI and a real body", async body => {
    start(mapping, meta, body);
    await expect(pmcOaFullText(doi)).rejects.toMatchObject({ code: "SOURCE_UNAVAILABLE" });
  });
  it("rejects oversized storage objects", async () => {
    start(mapping, meta, "x".repeat(6 * 1024 * 1024 + 1));
    await expect(pmcOaFullText(doi)).rejects.toMatchObject({ code: "SOURCE_UNAVAILABLE" });
  });
  it("does not start the backup after caller cancellation", async () => {
    const controller = new AbortController();
    const fetcher = start().mockImplementationOnce(() => new Promise<Response>(() => {}));
    const pending = repositoryOrPmcFullText(doi, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("preserves time for the abstract when both sources stall", async () => {
    vi.useFakeTimers();
    const fetcher = start();
    const ordinary = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((input, init) => String(input).includes("api.crossref.org")
      ? ordinary(input, init) : new Promise<Response>(() => {}));
    const task = fetchDoiEvidence(doi);
    await vi.advanceTimersByTimeAsync(22000);
    expect((await task).source.scope).toBe("abstract");
  });
  it("cancels a stalled primary, returns the current XML and caches only the checked text", async () => {
    vi.useFakeTimers();
    let primary: AbortSignal | null | undefined;
    const fetcher = start();
    const ordinary = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((input, init) => {
      if (!String(input).includes("www.ebi.ac.uk")) return ordinary(input, init);
      primary = init?.signal;
      return new Promise<Response>(() => {});
    });
    const task = fetchDoiEvidence(doi);
    await vi.advanceTimersByTimeAsync(1600);
    const evidence = await task;
    expect(evidence.source).toMatchObject({ kind: "pmc_oa_fulltext", scope: "full_text", doi });
    expect(evidence.warnings.join("")).toContain("PMC1234567.3");
    expect(primary?.aborted).toBe(true);
    const before = fetcher.mock.calls.length;
    expect(await fetchDoiEvidence(doi)).toEqual(evidence);
    expect(fetcher).toHaveBeenCalledTimes(before);
    expect((await fetchDoiEvidence(doi, undefined, { fullText: false })).source.scope).toBe("abstract");
  });
});
