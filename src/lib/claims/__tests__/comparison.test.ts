import { describe, expect, it, vi, afterEach } from "vitest";
import { buildComparisonReport } from "../../claim-report";
import { reportHtml } from "../../report-html";
import { requestClaim } from "../../claim-client";
import { isValidClaimResultShape } from "../../history";
import { canReuse, comparisonInput, comparisonSummary, materialFrom, prepareMaterial, sameMaterial, type ComparedSource } from "../comparison";
import { matchesEvidence } from "../provenance";
import { ratioGap } from "../ratio-note";
import type { ClaimInput, ClaimResult, ClaimVerdict } from "../types";

const claim = "读者中，80% 选择自助借书。";
const a = "问卷回收后，50人中有40人选择自助借书。";
const b = "剔除无效记录后，50人中有36人选择自助借书。";
function side(text: string, verdict: ClaimVerdict, label: string): ComparedSource {
  const input = { claim, evidenceText: text, evidenceLabel: label };
  const segment = { sourceId: "source-1", start: 0, end: text.length };
  const result: ClaimResult = {
    status: "complete", claim, verdict, explanation: "核对统计值与表述。",
    chunks: [{ ...segment, id: "source-1-c1", text, score: 1 }],
    citations: [{ ...segment, chunkId: "source-1-c1", quote: text }],
    source: { kind: "user_provided", scope: "user_provided_text", label, id: "source-1", totalChars: text.length,
      retrievedAt: "2026-01-01T00:00:00.000Z" },
    coverage: { scope: "user_provided_text", totalChunks: 1, retrievedChunks: 1, retrievedChars: text.length, method: "all-chunks" },
    model: "example", warnings: [],
  };
  return { result, input };
}
const first = () => side(a, "supported", "初版");
const second = () => side(b, "contradicted", "修订版");

