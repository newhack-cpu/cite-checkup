import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import audit from "../../../../eval/competition-review-2026-10-14/code-audit/edge-case-results.json";
import { parseReference } from "../extract";
import type { CrossrefItem } from "../sources/crossref";
import type { ParsedRef } from "../types";
import v6Response from "./fixtures/crossref-v6-2026-10-14.json";

const authors = [
  { family: "LeCun", given: "Yann" },
  { family: "Bengio", given: "Yoshua" },
  { family: "Hinton", given: "Geoffrey" },
];
const record: CrossrefItem = {
  DOI: "10.9999/regression",
  title: ["Deep learning"],
  author: authors,
  issued: { "date-parts": [[2015]] },
  "container-title": ["Nature"],
  type: "journal-article",
};

function raw(id: string) {
  const item = audit.results.find((r) => r.id === id);
  if (!item) throw new Error(`Missing audit fixture: ${id}`);
  return item.raw;
}

function fixture(
  item = record,
  options: { oaStatus?: number; retracted?: boolean; searchItems?: CrossrefItem[] } = {},
) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    calls.push(url.hostname + url.pathname);
    if (url.hostname === "api.crossref.org") {
      if (url.pathname === "/journals") return Response.json({ message: { items: [] } });
      return Response.json({ message: url.pathname === "/works" ? { items: options.searchItems ?? [] } : item });
    }
    if (url.hostname === "api.openalex.org") {
      if (options.oaStatus) return new Response("{}", { status: options.oaStatus });
      if (url.pathname === "/works") return Response.json({ results: [] });
      return Response.json({
        id: "https://openalex.org/W1", doi: `https://doi.org/${item.DOI}`,
        title: item.title?.[0], is_retracted: options.retracted ?? false,
      });
    }
    throw new Error(`Unexpected fixture request: ${url.hostname}`);
  });
  return calls;
}

async function check(text: string, budget = 20) {
  const { verifyReference } = await import("../verify");
  return verifyReference(parseReference(text, 1), { openalexBudget: { left: budget } });
}

// The first import has Vite transform the engine's whole dependency graph; under a busy parallel run that can exceed the default 5 s.
// Load it once up front with a longer limit; each test's re-import after vi.resetModules() then reuses the transformed code.
const IMPORT_TIMEOUT = 30_000;
beforeAll(async () => { await import("../verify"); }, IMPORT_TIMEOUT);

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe("verified requires consistent cited fields", () => {
  it("verifies Benjamini 1995 using the captured Crossref response including an untitled issue", async () => {
    fixture(v6Response.message.items[0], { searchItems: v6Response.message.items });
    const result = await check("Benjamini, Y., & Hochberg, Y. (1995). Controlling the false discovery rate: A practical and powerful approach to multiple testing. Journal of the Royal Statistical Society: Series B (Methodological), 57(1), 289–300.");
    expect(result.verdict).toBe("verified");
    expect(result.matchStatus).toBe("confirmed");
    expect(result.match?.doi).toBe("10.1111/j.2517-6161.1995.tb02031.x");
    expect(result.issues).toEqual([]);
  });

  it("does not verify an explicit title mismatch even when the DOI identifies the work", async () => {
    fixture({ ...record, DOI: "10.9999/audit-title", title: ["Alpha beta gamma delta epsilon zeta eta theta iota kappa"] });
    const result = await check(raw("title-mismatch-can-be-verified"));
    expect(result.verdict).toBe("mismatch");
    expect(result.matchStatus).toBe("confirmed");
    expect(result.fields.find((f) => f.field === "title")?.status).toBe("mismatch");
    expect(result.issues.some((i) => i.includes("题名"))).toBe(true);
  });

  it("reports swapping the second and third authors", async () => {
    fixture({ ...record, DOI: "10.9999/audit-order" });
    const result = await check(raw("second-third-author-order-not-detected"));
    expect(result.verdict).toBe("mismatch");
    expect(result.issues.some((i) => i.includes("作者顺序"))).toBe(true);
  });

  it("reports invented coauthors despite a correct first author", async () => {
    fixture({ ...record, DOI: "10.9999/audit-authors" });
    const result = await check(raw("invented-coauthors-not-detected"));
    expect(result.verdict).toBe("mismatch");
    expect(result.issues.some((i) => i.includes("作者"))).toBe(true);
  });

  it("does not find a fake author in the title instead of the author segment", async () => {
    fixture({ ...record, title: ["LeCun method for deep learning"] });
    const result = await check("Smith, J. (2015). LeCun method for deep learning. Nature, 521(7553), 436-444. DOI: 10.9999/regression");
    expect(result.verdict).toBe("mismatch");
    expect(result.fields.find((f) => f.field === "authors")?.status).toBe("mismatch");
  });

  it.each([
    "LeCun, Y., Bengio, Y., & Hinton, G. (2015). Deep learning. Nature, 521(7553), 436-444.",
    "LECUN Y, BENGIO Y, HINTON G. Deep learning[J]. Nature, 2015, 521(7553): 436-444.",
    'Y. LeCun, Y. Bengio, and G. Hinton, "Deep learning," Nature, vol. 521, no. 7553, pp. 436-444, 2015.',
    "LeCun, Y., et al. (2015). Deep learning. Nature, 521(7553), 436-444.",
    "LECUN Y, et al. Deep learning[J]. Nature, 2015, 521(7553): 436-444.",
    'Y. LeCun et al., "Deep learning," Nature, vol. 521, pp. 436-444, 2015.',
  ])("preserves common citation and omitted-author formats: %s", async (text) => {
    fixture();
    const result = await check(`${text} DOI: 10.9999/regression`);
    expect(result.verdict).toBe("verified");
    expect(result.fields.find((f) => f.field === "authors")?.status).toBe("match");
  });
});

