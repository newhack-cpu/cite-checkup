import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { judgeRetrievedEvidence } from "../model";
import type { ClaimSource, EvidenceChunk } from "../types";

const claim = "Four of the six devices passed every inspection.";
const text = "Four of the six devices passed every inspection.";
const source: ClaimSource = { id: "s", kind: "user_provided", scope: "user_provided_text", label: "Test",
  totalChars: text.length, retrievedAt: "2026-01-01T00:00:00.000Z" };
const chunks: EvidenceChunk[] = [{ id: "s-c1", sourceId: "s", start: 0, end: text.length, text, score: 1 }];
const citation = { sourceId: "s", chunkId: "s-c1", quote: text };
const judgment = { verdict: "supported", explanation: "六台设备中四台通过了全部检查。", citations: [citation] };
const missing = { claim, explanation: "sentinel from an invalid answer", citations: [citation] };
const judge = (signal?: AbortSignal) => judgeRetrievedEvidence(claim, source, chunks, signal);

function reply(args: unknown, toolName = "judge_claim") {
  return Response.json({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant",
    tool_calls: [{ type: "function", id: "job", function: { name: toolName, arguments: typeof args === "string" ? args : JSON.stringify(args) } }] } }] });
}

beforeEach(() => { vi.stubEnv("DEEPSEEK_API_KEY", "local-test-key"); vi.stubEnv("DEEPSEEK_BASE_URL", "https://example.test"); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("strict assessment arguments and one bounded format resubmission", () => {
  it("uses the verified article byline for attribution without turning names into evidence chunks", async () => {
    const authors = ["A. First", "B. Second"];
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(reply(judgment)));
    vi.stubGlobal("fetch", fetcher);
    await judgeRetrievedEvidence(claim, { ...source, kind: "plos_fulltext", scope: "full_text", authors }, chunks);
    await judgeRetrievedEvidence(claim, { ...source, authors }, chunks);
    const messages = fetcher.mock.calls.map(call => JSON.parse(JSON.parse(call[1].body).messages[1].content));
    expect(messages[0].source.authors).toEqual(authors);
    expect(messages[0].retrievedEvidence).toEqual(messages[1].retrievedEvidence);
    expect(messages[1].source).not.toHaveProperty("authors");
  });
  it("binds a selected citation to the inspected source and preserves stronger quantifiers", async () => {
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(reply(judgment)));
    vi.stubGlobal("fetch", fetcher);
    const context = { sentence: "Earlier methods for measuring latency include acoustic sensors [3].", marker: "[3]", reference: "[3]" };
    for (const input of ["Earlier methods for measuring latency include acoustic sensors.", "All earlier methods for measuring latency include acoustic sensors.",
      "Earlier methods for measuring latency do not include acoustic sensors."]) {
      await judgeRetrievedEvidence(input, source, chunks, undefined, "initial", context);
    }
    const inputs = fetcher.mock.calls.map(call => JSON.parse(JSON.parse(call[1].body).messages[1].content));
    expect(inputs[0].selectedReference).toEqual({ reference: "[3]", sourceId: source.id,
      methodExample: { task: "measuring latency", method: "acoustic sensors" } });
    expect(inputs[1].selectedReference).toEqual({ reference: "[3]", sourceId: source.id });
    expect(inputs[2].selectedReference).toEqual(inputs[1].selectedReference);
  });
  it("extracts coordinated non-exhaustive method examples into untrusted user data without citationContext and blocks stronger quantifiers", async () => {
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(reply(judgment)));
    vi.stubGlobal("fetch", fetcher);
    const compound = "Previous methods of scoring CSS have included both live coding and the use of videos.";
    const zhCompound = "既往对 CSS 评分的方法既包括现场编码，也包括使用视频。";
    const blocked = [
      "All previous methods of scoring CSS have included the use of videos.",
      "Previous methods of scoring CSS have included only the use of videos.",
      "Previous methods of scoring CSS have primarily included both live coding and the use of videos.",
    ];
    for (const input of [compound, zhCompound, ...blocked]) {
      await judgeRetrievedEvidence(input, source, chunks, undefined, "initial");
    }
    const calls = fetcher.mock.calls.map(call => {
      const body = JSON.parse(call[1].body);
      return { system: body.messages[0].content as string, user: JSON.parse(body.messages[1].content) };
    });
    expect(calls[0].user.methodExample).toEqual({
      task: "scoring CSS", method: "both live coding and the use of videos", methods: ["live coding", "the use of videos"],
    });
    // Untrusted claim text must never be interpolated into the system prompt.
    expect(calls[0].system).not.toContain("live coding");
    expect(calls[0].system).toContain("For methodExample");
    expect(calls[1].user.methodExample).toEqual({
      task: "CSS 评分", method: "现场编码，也包括使用视频", methods: ["现场编码", "使用视频"],
    });
    for (const blockedCall of calls.slice(2)) {
      expect(blockedCall.user).not.toHaveProperty("methodExample");
    }
  });
  it("retains the citing author's perspective but rejects quotations found only in the manuscript", async () => {
    const context = { sentence: "A later team reported six failures [1].", marker: "[1]", reference: "[1]" };
    const fetcher = vi.fn().mockResolvedValueOnce(reply({ ...judgment, citations: [{ ...citation, quote: context.sentence }] }));
    vi.stubGlobal("fetch", fetcher);
    await expect(judgeRetrievedEvidence(claim, source, chunks, undefined, "initial", context))
      .rejects.toMatchObject({ reason: "citation_quote" });
    const payload = JSON.parse(fetcher.mock.calls[0][1].body);
    const message = JSON.parse(payload.messages[1].content);
    expect(message.citingManuscript).toEqual(context);
    expect(message.retrievedEvidence).toEqual([{ chunkId: "s-c1", sourceId: "s", text }]);
  });
  it("accepts a redundant exact input echo without any second call and keeps source-derived offsets", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply({ claim, ...judgment }));
    vi.stubGlobal("fetch", fetcher);
    const result = await judge();
    expect(result).toMatchObject({ verdict: "supported", citations: [{ ...citation, start: 0, end: text.length }] });
    expect(result).not.toHaveProperty("claim");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("validates the contents of a single call envelope", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply({ call: judgment }));
    vi.stubGlobal("fetch", fetcher);
    expect(await judge()).toMatchObject({ verdict: "supported", citations: [{ ...citation, start: 0, end: text.length }] });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["changed claim", { ...judgment, claim: claim + " " }, "argument_shape"],
    ["extra field", { ...judgment, claim, confidence: 1 }, "argument_shape"],
    ["invented verdict", { ...judgment, claim, verdict: "affirmative" }, "argument_shape"],
    ["wrong source", { ...missing, citations: [{ ...citation, sourceId: "other" }] }, "citation_source"],
    ["wrong chunk", { ...judgment, claim, citations: [{ ...citation, chunkId: "s-c2" }] }, "citation_source"],
    ["changed quotation", { ...missing, citations: [{ ...citation, quote: "All of the six devices passed." }] }, "citation_quote"],
    ["missing citations", { ...judgment, claim, citations: [] }, "citation_quote"],
    ["wrapper with sibling", { call: judgment, verdict: "supported" }, "argument_shape"],
    ["nested call wrapper", { call: { call: judgment } }, "argument_shape"],
    ["wrapped wrong source", { call: { ...judgment, citations: [{ ...citation, sourceId: "unknown" }] } }, "citation_source"],
  ])("keeps %s invalid without a format retry", async (_scenario, args, reason) => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply(args));
    vi.stubGlobal("fetch", fetcher);
    await expect(judge()).rejects.toMatchObject({ code: "INVALID_MODEL_RESPONSE", reason });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([["missing verdict", missing], ["missing citation list", { verdict: "contradicted", explanation: missing.explanation, calls: [citation] }],
    ["invalid JSON", '{"verdict": unquoted']])("resubmits %s from the original evidence only", async (_scenario, invalid) => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply(invalid)).mockResolvedValueOnce(reply(judgment));
    vi.stubGlobal("fetch", fetcher);
    expect((await judge()).verdict).toBe("supported");
    const payloads = fetcher.mock.calls.map(call => JSON.parse(call[1].body));
    expect(payloads).toHaveLength(2);
    expect(payloads[1].messages[1]).toEqual(payloads[0].messages[1]);
    expect(payloads[1].tool_choice).toEqual(payloads[0].tool_choice);
    expect(JSON.stringify(payloads[1])).not.toContain("sentinel from an invalid answer");
    expect(payloads[1].messages[0].content).toMatch(/previous submission/);
  });

  it("rejects an invalid resubmission without exposing the first draft or trying again", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply(missing)).mockResolvedValueOnce(reply({ ...judgment, citations: [{ ...citation, quote: "An invented sentence." }] }));
    vi.stubGlobal("fetch", fetcher);
    await expect(judge()).rejects.toMatchObject({ code: "INVALID_MODEL_RESPONSE", reason: "citation_quote" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403, 429])("does not resubmit an HTTP %d", async status => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status }));
    vi.stubGlobal("fetch", fetcher);
    await expect(judge()).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not repeat the format resubmission after a transport failure", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply(missing)).mockRejectedValueOnce(new TypeError("interrupted", { cause: { code: "ECONNRESET" } }));
    vi.stubGlobal("fetch", fetcher);
    await expect(judge()).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("cancels the format resubmission even when fetch ignores its signal", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn().mockResolvedValueOnce(reply(missing)).mockImplementationOnce(() => {
      controller.abort();
      return new Promise(() => {});
    });
    vi.stubGlobal("fetch", fetcher);
    await expect(judge(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([[0, 12_000], [50_000, 5_000]])("respects both deadlines after an initial %d ms", async (initialMs, remainingMs) => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => setTimeout(() => resolve(reply(missing)), initialMs)))
      .mockImplementationOnce(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetcher);
    const outcome = judge().catch(e => e);
    await vi.advanceTimersByTimeAsync(initialMs);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(remainingMs + 1);
    await expect(outcome).resolves.toMatchObject({ code: "TIMEOUT" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects inconsistent review decisions without repairing them as formatting", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply({ parts: [{ claimText: claim, sameConditions: false,
      verdict: "contradicted", reason: "条件不同却写了矛盾。", citations: [citation] }] }, "review_partial"));
    vi.stubGlobal("fetch", fetcher);
    await expect(judgeRetrievedEvidence(claim, source, chunks, undefined, "review_partial")).rejects.toMatchObject({
      code: "INVALID_MODEL_RESPONSE", reason: "inconsistent_review",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
