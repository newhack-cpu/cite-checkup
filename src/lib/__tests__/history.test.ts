import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearClaimHistory,
  clearRefHistory,
  getClaimHistorySnapshot,
  getRefHistorySnapshot,
  loadClaimHistory,
  loadRefHistory,
  removeClaimHistory,
  removeRefHistory,
  saveClaimHistory,
  saveRefHistory,
} from "../history";
import type { ClaimResult } from "../claims/types";
import type { ParsedRef, RefResult } from "../verify/types";

const REF_KEY = "cite-checkup:ref-history:v1";
const CLAIM_KEY = "cite-checkup:claim-history:v1";

function makeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  } as Storage;
}

afterEach(() => {
  clearRefHistory();
  clearClaimHistory();
  vi.unstubAllGlobals();
});

describe("browser local history persistence", () => {
  it("returns empty arrays safely when window/localStorage is absent (SSR)", () => {
    expect(loadRefHistory()).toEqual([]);
    expect(loadClaimHistory()).toEqual([]);
    expect(getRefHistorySnapshot()).toEqual([]);
    expect(getClaimHistorySnapshot()).toEqual([]);
  });

  it("saves, deduplicates, caps at 8, removes, and clears reference history", () => {
    vi.stubGlobal("window", { localStorage: makeStorage() });
    const sampleRef: ParsedRef = { index: 1, raw: "[1] Test Ref (2023)", kind: "journal", lang: "en" };
    const sampleResult: RefResult = {
      index: 1, raw: sampleRef.raw, parsed: sampleRef, verdict: "verified",
      summary: "已核实", confidence: 0.98, fields: [], issues: [], notes: [], steps: [],
    };
    for (let i = 0; i < 10; i++) {
      saveRefHistory({
        label: `批次 ${i}`,
        inputText: `Ref ${i}`,
        manuscriptTotalRefs: i === 9 ? 95 : undefined,
        refs: [sampleRef],
        results: [sampleResult],
        elapsedMs: 1200,
        counts: { verified: 1 },
      });
    }
    const list = loadRefHistory();
    expect(list).toHaveLength(8);
    expect(list[0].label).toBe("批次 9");
    expect(list[0].manuscriptTotalRefs).toBe(95);
    const afterRemove = removeRefHistory(list[0].id);
    expect(afterRemove).toHaveLength(7);
    expect(clearRefHistory()).toEqual([]);
  });

  it("saves and removes claim history entries including revision results", () => {
    vi.stubGlobal("window", { localStorage: makeStorage() });
    const result: ClaimResult = {
      status: "complete", claim: "GPT-4 虚构 18%", verdict: "supported",
      explanation: "原文一致", citations: [], chunks: [],
      source: { id: "source-1", kind: "europepmc_fulltext", label: "Europe PMC", scope: "full_text", totalChars: 100, retrievedAt: "2026-11-27T00:00:00Z" },
      coverage: { scope: "full_text", totalChunks: 1, retrievedChunks: 1, retrievedChars: 100, method: "all-chunks" },
      warnings: [], model: "deepseek-flash",
    };
    const saved = saveClaimHistory({ claim: result.claim, verdict: "supported", sourceLabel: "Europe PMC", input: { claim: result.claim, doi: "10.1038/s41598-023-41032-5" }, result });
    expect(saved).toHaveLength(1);
    expect(loadClaimHistory()[0].verdict).toBe("supported");
    expect(removeClaimHistory(saved[0].id)).toEqual([]);
    expect(clearClaimHistory()).toEqual([]);
  });

  it("filters out corrupted/malformed reference entries instead of crashing consumers", () => {
    const storage = makeStorage();
    vi.stubGlobal("window", { localStorage: storage });
    const parsedRef: ParsedRef = { index: 1, raw: "[1] Valid Ref (2023)", kind: "journal", lang: "en" };
    const validEntry = {
      id: "ref-valid",
      savedAt: "2026-12-10T00:00:00.000Z",
      label: "有效批次",
      inputText: "[1] Valid Ref (2023)",
      refs: [parsedRef],
      results: [{
        index: 1,
        raw: "[1] Valid Ref (2023)",
        parsed: parsedRef,
        verdict: "verified",
        summary: "ok",
        confidence: 1,
        fields: [{ field: "title", status: "match", cited: "Valid Ref", actual: "Valid Ref" }],
        issues: [],
        notes: [],
        steps: [{ action: "doi_lookup", detail: "ok", ok: true, ms: 42 }],
      }],
      elapsedMs: 500,
      counts: { verified: 1 },
    };
    storage.setItem(REF_KEY, JSON.stringify([
      null,
      {},
      "corrupt",
      { id: "missing-refs", savedAt: "2026-12-10T00:00:00.000Z", label: "bad", inputText: "x", elapsedMs: 1, counts: {} },
      { ...validEntry, id: "bad-ref-element", refs: [null] },
      { ...validEntry, id: "bad-ref-kind", refs: [{ index: 1, raw: "x", kind: "invalid-kind", lang: "en" }] },
      { ...validEntry, id: "bad-total", manuscriptTotalRefs: "ninety" },
      // Partial-schema RefResult repro: missing fields/issues/notes/steps/parsed/summary/confidence
      {
        ...validEntry,
        id: "partial-result-crash",
        results: [{ index: 1, raw: "Smith, J. (2020). Test Paper. Journal, 1(1), 1-10.", verdict: "mismatch" }],
      },
      // Missing parsed record on RefResult (crashes ResultCard FieldTable via result.parsed.aiFields)
      {
        ...validEntry,
        id: "missing-parsed",
        results: [{ ...validEntry.results[0], parsed: undefined }],
      },
      // Invalid verdict enum (crashes VERDICT_META[verdict] lookup)
      {
        ...validEntry,
        id: "invalid-verdict",
        results: [{ ...validEntry.results[0], verdict: "totally_bogus" }],
      },
      // Invalid field status (crashes FIELD_MARK[f.status] lookup)
      {
        ...validEntry,
        id: "invalid-field-status",
        results: [{ ...validEntry.results[0], fields: [{ field: "title", status: "unknown" }] }],
      },
      // Non-array issues / notes / steps
      {
        ...validEntry,
        id: "non-array-issues",
        results: [{ ...validEntry.results[0], issues: "not-an-array" }],
      },
      // Invalid step action
      {
        ...validEntry,
        id: "invalid-step",
        results: [{ ...validEntry.results[0], steps: [{ action: "made_up", detail: "x", ok: true, ms: 1 }] }],
      },
      // Corrupted optional match / agent nested objects
      {
        ...validEntry,
        id: "corrupt-match",
        results: [{ ...validEntry.results[0], match: { source: "crossref", title: "T", authors: "not-array" } }],
      },
      {
        ...validEntry,
        id: "corrupt-agent",
        results: [{ ...validEntry.results[0], agent: { model: "ds", toolCalls: 1, rounds: 1, ms: 10, outcome: "confirmed", before: { verdict: "not_found" } } }],
      },
      // Corrupted verdict counts
      { ...validEntry, id: "bad-counts", counts: { bogus_verdict: 1 } },
      validEntry,
    ]));

    expect(loadRefHistory()).toEqual([validEntry]);
    expect(getRefHistorySnapshot()).toEqual([validEntry]);

    // If ONLY partial-schema corrupted records exist, snapshot degrades safely to empty array
    storage.setItem(REF_KEY, JSON.stringify([{
      ...validEntry,
      id: "only-partial",
      results: [{ index: 1, raw: "Smith, J. (2020). Test Paper.", verdict: "mismatch" }],
    }]));
    expect(loadRefHistory()).toEqual([]);
    expect(getRefHistorySnapshot()).toEqual([]);

    // Non-array JSON degrades to empty array safely
    storage.setItem(REF_KEY, JSON.stringify({ not: "an-array" }));
    expect(loadRefHistory()).toEqual([]);
    expect(getRefHistorySnapshot()).toEqual([]);
  });

  it("filters out corrupted/malformed claim entries instead of crashing consumers", () => {
    const storage = makeStorage();
    vi.stubGlobal("window", { localStorage: storage });
    const validClaimResult: ClaimResult = {
      status: "complete",
      claim: "Valid claim",
      verdict: "supported",
      explanation: "Supported",
      citations: [{ sourceId: "s1", chunkId: "c1", quote: "Supported quote", start: 0, end: 15 }],
      chunks: [{ id: "c1", sourceId: "s1", text: "Supported quote in context", start: 0, end: 26, score: 1 }],
      source: { id: "s1", kind: "user_provided", label: "Nature", scope: "user_provided_text", totalChars: 50, retrievedAt: "2026-12-10T00:00:00.000Z" },
      coverage: { scope: "user_provided_text", totalChunks: 1, retrievedChunks: 1, retrievedChars: 50, method: "all-chunks" },
      warnings: ["测试提示"],
      model: "deepseek-chat",
    };
    const validIncompleteResult: ClaimResult = {
      status: "incomplete",
      claim: "Incomplete claim",
      verdict: null,
      explanation: "未获取到可用证据",
      citations: [],
      chunks: [],
      source: null,
      coverage: { scope: "none", totalChunks: 0, retrievedChunks: 0, retrievedChars: 0, method: "all-chunks" },
      warnings: [],
      model: null,
      errorCode: "NO_EVIDENCE",
    };
    const validEntry = {
      id: "claim-valid",
      savedAt: "2026-12-10T00:00:00.000Z",
      claim: "Valid claim",
      verdict: "supported",
      sourceLabel: "Nature",
      input: { claim: "Valid claim", doi: "10.1000/test" },
      result: validClaimResult,
    };
    const validIncompleteEntry = {
      id: "claim-incomplete-valid",
      savedAt: "2026-12-10T00:00:00.000Z",
      claim: "Incomplete claim",
      verdict: null,
      sourceLabel: "用户提供文本",
      input: { claim: "Incomplete claim", evidenceText: "short" },
      result: validIncompleteResult,
    };
    storage.setItem(CLAIM_KEY, JSON.stringify([
      null,
      {},
      { id: "missing-claim" },
      { ...validEntry, id: "bad-input", input: null },
      { ...validEntry, id: "bad-citation-context", input: { claim: "Valid claim", citationContext: { sentence: "s" } } },
      { ...validEntry, id: "bad-result", result: { claim: "x" } },
      { ...validEntry, id: "missing-coverage", result: { status: "complete", claim: "x", verdict: "supported", explanation: "ok", citations: [], chunks: [], warnings: [], source: null, model: null } },
      // Empty / partial coverage missing numeric totalChunks / retrievedChunks / retrievedChars (crashes retrievedChars.toLocaleString())
      { ...validEntry, id: "partial-coverage", result: { ...validClaimResult, coverage: { scope: "full_text" } } },
      { ...validEntry, id: "nan-coverage", result: { ...validClaimResult, coverage: { ...validClaimResult.coverage, retrievedChars: "50" } } },
      { ...validEntry, id: "bad-coverage-method", result: { ...validClaimResult, coverage: { ...validClaimResult.coverage, method: "unknown-v9" } } },
      // Partial chunk / citation objects (crash ClaimEvidence text.slice / start+1)
      { ...validEntry, id: "bad-chunk", result: { ...validClaimResult, chunks: [{ id: "c1" }] } },
      { ...validEntry, id: "bad-citation", result: { ...validClaimResult, citations: [{ chunkId: "c1" }] } },
      // Non-string warning (crashes warning.startsWith)
      { ...validEntry, id: "bad-warning", result: { ...validClaimResult, warnings: [123] } },
      // Malformed source (missing label / totalChars)
      { ...validEntry, id: "bad-source", result: { ...validClaimResult, source: { id: "s1", kind: "user_provided" } } },
      // Status/verdict mismatch
      { ...validEntry, id: "complete-null-verdict", result: { ...validClaimResult, verdict: null } },
      { ...validEntry, id: "incomplete-with-verdict", result: { ...validIncompleteResult, verdict: "supported" } },
      { ...validEntry, id: "bad-verdict", verdict: "bogus" },
      { ...validEntry, id: "bad-revision", revision: { broken: true } },
      validEntry,
      validIncompleteEntry,
    ]));

    expect(loadClaimHistory()).toEqual([validEntry, validIncompleteEntry]);
    expect(getClaimHistorySnapshot()).toEqual([validEntry, validIncompleteEntry]);
  });

  it("resets snapshot cache cleanly on JSON.parse failure and never returns stale cached data", () => {
    const storage = makeStorage();
    vi.stubGlobal("window", { localStorage: storage });

    const sampleRef: ParsedRef = { index: 1, raw: "[1] Cached Ref (2024)", kind: "journal", lang: "en" };
    const sampleResult: RefResult = {
      index: 1, raw: sampleRef.raw, parsed: sampleRef, verdict: "verified",
      summary: "已核实", confidence: 0.99, fields: [], issues: [], notes: [], steps: [],
    };
    saveRefHistory({ label: "正常记录", inputText: sampleRef.raw, refs: [sampleRef], results: [sampleResult], elapsedMs: 300, counts: { verified: 1 } });
    expect(getRefHistorySnapshot()).toHaveLength(1);

    // Corrupt localStorage directly after cache was populated
    storage.setItem(REF_KEY, "{not-valid-json");
    const firstAfterCorrupt = getRefHistorySnapshot();
    const secondAfterCorrupt = getRefHistorySnapshot();
    expect(firstAfterCorrupt).toEqual([]);
    expect(secondAfterCorrupt).toEqual([]);
    // Referentially stable EMPTY_REF across repeated calls (required by useSyncExternalStore)
    expect(Object.is(firstAfterCorrupt, secondAfterCorrupt)).toBe(true);

    // Same regression check for claim history snapshot cache
    const claimResult: ClaimResult = {
      status: "complete",
      claim: "Cached claim",
      verdict: "contradicted",
      explanation: "Contradicted",
      citations: [],
      chunks: [],
      source: { id: "s2", kind: "user_provided", label: "Demo", scope: "user_provided_text", totalChars: 20, retrievedAt: "2026-12-10T00:00:00.000Z" },
      coverage: { scope: "user_provided_text", totalChunks: 1, retrievedChunks: 1, retrievedChars: 20, method: "all-chunks" },
      warnings: [],
      model: "deepseek-chat",
    };
    saveClaimHistory({ claim: claimResult.claim, verdict: "contradicted", sourceLabel: "Demo", input: { claim: claimResult.claim, evidenceText: "Text" }, result: claimResult });
    expect(getClaimHistorySnapshot()).toHaveLength(1);

    storage.setItem(CLAIM_KEY, "[broken");
    const firstClaimCorrupt = getClaimHistorySnapshot();
    const secondClaimCorrupt = getClaimHistorySnapshot();
    expect(firstClaimCorrupt).toEqual([]);
    expect(secondClaimCorrupt).toEqual([]);
    expect(Object.is(firstClaimCorrupt, secondClaimCorrupt)).toBe(true);

    // Recovers cleanly once valid data is saved again
    saveRefHistory({ label: "恢复记录", inputText: "[1] Fresh (2025)", refs: [sampleRef], results: [sampleResult], elapsedMs: 200, counts: { verified: 1 } });
    expect(getRefHistorySnapshot()).toHaveLength(1);
    expect(getRefHistorySnapshot()[0].label).toBe("恢复记录");
  });
});