describe("candidate identity", () => {
  const NEAR = "LeCun, Y., et al. (2015). Alpha beta gamma delta. Nature, 521(7553), 436-444.";
  const nearRecord = { ...record, title: ["Alpha beta gamma delta epsilon zeta eta theta"] };

  /** 引文 DOI 的三种情况：Crossref 里是另一篇、doi.org 未注册；整条检索都返回同一篇相近候选 */
  function doiFixture(doiRecord: CrossrefItem | undefined) {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.hostname === "api.crossref.org") {
        if (url.pathname === "/journals") return Response.json({ message: { items: [] } });
        if (url.pathname === "/works") return Response.json({ message: { items: [nearRecord] } });
        return doiRecord ? Response.json({ message: doiRecord }) : new Response("Resource not found.", { status: 404 });
      }
      if (url.hostname === "doi.org") return Response.json([{ DOI: "10.9999/missing", status: "DOI does not exist" }]);
      if (url.hostname === "api.openalex.org") return Response.json({ results: [] });
      throw new Error(`Unexpected fixture request: ${url.hostname}`);
    });
  }

  it.each([20, 0])("reports a nearby record as a near match, not as wrong information (budget %s)", async (budget) => {
    fixture(record, { searchItems: [nearRecord] });
    const result = await check(NEAR, budget);
    expect(result.verdict).toBe("near_match");
    expect(result.matchStatus).toBe("candidate");
    expect(result.issues).toEqual([]);
    expect(result.summary).toContain("不能确认是同一篇");
    expect(result.match?.title).toBe("Alpha beta gamma delta epsilon zeta eta theta");
    expect(result.suggestion).toContain("Alpha beta gamma delta epsilon zeta eta theta");
  });

  it("keeps an unregistered DOI as wrong information even when a near candidate exists", async () => {
    doiFixture(undefined);
    const result = await check(`${NEAR} https://doi.org/10.9999/missing`);
    expect(result.verdict).toBe("mismatch");
    expect(result.matchStatus).toBe("candidate");
    expect(result.issues.join("")).toContain("查无注册记录");
    expect(result.summary).toContain("DOI 不存在");
  });

  it("keeps a DOI that points to another work as wrong information even when a near candidate exists", async () => {
    doiFixture({ ...record, DOI: "10.9999/other", title: ["Soil microbial respiration under drought"], author: [{ family: "Okafor", given: "Chidi" }] });
    const result = await check(`${NEAR} https://doi.org/10.9999/other`);
    expect(result.verdict).toBe("mismatch");
    expect(result.matchStatus).toBe("candidate");
    expect(result.issues.join("")).toContain("实际指向");
    expect(result.summary).toContain("张冠李戴");
  });

  it("keeps a wrong DOI as wrong information when the search was cut short", async () => {
    doiFixture(undefined);
    const result = await check(`${NEAR} https://doi.org/10.9999/missing`, 0);
    expect(result.verdict).toBe("mismatch");
    expect(result.summary).toContain("DOI 有误");
    expect(result.notes.join("")).toContain("额度已用完");
  });

  it("marks a verified record as confirmed", async () => {
    fixture();
    const result = await check("LeCun, Y., et al. (2015). Deep learning. Nature, 521(7553), 436-444. DOI: 10.9999/regression");
    expect(result.verdict).toBe("verified");
    expect(result.matchStatus).toBe("confirmed");
  });
});

