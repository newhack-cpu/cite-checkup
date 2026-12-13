import { afterEach, expect, it, vi } from "vitest";
import { repositoryOrPlosFullText, type FullText } from "../fulltext";
import { raceVerifiedArticles, type ArticleReader } from "../verified-race";
import { shareArticle } from "../shared-article";

const doi = "10.1371/journal.pone.9999001";
const article: FullText = {
  kind: "pmc_oa_fulltext",
  text: "Synthetic verified article body.",
  authors: ["Test Author"],
  url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC9999001/",
  warnings: ["synthetic"],
};
const answer = (value: FullText | null) =>
  vi.fn<ArticleReader>().mockResolvedValue(value);
const stalled = () => vi.fn<ArticleReader>(
  () => new Promise<FullText | null>(() => {}),
);

function deferred() {
  let resolve!: (value: FullText | null) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<FullText | null>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("does not start another reader after a fast success", async () => {
  vi.useFakeTimers();
  const backup = answer(article);
  const third = answer(article);
  expect(await raceVerifiedArticles(doi, undefined,
    answer(article), backup, third)).toBe(article);
  expect(backup).not.toHaveBeenCalled();
  expect(third).not.toHaveBeenCalled();
  expect(await raceVerifiedArticles(doi, undefined,
    answer(null), backup, third)).toBe(article);
  expect(backup).toHaveBeenCalledTimes(1);
  expect(third).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("starts the third reader immediately after two misses", async () => {
  vi.useFakeTimers();
  const third = answer(article);
  const result = await raceVerifiedArticles(doi, undefined,
    answer(null), answer(null), third);
  expect(result).toBe(article);
  expect(third).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("staggers stalled readers and cancels both losers", async () => {
  vi.useFakeTimers();
  const first = stalled();
  const second = stalled();
  const third = answer(article);
  const result = raceVerifiedArticles(doi, undefined, first, second, third);
  expect(first).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1499);
  expect(second).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(second).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1499);
  expect(third).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toBe(article);
  expect(third).toHaveBeenCalledTimes(1);
  expect(first.mock.calls[0][1].aborted).toBe(true);
  expect(second.mock.calls[0][1].aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the primary eligible while the backup is running", async () => {
  vi.useFakeTimers();
  const first = deferred();
  const second = stalled();
  const third = answer(article);
  const result = raceVerifiedArticles(doi, undefined,
    () => first.promise, second, third);
  await vi.advanceTimersByTimeAsync(1500);
  first.resolve(article);
  expect(await result).toBe(article);
  expect(second.mock.calls[0][1].aborted).toBe(true);
  expect(third).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("distinguishes all misses, incomplete reads, and recovery", async () => {
  const bad = vi.fn<ArticleReader>().mockRejectedValue(new Error("offline"));
  const none = answer(null);
  expect(await raceVerifiedArticles(doi, undefined, none, none)).toBeNull();
  expect(await raceVerifiedArticles(doi, undefined,
    none, none, none)).toBeNull();
  await expect(raceVerifiedArticles(doi, undefined,
    bad, none, none)).rejects.toBeInstanceOf(AggregateError);
  await expect(raceVerifiedArticles(doi, undefined,
    none, bad)).rejects.toBeInstanceOf(AggregateError);
  expect(await raceVerifiedArticles(doi, undefined,
    bad, none, answer(article))).toBe(article);
});

it("cancels promptly even if a reader ignores abort", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const reason = new DOMException("cancelled", "AbortError");
  const first = stalled();
  const second = stalled();
  const third = stalled();
  const result = raceVerifiedArticles(doi, controller.signal,
    first, second, third);
  controller.abort(reason);
  await expect(result).rejects.toBe(reason);
  expect(first.mock.calls[0][1].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(second).not.toHaveBeenCalled();
  expect(third).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  await expect(raceVerifiedArticles(doi, controller.signal,
    first, second, third)).rejects.toBe(reason);
  expect(first).toHaveBeenCalledTimes(1);
});

it("propagates a parent timeout during the final race", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const reason = new DOMException("deadline", "TimeoutError");
  const third = stalled();
  const result = raceVerifiedArticles(doi, controller.signal,
    answer(null), answer(null), third);
  await vi.advanceTimersByTimeAsync(0);
  expect(third).toHaveBeenCalledTimes(1);
  controller.abort(reason);
  await expect(result).rejects.toBe(reason);
  expect(third.mock.calls[0][1].aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("reaches the fixed PMC converter through the PLOS entry point", async () => {
  const controller = new AbortController();
  const hosts: string[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    hosts.push(url.hostname);
    if (url.hostname === "www.ebi.ac.uk") {
      return Response.json({ resultList: { result: [] } });
    }
    if (url.hostname === "pmc.ncbi.nlm.nih.gov") controller.abort();
    return new Response(null, { status: 404 });
  }));
  await expect(repositoryOrPlosFullText(doi, controller.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(hosts).toEqual([
    "www.ebi.ac.uk", "journals.plos.org", "pmc.ncbi.nlm.nih.gov",
  ]);
});

it("shares a read without sharing caller cancellation", async () => {
  const job = deferred();
  const read = vi.fn<ArticleReader>(() => job.promise);
  const shared = shareArticle(read);
  const a = new AbortController();
  const b = new AbortController();
  const first = shared(doi, a.signal);
  const second = shared(doi, b.signal);
  expect(read).toHaveBeenCalledTimes(1);
  a.abort();
  await expect(first).rejects.toBe(a.signal.reason);
  expect(read.mock.calls[0][1].aborted).toBe(false);
  job.resolve(article);
  expect(await second).toEqual(article);
});

it("releases the last subscriber and ignores stale completion", async () => {
  const old = deferred();
  const fresh = deferred();
  const read = vi.fn<ArticleReader>()
    .mockImplementationOnce(() => old.promise)
    .mockImplementationOnce(() => fresh.promise);
  const shared = shareArticle(read);
  const caller = new AbortController();
  const abandoned = shared(doi, caller.signal);
  caller.abort();
  const next = shared(doi);
  await expect(abandoned).rejects.toBe(caller.signal.reason);
  expect(read.mock.calls[0][1].aborted).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  old.resolve(null);
  await old.promise;
  await Promise.resolve();
  const joined = shared(doi);
  expect(read).toHaveBeenCalledTimes(2);
  fresh.resolve(article);
  expect(await next).toEqual(article);
  expect(await joined).toEqual(article);
});

it("gives late subscribers a new deadline without stranding previous subscribers", async () => {
  vi.useFakeTimers();
  const first = deferred(), second = deferred();
  const reader = vi.fn<ArticleReader>().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
  const share = shareArticle(reader);
  const early = share(doi);
  await vi.advanceTimersByTimeAsync(20_900);
  const late = share(doi);
  expect(reader).toHaveBeenCalledTimes(2);
  first.resolve(null);
  expect(await early).toBeNull();
  const another = share(doi);
  expect(reader).toHaveBeenCalledTimes(2);
  second.resolve(article);
  expect(await late).toEqual(article);
  expect(await another).toEqual(article);
});

it("cancels a losing response body, not only the request that delivered its headers", async () => {
  vi.useFakeTimers();
  const cancelled = vi.fn();
  const stream = new ReadableStream<Uint8Array>({ cancel: cancelled });
  const started: string[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async input => {
    const host = new URL(String(input)).hostname;
    started.push(host);
    if (host === "www.ebi.ac.uk") return new Response(stream, { headers: { "content-type": "application/json" } });
    if (host === "journals.plos.org") {
      const xml = '<article><front><article-meta><article-id pub-id-type="doi">' + doi +
        '</article-id></article-meta></front><body><p>' + "Study. ".repeat(100) + "</p></body></article>";
      return new Response(xml, { headers: { "content-type": "application/xml" } });
    }
    throw new Error("Unexpected provider");
  }));
  const output = repositoryOrPlosFullText(doi);
  await vi.advanceTimersByTimeAsync(1_500);
  expect((await output)?.kind).toBe("plos_fulltext");
  expect(started).toEqual(["www.ebi.ac.uk", "journals.plos.org"]);
  expect(cancelled).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("isolates results, different DOIs, and failed reads", async () => {
  const read = answer(article);
  const shared = shareArticle(read);
  const [one, two] = await Promise.all([
    shared(doi), shared(doi), shared("10.5555/synthetic-other"),
  ]);
  expect(read).toHaveBeenCalledTimes(2);
  one!.authors!.push("local");
  one!.warnings.push("local");
  expect(two).toEqual(article);
  expect(two!.authors).not.toContain("local");
  expect(two!.warnings).not.toContain("local");
  read.mockRejectedValueOnce(new Error("offline"));
  await expect(shared(doi)).rejects.toThrow("offline");
  expect(await shared(doi)).toEqual(article);
  expect(read).toHaveBeenCalledTimes(4);
});