describe("two separate sources for one claim", () => {
  it("catches canonical duplicate DOIs and equivalent whitespace before issuing requests", () => {
    expect(sameMaterial({ claim, doi: "https://doi.org/10.1234/ABC.X" }, { claim, doi: "10.1234/abc.x" })).toBe(true);
    expect(sameMaterial({ claim, evidenceText: "Test\ttext\n" }, { claim, evidenceText: " Test text" })).toBe(true);
    expect(sameMaterial(first().input, second().input)).toBe(false);
    expect(sameMaterial({ claim, doi: "10.1234/x" }, { claim, evidenceText: "10.1234/x" })).toBe(false);
  });
  it("applies request limits before submission and never transmits the hidden mode", () => {
    const material = { ...materialFrom(first().input), doi: "10.1234/abc" };
    expect(prepareMaterial(" " + claim + " ", material, false)).toEqual(first().input);
    expect(prepareMaterial(claim, { ...material, mode: "doi" }, false)).toEqual({ claim, doi: "10.1234/abc" });
    expect(prepareMaterial(claim, material, true)).not.toHaveProperty("doi");
    expect(() => prepareMaterial("", material, true)).toThrow();
    expect(() => prepareMaterial(claim, { ...material, text: "a".repeat(160001) }, true)).toThrow();
    expect(() => prepareMaterial(claim, { ...material, label: "x".repeat(201) }, false)).toThrow();
    expect(() => prepareMaterial(claim, { ...material, mode: "doi", doi: "example" }, false)).toThrow();
  });
  it("only reuses the checked input including its label and quote offsets", () => {
    const left = first();
    expect(canReuse(left, left.input)).toBe(true);
    expect(comparisonInput(claim, materialFrom(left.input), true, { ...left, prefiltered: true })).toEqual(left.input);
    expect(canReuse(left, { ...left.input, claim: claim + "!" })).toBe(false);
    expect(canReuse(left, { ...left.input, evidenceLabel: "new" })).toBe(false);
    expect(canReuse(left, second().input)).toBe(false);
    left.result.citations[0].start++;
    expect(canReuse(left, left.input)).toBe(false);
  });
  it("never votes or combines two pieces of weak support into one positive verdict", () => {
    expect(comparisonSummary(first(), second())?.heading).toBe("两份判断相反");
    expect(comparisonSummary(first(), first())).toBeNull();
    const right = second();
    right.result.verdict = "partially_supported";
    expect(comparisonSummary(first(), right)?.heading).toContain("逐句");
    right.result.verdict = "insufficient_evidence";
    right.result.citations = [];
    expect(comparisonSummary(first(), right)?.heading).toContain("证据不足");
    right.result.status = "incomplete";
    expect(comparisonSummary(first(), right)).toBeNull();
    expect(() => buildComparisonReport(first(), right, "")).toThrow();
  });
  it("keeps two sections, exact arithmetic, and locally escaped note text in the export", () => {
    const note = "人工核对 <script>alert(55)</script>";
    const doc = reportHtml(buildComparisonReport(first(), second(), note), "核查");
    expect(doc).toContain("来源 A · 引句</a>");
    expect(doc).toContain("来源 B · 引句</a>");
    expect(doc.match(/class="quote"/gu)).toHaveLength(2);
    const links = [...doc.matchAll(/href="#(report-\d+)"/gu)].map(m => m[1]);
    expect(links.length).toBeGreaterThan(3);
    expect(new Set(links).size).toBe(links.length);
    for (const id of links) expect(doc).toContain(` id="${id}"`);
    for (const s of ["两份判断相反", "来源 A", "来源 B", a, b, "人工核对", "4/5", "8 个百分点"]) expect(doc).toContain(s);
    expect(doc).not.toContain("<script>alert(55)");
  });
  it("discloses abstract-only coverage and rejects a pasted result mislabeled with a DOI", () => {
    const right = second();
    const doi = "10.1234/y";
    right.input = { claim, doi };
    expect(matchesEvidence(right.input, right.result)).toBe(false);
    Object.assign(right.result.source!, { kind: "crossref_abstract", scope: "abstract", doi });
    right.result.coverage.scope = "abstract";
    expect(canReuse({ ...right, input: { claim, doi: "https://doi.org/10.1234/Y" } }, right.input)).toBe(true);
    expect(comparisonSummary(first(), right)?.notes.join("")).toContain("摘要");
    expect(matchesEvidence({ claim, doi: "10.1234/x" }, right.result)).toBe(false);
    right.result.source!.scope = right.result.coverage.scope = "full_text";
    expect(matchesEvidence(right.input, right.result)).toBe(false);
  });
  it("checks the actual material even if the two papers use identical source and chunk ids", () => {
    const left = first();
    const fake: ClaimInput = { ...left.input, evidenceText: a.replace("40", "41") };
    expect(matchesEvidence(fake, left.result)).toBe(false);
    const corruptions: ((r: ClaimResult) => void)[] = [
      r => { r.source!.totalChars++; }, r => { r.chunks[0].text = "错".repeat(a.length); },
      r => { r.citations[0].quote = b; }, r => { r.citations[0].end = 900; },
      r => { r.citations[0].sourceId = "other"; }, r => { r.citations = []; },
      r => { r.coverage.retrievedChars++; }, r => { r.chunks[0].start = -1; },
      r => { r.coverage.scope = "none"; }, r => { r.claim = "另一句话"; },
    ];
    for (const corrupt of corruptions) {
      const x = first();
      corrupt(x.result);
      expect(matchesEvidence(x.input, x.result)).toBe(false);
      expect(comparisonSummary(x, second())).toBeNull();
    }
  });
  it("only shows exact percentage-point differences, and no spurious gap from rounding or conflicting quantities", () => {
    const r = second().result;
    expect(ratioGap(r)).toMatchObject({ evidencePercent: 72, claimPercent: 80, points: 8 });
    expect(ratioGap({ ...r, verdict: "supported" })).toBeUndefined();
    expect(ratioGap({ ...r, citations: [r.citations[0], r.citations[0]] })).toBeUndefined();
    expect(ratioGap({ ...r, claim: "约80%" })).toBeUndefined();
    expect(ratioGap({ ...r, claim: "1 out of 3" })).toBeUndefined();
    expect(ratioGap({ ...r, claim: "71.999999%" })).toMatchObject({ points: 0.000001 });
    expect(ratioGap({ ...r, claim: "72%" })).toBeUndefined();
    expect(isValidClaimResultShape({ ...r, overlap: { left: 2 } })).toBe(false);
  });
});

describe("client stream binding", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
  it("accepts both endpoint formats and only sends one source per request", async () => {
    const left = first();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json(left.result))
      .mockResolvedValueOnce(new Response(JSON.stringify({ type: "result", result: left.result }) + "\n",
        { headers: { "content-type": "application/x-ndjson" } }));
    vi.stubGlobal("fetch", fetcher);
    for (let i = 0; i < 2; i++) {
      expect(await requestClaim(left.input, new AbortController().signal, vi.fn())).toEqual(left.result);
      expect(JSON.parse(fetcher.mock.calls[i][1].body)).toEqual(left.input);
    }
  });
  it("rejects a complete response bound to another input", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(second().result)));
    await expect(requestClaim(first().input, new AbortController().signal, vi.fn())).rejects.toThrow("无法与本次材料对齐");
  });
  it("propagates abort and applies a hard timeout without leaking a request across runs", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    }));
    vi.stubGlobal("fetch", fetcher);
    const controller = new AbortController();
    const run = requestClaim(first().input, controller.signal, vi.fn());
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    await expect(requestClaim(second().input, controller.signal, vi.fn())).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const next = expect(requestClaim(second().input, new AbortController().signal, vi.fn())).rejects.toThrow("连接超时");
    await vi.advanceTimersByTimeAsync(106000);
    await next;
    expect(vi.getTimerCount()).toBe(0);
  });
});