describe("retraction evidence", () => {
  it("recognizes a Crossref RETRACTED prefix without update metadata", async () => {
    fixture({ ...record, DOI: "10.9999/audit-retraction", title: ["RETRACTED: Deep learning"] });
    const result = await check(raw("crossref-retracted-prefix-without-update-metadata"));
    expect(result.verdict).toBe("retracted");
    expect(result.match?.retraction?.source).toBe("crossref-title");
  });

  it("checks OpenAlex retraction evidence even when Crossref found the DOI", async () => {
    fixture(record, { retracted: true });
    const result = await check("LeCun, Y., et al. (2015). Deep learning. Nature, 521(7553), 436-444. DOI: 10.9999/regression");
    expect(result.verdict).toBe("retracted");
    expect(result.match?.retraction?.source).toBe("openalex");
  });

  it("keeps matched bibliographic evidence when the supplementary source is unavailable", async () => {
    fixture(record, { oaStatus: 403 });
    const result = await check("LeCun, Y., et al. (2015). Deep learning. Nature, 521(7553), 436-444. DOI: 10.9999/regression");
    expect(result.verdict).toBe("verified");
    expect(result.match?.title).toBe("Deep learning");
    expect(result.notes.some((i) => /撤稿.*未完成/.test(i))).toBe(true);
    expect(result.summary).toMatch(/撤稿.*未完成/);
    expect(result.steps.some((s) => s.action === "openalex_lookup" && !s.ok)).toBe(true);
  });

  it("marks a missing supplementary record as incomplete retraction verification", async () => {
    fixture(record, { oaStatus: 404 });
    const result = await check("LeCun, Y., et al. (2015). Deep learning. Nature, 521(7553), 436-444. DOI: 10.9999/regression");
    expect(result.verdict).toBe("verified");
    expect(result.notes.some((i) => /撤稿.*未完成/.test(i))).toBe(true);
  });

  it("keeps an expression of concern separate from a retraction", async () => {
    fixture({ ...record, "updated-by": [{ type: "expression_of_concern", DOI: "10.9999/notice", source: "publisher" }] });
    const result = await check("LeCun, Y., et al. (2015). Deep learning. Nature, 521(7553), 436-444. DOI: 10.9999/regression");
    expect(result.verdict).toBe("concern");
    expect(result.summary).not.toContain("已被撤稿");
  });

  it("does not label a study about retractions as retracted", async () => {
    fixture({ ...record, title: ["Retraction practices in scientific publishing"] });
    const result = await check("LeCun, Y., et al. (2015). Retraction practices in scientific publishing. Nature, 521(7553), 436-444. DOI: 10.9999/regression");
    expect(result.verdict).toBe("verified");
  });

  it("does not adopt a retraction flag from another DOI", async () => {
    vi.stubGlobal("fetch", async (input: string) => new URL(input).hostname === "api.crossref.org"
      ? Response.json({ message: record })
      : Response.json({ title: "Another work", doi: "https://doi.org/10.9999/another", is_retracted: true }));
    const result = await check("LeCun, Y., et al. (2015). Deep learning. Nature, 521(7553), 436-444. DOI: 10.9999/regression");
    expect(result.verdict).toBe("verified");
    expect(result.notes.some((i) => /撤稿.*未完成/.test(i))).toBe(true);
  });

  // 2026-10-17：OpenAlex 把 arXiv 的 10.48550/arxiv.1706.03762 归在登记 DOI 为 10.65215/2q58a426 的合并记录下（年份写成 2025）
  function mergedFixture(merged: Record<string, unknown>) {
    vi.stubGlobal("fetch", async (input: string) => new URL(input).hostname === "api.crossref.org"
      ? Response.json({ message: record })
      : Response.json({
        id: "https://openalex.org/W2626778328", doi: "https://doi.org/10.65215/2q58a426", title: "Deep learning",
        authorships: [{ author: { display_name: "Yann LeCun" } }], publication_year: 2025, is_retracted: false, ...merged,
      }));
  }
  const cited = "LeCun, Y., et al. (2015). Deep learning. Nature, 521(7553), 436-444. DOI: 10.9999/regression";

  it("completes the retraction check through an OpenAlex merged record of the same work", async () => {
    mergedFixture({});
    const result = await check(cited);
    expect(result.verdict).toBe("verified");
    expect(result.summary).not.toContain("未完成");
    expect(result.notes.join("\n")).not.toMatch(/撤稿|2025/);
    const lookup = result.steps.find((s) => s.action === "openalex_lookup");
    expect(lookup).toMatchObject({ ok: true });
    expect(lookup?.detail).toContain("10.65215/2q58a426");
    expect(lookup?.detail).not.toContain("无法识别");
  });

  it("does not mark a work retracted from a merged record registered under another DOI", async () => {
    mergedFixture({ is_retracted: true });
    const result = await check(cited);
    expect(result.verdict).toBe("verified");
    expect(result.match?.retraction).toBeUndefined();
    expect(result.notes.some((n) => n.includes("带撤稿标记") && n.includes("撤稿状态交叉核验未完成"))).toBe(true);
    expect(result.summary).toMatch(/撤稿状态交叉核验未完成$/);
  });

  it("does not ask to retry when OpenAlex files the DOI under a different work", async () => {
    mergedFixture({ title: "Another work", authorships: [{ author: { display_name: "Ann Other" } }] });
    const result = await check(cited);
    expect(result.verdict).toBe("verified");
    const note = result.notes.find((n) => n.includes("撤稿状态交叉核验未完成"));
    expect(note).toContain("10.65215/2q58a426");
    expect(note).not.toMatch(/暂时不可用|稍后重试/);
    expect(result.steps.find((s) => s.action === "openalex_lookup")).toMatchObject({ ok: false });
  });

  it("does not treat an omitted retraction status as a negative retraction check", async () => {
    vi.stubGlobal("fetch", async (input: string) => new URL(input).hostname === "api.crossref.org"
      ? Response.json({ message: record })
      : Response.json({ title: "Deep learning", doi: "https://doi.org/10.9999/regression" }));
    const result = await check("LeCun, Y., et al. (2015). Deep learning. Nature, 521(7553), 436-444. DOI: 10.9999/regression");
    expect(result.verdict).toBe("verified");
    expect(result.notes.some((i) => /撤稿.*未完成/.test(i))).toBe(true);
  });
});

// 10-17 blind set B052: a proceedings paper without a DOI, whose title only the model could extract
describe("AI-extracted titles", () => {
  const raw = "Smith, Jane and Doe, John . 2021. Grammar shapes the way robots talk to themselves. In Lee, Ann and Park, Bo , (eds.), Proceedings of the 2021 Annual Conference of the Example Linguistic Association.";
  const title = "Grammar shapes the way robots talk to themselves";
  async function verify(ref: ParsedRef) {
    const { verifyReference } = await import("../verify");
    return verifyReference(ref, { openalexBudget: { left: 20 } });
  }

  it("does not call a work nonexistent when only an AI-extracted title found nothing", async () => {
    fixture(record, { searchItems: [] });
    const result = await verify({ ...parseReference(raw, 1), titleGuess: title, aiFields: ["title"] });
    expect(result.verdict).toBe("unverifiable");
    expect(result.notes.join("")).toContain("AI");
    expect(result.steps.some((s) => s.action === "openalex_search")).toBe(true);
  });

  it("still reports a conference paper with a rule-parsed title that neither database has", async () => {
    fixture(record, { searchItems: [] });
    const result = await verify({ ...parseReference(raw, 1), titleGuess: title });
    expect(result.verdict).toBe("not_found");
  });
});

describe("incomplete evidence is not absence", () => {
  it.each([403, 401, 400])("treats upstream HTTP %s as unavailable", async (status) => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status }));
    const result = await check(raw("upstream-403-becomes-not-found"));
    expect(result.verdict).toBe("error");
  });

  it.each(["<html>blocked</html>", "{}", '{"message":{}}'])
    ("rejects malformed success responses: %s", async (body) => {
      vi.stubGlobal("fetch", async () => new Response(body, { status: 200 }));
      const result = await check(raw("upstream-403-becomes-not-found"));
      expect(result.verdict).toBe("error");
    });

  it("does not declare a missing work when the second search was skipped for budget", async () => {
    const calls = fixture();
    const result = await check(raw("budget-zero-single-source-becomes-not-found"), 0);
    expect(result.verdict).toBe("unverifiable");
    expect(result.notes.some((i) => i.includes("额度"))).toBe(true);
    expect(calls).toEqual(["api.crossref.org/works"]);
  });

  it("still reports no match when both sources successfully returned empty search results", async () => {
    fixture();
    const result = await check(raw("budget-zero-single-source-becomes-not-found"));
    expect(result.verdict).toBe("not_found");
    expect(result.steps.filter((s) => s.action.endsWith("search"))).toHaveLength(2);
  });

  it("does not declare an unregistered-DOI citation fabricated before completing the fallback search", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.hostname === "doi.org") return Response.json([{ status: "DOI does not exist" }]);
      if (url.pathname !== "/works") return new Response("Not Found", { status: 404 });
      return Response.json({ message: { items: [] } });
    });
    const result = await check(raw("budget-zero-single-source-becomes-not-found") + " DOI: 10.9999/nonexistent", 0);
    expect(result.verdict).toBe("unverifiable");
    expect(result.issues.some((i) => i.includes("DOI"))).toBe(true);
    expect(result.notes.some((i) => i.includes("额度"))).toBe(true);
  });

  it("does not interpret a missing search endpoint as an empty result set", async () => {
    vi.stubGlobal("fetch", async () => new Response("Not Found", { status: 404 }));
    const result = await check(raw("upstream-403-becomes-not-found"));
    expect(result.verdict).toBe("error");
  });
});

describe("upstream failure wording", () => {
  it.each([400, 401, 403])("says the data source rejected the query on HTTP %s instead of suggesting a retry", async (status) => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status }));
    const result = await check(raw("upstream-403-becomes-not-found"));
    expect(result.verdict).toBe("error");
    expect(result.summary).toBe(`查询被数据源拒绝（HTTP ${status}），本条未完成核验，请人工核查`);
  });

  it.each([429, 503])("keeps the retry hint for HTTP %s", async (status) => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status }));
    const { verifyReference } = await import("../verify");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const pending = verifyReference(parseReference(raw("upstream-403-becomes-not-found"), 1), { openalexBudget: { left: 20 } });
    await vi.runAllTimersAsync();
    const result = await pending;
    vi.useRealTimers();
    expect(result.verdict).toBe("error");
    expect(result.summary).toBe("数据源暂时不可用（可能被限流），请稍后重试");
  });
});

describe("OpenAlex wildcard characters", () => {
  it("searches a title containing a question mark instead of ending in an error", async () => {
    const filters: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.hostname === "api.crossref.org") return Response.json({ message: { items: [] } });
      if (url.hostname === "api.openalex.org" && url.pathname === "/works") {
        const filter = url.searchParams.get("filter") ?? "";
        filters.push(filter);
        // 与 OpenAlex 的实际行为一致：title.search 里有 ? 或 * 就返回 400
        if (/[?*]/.test(filter)) return Response.json({ error: "Invalid query parameters error." }, { status: 400 });
        return Response.json({ results: [{
          id: "https://openalex.org/W9", doi: "https://doi.org/10.9999/bigger", title: "Is bigger always better? Scaling laws for small language models",
          publication_year: 2021, authorships: [{ author: { display_name: "Kyung Lee" } }, { author: { display_name: "Jisoo Park" } }],
          primary_location: { source: { display_name: "Journal of Model Studies", type: "journal" } }, is_retracted: false, type: "article",
          biblio: { volume: "4", issue: "2", first_page: "11", last_page: "19" },
        }] });
      }
      throw new Error(`Unexpected fixture request: ${url.hostname}${url.pathname}`);
    });
    const result = await check('K. Lee and J. Park, "Is bigger always better? Scaling laws for small language models," Journal of Model Studies, vol. 4, no. 2, pp. 11-19, 2021.');
    expect(filters).toEqual(["title.search:Is bigger always better Scaling laws for small language models"]);
    expect(result.verdict).toBe("verified");
    expect(result.match?.source).toBe("openalex");
  });
});

describe("request cancellation", () => {
  it("does not schedule any references when cancelled before verification", async () => {
    const calls = fixture();
    const { verifyAll } = await import("../verify");
    const onResult = vi.fn();
    await verifyAll([parseReference(raw("budget-zero-single-source-becomes-not-found"), 1)], onResult, {
      signal: AbortSignal.abort(),
    });
    expect(calls).toHaveLength(0);
    expect(onResult).not.toHaveBeenCalled();
  });

  it("stops subsequent references when the current result cancels the request", async () => {
    const calls = fixture();
    const controller = new AbortController();
    const { verifyAll } = await import("../verify");
    const onResult = vi.fn(() => controller.abort());
    const text = raw("budget-zero-single-source-becomes-not-found");
    await verifyAll([parseReference(text, 1), parseReference(text + " Second.", 2)], onResult, {
      concurrency: 1, signal: controller.signal,
    });
    expect(onResult).toHaveBeenCalledTimes(1);
    // 只有第一条的检索：两个数据源的题名检索，加上下"查无此文"结论前的期刊收录范围确认
    expect(calls).toEqual(["api.crossref.org/works", "api.openalex.org/works", "api.crossref.org/journals"]);
  });
});

describe("entries that are only a DOI", () => {
  it.each([
    "10.9999/regression",
    "https://doi.org/10.9999/regression",
    "DOI：10.9999/regression",
    "[3] doi:10.9999/regression",
  ])("completes %s from its DOI record instead of calling it fabricated", async (text) => {
    const calls = fixture();
    const result = await check(text);
    expect(result.verdict).toBe("verified");
    expect(result.matchStatus).toBe("confirmed");
    expect(result.summary).toContain("已按 DOI 查到");
    expect(result.issues).toEqual([]);
    expect(result.suggestion).toContain("Deep learning");
    expect(result.fields.find((f) => f.field === "title")).toMatchObject({ status: "missing", actual: "Deep learning" });
    // 不需要整条引文检索
    expect(calls).not.toContain("api.crossref.org/works");
  });

  it("still reports a retracted work given only its DOI", async () => {
    fixture(record, { retracted: true });
    const result = await check("10.9999/regression");
    expect(result.verdict).toBe("retracted");
    expect(result.issues[0]).toContain("撤稿");
  });

  it("still reports an unregistered DOI given on its own, without repeating steps", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.hostname === "api.crossref.org") {
        if (url.pathname === "/works") return Response.json({ message: { items: [] } });
        return new Response("Resource not found.", { status: 404 });
      }
      if (url.hostname === "doi.org") return Response.json([{ DOI: "10.9999/missing", status: "DOI does not exist" }]);
      if (url.hostname === "api.openalex.org") return Response.json({ results: [] });
      throw new Error(`Unexpected fixture request: ${url.hostname}`);
    });
    const result = await check("10.9999/missing");
    expect(result.verdict).toBe("not_found");
    expect(result.issues.join("")).toContain("查无注册记录");
    expect(result.steps.filter((s) => s.action === "doi_registry")).toHaveLength(1);
  });

  it("still compares a DOI written inside a full citation", async () => {
    fixture();
    const result = await check("LeCun, Y., et al. (2015). Deep learning. Nature, 521(7553), 436-444. DOI: 10.9999/regression");
    expect(result.verdict).toBe("verified");
    expect(result.summary).not.toContain("已按 DOI 查到");
    expect(result.fields.find((f) => f.field === "title")?.status).toBe("match");
  });
});

describe("Chinese citation against a DOI record registered only in English", () => {
  const item: CrossrefItem = {
    DOI: "10.1360/zd-2013-43-7-1195",
    title: ["Age of the top of the Laobao Formation in Jiangkou, Guizhou and its correlation"],
    author: [{ family: "Qian", given: "Zhikuan" }, { family: "Xing", given: "Lecai" }, { family: "Liu", given: "Shirong" }],
    issued: { "date-parts": [[2013]] },
    "container-title": ["Scientia Sinica Terrae"],
    volume: "43",
    issue: "7",
    page: "1195-1206",
    type: "journal-article",
  };
  const cite = (authors: string, tail: string) =>
    `${authors}. 贵州江口平引老堡组顶部的锆石年龄与对比意义[J]. 中国科学: 地球科学, ${tail}. DOI: 10.1360/zd-2013-43-7-1195.`;
  const authors = "钱志宽, 邢乐才, 刘世荣, 等";

  // 2026-11-15：题名没比过就不判已核实。这一组不联网（没有 ctx.cn），题名核对不了，写对的引文是相近候选、不算写错；
  // 联网把题名核对上之后判已核实的情形在 cnjournal.test.ts
  it("neither accuses nor verifies the real citation while the title is unchecked", async () => {
    fixture(item);
    const result = await check(cite(authors, "2013, 43(7): 1195-1206"));
    expect(result.verdict).toBe("near_match");
    expect(result.matchStatus).toBe("candidate");
    expect(result.issues).toEqual([]);
    expect(result.summary).toContain("题名没能核对");
    expect(result.notes.join()).toContain("没有比对题名");
    expect(result.fields?.find((f) => f.field === "title")?.status).toBe("missing");
    expect(result.fields?.find((f) => f.field === "authors")?.status).toBe("match");
  });

  it("names the wrong year, volume or start page once the work is confirmed", async () => {
    fixture(item);
    const year = await check(cite(authors, "2016, 43(7): 1195-1206"));
    expect(year.verdict).toBe("mismatch");
    expect(year.issues.join()).toContain("年份不符");

    const page = await check(cite(authors, "2013, 43(7): 2084-2095"));
    expect(page.verdict).toBe("mismatch");
    expect(page.issues.join()).toContain("起始页不符");

    const volume = await check(cite(authors, "2013, 45(7): 1195-1206"));
    expect(volume.verdict).toBe("mismatch");
    expect(volume.issues.join()).toContain("卷号不符");
  });

  it("still reports a real DOI paired with invented authors", async () => {
    fixture(item);
    const result = await check(cite("赵明远, 孙浩然, 周文博", "2013, 43(7): 1195-1206"));
    expect(result.verdict).toBe("not_found");
    expect(result.issues.join()).toContain("实际指向");
  });

  it("still reports another paper's DOI when two locator fields differ", async () => {
    fixture(item);
    const result = await check(cite(authors, "2015, 45(7): 1195-1206"));
    expect(result.matchStatus).not.toBe("confirmed");
    expect(result.issues.join()).toContain("实际指向");
  });

  it("requires all of year, volume and page when the record has no authors", async () => {
    fixture({ ...item, author: undefined });
    const all = await check(cite(authors, "2013, 43(7): 1195-1206"));
    expect(all.verdict).toBe("near_match");
    expect(all.issues).toEqual([]);
    fixture({ ...item, author: undefined });
    expect((await check(cite(authors, "2013, 43(7): 2084-2095"))).issues.join()).toContain("实际指向");
  });

  it("handles pinyin names registered with family and given swapped", async () => {
    fixture({ ...item, author: [{ family: "Zhikuan", given: "Qian" }, { family: "Lecai", given: "Xing" }, { family: "Shirong", given: "Liu" }] });
    const result = await check(cite(authors, "2013, 43(7): 1195-1206"));
    expect(result.verdict).toBe("near_match");
    expect(result.issues).toEqual([]);
    expect(result.fields?.find((f) => f.field === "authors")?.status).toBe("match");
  });

  it("does not call a partial pinyin author list an error", async () => {
    fixture({ ...item, author: [{ family: "QIAN", given: "Z" }] });
    const result = await check(cite(authors, "2013, 43(7): 1195-1206"));
    expect(result.verdict).toBe("near_match");
    expect(result.issues).toEqual([]);
    // 登记记录只有一位作者，引文另外两位核对不了：不算一致，也不算写错
    expect(result.fields?.find((f) => f.field === "authors")?.status).toBe("partial");
    expect(result.notes.join()).toContain("不算写错");
  });

  it("only notes a pinyin author list in a different order", async () => {
    fixture({ ...item, author: [{ family: "Xing", given: "Lecai" }, { family: "Qian", given: "Zhikuan" }, { family: "Liu", given: "Shirong" }] });
    const reordered = await check(cite(authors, "2013, 43(7): 1195-1206"));
    expect(reordered.verdict).toBe("near_match");
    expect(reordered.issues).toEqual([]);
    expect(reordered.notes.join()).toContain("顺序不同");
  });

  it("confirms an online-first record that has no volume or pages yet by author and year", async () => {
    fixture({ ...item, volume: undefined, issue: undefined, page: undefined });
    const online = await check(cite(authors, "2013, 43(7): 1195-1206"));
    expect(online.verdict).toBe("near_match");
    expect(online.issues).toEqual([]);
    fixture({ ...item, volume: undefined, issue: undefined, page: undefined });
    expect((await check(cite(authors, "2016, 43(7): 1195-1206"))).issues.join()).toContain("实际指向");
  });

  it("accepts leading zeros in the registered page", async () => {
    fixture({ ...item, page: "01195-01206" });
    const result = await check(cite(authors, "2013, 43(7): 1195-1206"));
    expect(result.verdict).toBe("near_match");
    expect(result.issues).toEqual([]);
  });

  // 2026-11-12 审查探针（output/review-2026-11-12/probe-cross-language-doi.cjs）的三条合成引文：当时三条都判已核实
  describe("review probe: what used to pass as verified", () => {
    const probe: CrossrefItem = {
      DOI: "10.1234/review-fixture",
      title: ["Rice yield response to irrigation in field experiments"],
      author: [{ family: "Wang", given: "Wei" }],
      issued: { "date-parts": [[2024]] },
      "container-title": ["Journal of Agriculture"],
      volume: "12", issue: "3", page: "100-110", type: "journal-article",
    };
    const tail = "2024, 12(3): 100-110. DOI: 10.1234/review-fixture.";

    it("does not verify a plausible translation whose title nobody compared", async () => {
      fixture(probe);
      const result = await check(`王伟. 田间试验中水稻产量对灌溉的响应[J]. 农业杂志, ${tail}`);
      expect(result.verdict).toBe("near_match");
      expect(result.issues).toEqual([]);
    });

    it("does not mark an invented co-author as matching", async () => {
      fixture(probe);
      const result = await check(`王伟, 张三. 田间试验中水稻产量对灌溉的响应[J]. 农业杂志, ${tail}`);
      expect(result.verdict).toBe("near_match");
      expect(result.fields?.find((f) => f.field === "authors")?.status).toBe("partial");
      expect(result.notes.join()).toContain("张三");
      expect(result.summary).toContain("作者在登记的作者里找不到");
      expect(result.issues).toEqual([]);
    });

    it("does not verify an unrelated title and journal on the strength of DOI, author and pages", async () => {
      fixture(probe);
      const result = await check(`王伟. 量子计算机如何在火星上修建机场[J]. 航天科学, ${tail}`);
      expect(result.verdict).toBe("near_match");
      expect(result.matchStatus).toBe("candidate");
    });
  });

  it("holds back verified when the title matches but a cited author is missing from a complete pinyin list", async () => {
    // 中文著录后附英文译名：题名靠英文译名比上了，不走跨语种分支；多写的作者同样不能悄悄放过
    const bilingual = (names: string) =>
      `${names}. 贵州江口平引老堡组顶部的锆石年龄与对比意义[J]. 中国科学: 地球科学, 2013, 43(7): 1195-1206. `
      + "Age of the top of the Laobao Formation in Jiangkou, Guizhou and its correlation. DOI: 10.1360/zd-2013-43-7-1195.";
    fixture(item);
    const real = await check(bilingual("钱志宽, 邢乐才, 刘世荣"));
    expect(real.verdict).toBe("verified");
    fixture(item);
    const padded = await check(bilingual("钱志宽, 邢乐才, 张三"));
    expect(padded.verdict).toBe("near_match");
    expect(padded.issues).toEqual([]);
    expect(padded.notes.join()).toContain("张三");
  });

  it("leaves same-language title comparison unchanged", async () => {
    fixture({ ...item, title: ["完全不同的另一篇论文的题名关于海洋生物多样性"] });
    const result = await check(cite(authors, "2013, 43(7): 1195-1206"));
    expect(result.matchStatus).not.toBe("confirmed");
  });
});

describe("retraction notice prefix, doiPath encoding, and error sanitization", () => {
  it("flags Crossref 'Retraction: <title>' notice without updated-by as retracted, never verified", async () => {
    const notice: CrossrefItem = {
      DOI: "10.1000/retraction-notice",
      title: ["Retraction: Deep learning for medical image segmentation"],
      author: [{ family: "Smith", given: "John" }],
      issued: { "date-parts": [[2021]] },
      "container-title": ["Journal of Medical Imaging"],
      type: "journal-article",
    };
    fixture(notice, { searchItems: [notice] });
    const result = await check("Smith J. Deep learning for medical image segmentation. Journal of Medical Imaging, 2021. DOI: 10.1000/retraction-notice");
    expect(result.verdict).toBe("retracted");
    expect(result.issues.join("")).toContain("已被撤稿");
  });

  it("does not double-encode %XX in doiPath while encoding raw < and > in SICI DOIs", async () => {
    const { doiPath } = await import("../sources/crossref");
    expect(doiPath("10.1002/%28SICI%291097-0266")).toBe("10.1002/%28SICI%291097-0266");
    expect(doiPath("10.1002/(sici)1097-0266(199708)18:7<509::aid-smj882>3.0.co;2-z")).toBe(
      "10.1002/(sici)1097-0266(199708)18%3A7%3C509%3A%3Aaid-smj882%3E3.0.co%3B2-z",
    );
  });

  it("sanitizes unexpected non-UpstreamError messages instead of echoing raw Error.message to clients", async () => {
    const { verifyReference } = await import("../verify");
    const explodingRef = parseReference("Smith J. Unexpected internal failure test. Journal of Tests, 2022.", 1);
    const badExtra = {
      candidates: [
        Object.defineProperty(
          { source: "crossref" as const, title: "x", authors: [] },
          "title",
          { get() { throw new SyntaxError("internal secret path /app/src/secret.ts"); } },
        ),
      ],
      steps: [],
    };
    vi.stubGlobal("fetch", async () => Response.json({ message: { items: [] } }));
    const result = await verifyReference(explodingRef, { openalexBudget: { left: 0 } }, badExtra);
    expect(result.verdict).toBe("error");
    expect(result.issues.join("")).not.toContain("/app/src/secret.ts");
    expect(result.issues[0]).toBe("核验过程中发生内部异常，请稍后重试");
    expect(result.steps.map((s) => s.detail).join("")).not.toContain("/app/src/secret.ts");
  });

  it("P0 #1: flags fabricated trailing coauthor on 'A survey...' title as mismatch rather than verified", async () => {
    const realTwoAuthor: CrossrefItem = {
      DOI: "10.1000/survey-dl",
      title: ["A survey of deep learning"],
      author: [{ family: "LeCun", given: "Yann" }, { family: "Bengio", given: "Yoshua" }],
      issued: { "date-parts": [[2015]] },
      "container-title": ["Nature"],
      volume: "521",
      issue: "7553",
      page: "436-444",
      type: "journal-article",
    };
    fixture(realTwoAuthor, { searchItems: [realTwoAuthor] });
    const result = await check("LeCun, Y., Bengio, Y., & Fakeauthor, Z. A survey of deep learning[J]. Nature, 2015, 521(7553): 436-444.");
    expect(result.verdict).toBe("mismatch");
    expect(result.issues.join("")).toContain("作者");
  });

  it("P1 #2: cross-checks publication year against OpenAlex sameMergedWork (e.g. Vaswani 2017 vs Crossref 2025 reprint)", async () => {
    const vaswaniCrossref: CrossrefItem = {
      DOI: "10.65215/pc26a033",
      title: ["Attention Is All You Need"],
      author: [
        { family: "Vaswani", given: "Ashish" },
        { family: "Shazeer", given: "Noam" },
        { family: "Parmar", given: "Niki" },
        { family: "Polosukhin", given: "Illia" },
      ],
      issued: { "date-parts": [[2025]] },
      "container-title": ["Advances in Neural Information Processing Systems"],
      type: "proceedings-article",
    };
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.hostname === "api.crossref.org" && url.pathname === "/works") {
        return Response.json({ message: { items: [vaswaniCrossref] } });
      }
      if (url.hostname === "api.openalex.org" && url.pathname.startsWith("/works/doi:")) {
        return Response.json({
          id: "https://openalex.org/W2626778328",
          doi: "https://doi.org/10.48550/arxiv.1706.03762",
          title: "Attention Is All You Need",
          authorships: [{ author: { display_name: "Ashish Vaswani" } }],
          publication_year: 2017,
          is_retracted: false,
        });
      }
      return Response.json({ results: [] });
    });
    const result = await check(
      "A. Vaswani, N. Shazeer, N. Parmar, I. Polosukhin. Attention is all you need[C]. Advances in Neural Information Processing Systems, 2017: 5998-6008.",
    );
    expect(result.verdict).toBe("verified");
    expect(result.issues).toEqual([]);
    expect(result.notes.some((n) => n.includes("2025") && n.includes("2017"))).toBe(true);

    // P1 #3: merged year requires exact match — ±1 off merged 2017 (2016 or 2018) must be mismatch
    for (const wrongYear of [2016, 2018]) {
      const bad = await check(
        `A. Vaswani, N. Shazeer, N. Parmar, I. Polosukhin. Attention is all you need[C]. Advances in Neural Information Processing Systems, ${wrongYear}: 5998-6008.`,
      );
      expect(bad.verdict, `Vaswani ${wrongYear}`).toBe("mismatch");
      expect(bad.issues.join("")).toContain("年份不符");
    }
  });

  it("P1 #3: rejects later oa.merged.year (Crossref 2015 + merged 2022) for cited 2021/2022/2023 and uses dynamic source label", async () => {
    const cr2015: CrossrefItem = {
      DOI: "10.1038/nature14539",
      title: ["Deep learning"],
      author: [
        { family: "LeCun", given: "Yann" },
        { family: "Bengio", given: "Yoshua" },
        { family: "Hinton", given: "Geoffrey" },
      ],
      issued: { "date-parts": [[2015]] },
      "container-title": ["Nature"],
      volume: "521",
      issue: "7553",
      page: "436-444",
      type: "journal-article",
    };
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.hostname === "api.crossref.org" && url.pathname.startsWith("/works/")) {
        return Response.json({ message: cr2015 });
      }
      if (url.hostname === "api.openalex.org" && url.pathname.startsWith("/works/doi:")) {
        return Response.json({
          id: "https://openalex.org/W2919115771",
          doi: "https://doi.org/10.9999/reprint-2022",
          title: "Deep learning",
          authorships: [{ author: { display_name: "Yann LeCun" } }],
          publication_year: 2022,
          is_retracted: false,
        });
      }
      return Response.json({ results: [] });
    });

    for (const wrongYear of [2021, 2022, 2023]) {
      const res = await check(
        `LeCun, Y., Bengio, Y., & Hinton, G. (${wrongYear}). Deep learning. Nature, 521(7553), 436-444. https://doi.org/10.1038/nature14539`,
      );
      expect(res.verdict, `cited ${wrongYear}`).toBe("mismatch");
      expect(res.issues.join("")).toContain("年份不符");
    }

    // Also verify non-Crossref primary record (doi-csl) uses its own SOURCE_LABEL in the note
    vi.resetModules();
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.hostname === "doi.org" && url.pathname.startsWith("/ra/")) {
        return Response.json([{ DOI: "10.48550/arxiv.1706.03762", RA: "DataCite" }]);
      }
      if (url.hostname === "doi.org") {
        return Response.json({
          DOI: "10.48550/arxiv.1706.03762",
          title: "Attention Is All You Need",
          author: [{ family: "Vaswani", given: "Ashish" }],
          issued: { "date-parts": [[2025]] },
        });
      }
      if (url.hostname === "api.openalex.org" && url.pathname.startsWith("/works/doi:")) {
        return Response.json({
          id: "https://openalex.org/W2626778328",
          doi: "https://doi.org/10.5555/orig-2017",
          title: "Attention Is All You Need",
          authorships: [{ author: { display_name: "Ashish Vaswani" } }],
          publication_year: 2017,
          is_retracted: false,
        });
      }
      return Response.json({ results: [] });
    });
    const cslRes = await check("Vaswani A. Attention is all you need[J]. arXiv preprint arXiv:1706.03762, 2017.");
    expect(cslRes.verdict).toBe("verified");
    expect(cslRes.notes.some((n) => n.includes("DOI 注册机构 登记的出版年份") && !n.includes("Crossref 登记的出版年份"))).toBe(true);
  });

  it("P0 #2: verifyReference flags APA ellipsis fabricated trailing author as mismatch (not verified)", async () => {
    const lancet: CrossrefItem = {
      DOI: "10.1016/s0140-6736(20)30183-5",
      title: ["Clinical features of patients infected with 2019 novel coronavirus in Wuhan, China"],
      author: [
        { family: "Huang", given: "Chaolin" },
        { family: "Wang", given: "Yeming" },
        { family: "Li", given: "Xingwang" },
        { family: "Ren", given: "Lili" },
        { family: "Zhao", given: "Jianping" },
        { family: "Hu", given: "Yi" },
        { family: "Cao", given: "Bin" },
      ],
      issued: { "date-parts": [[2020]] },
      "container-title": ["The Lancet"],
      volume: "395",
      issue: "10223",
      page: "497-506",
      type: "journal-article",
    };
    fixture(lancet, { searchItems: [lancet] });
    const res = await check(
      "Huang, C., Wang, Y., Li, X., Ren, L., Zhao, J., Hu, Y., ... & Fakeauthor, Z. (2020). Clinical features of patients infected with 2019 novel coronavirus in Wuhan, China. The Lancet, 395(10223), 497-506. https://doi.org/10.1016/S0140-6736(20)30183-5",
    );
    expect(res.verdict).toBe("mismatch");
    expect(res.issues.join("")).toContain("作者");
  });
});
