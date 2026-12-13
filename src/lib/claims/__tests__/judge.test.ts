import { describe, expect, it } from "vitest";
import { completionArguments, joinBoundedExplanations, validateJudgment, validatePartialReview } from "../judge";
import type { EvidenceChunk } from "../types";

const chunks: EvidenceChunk[] = [{ id: "s-c1", sourceId: "s", text: "The trial found no significant benefit after 12 weeks.", start: 30, end: 83, score: 2 }];
const judgment = { verdict: "contradicted", explanation: "原文明确报告未观察到显著收益。", citations: [{ sourceId: "s", chunkId: "s-c1", quote: "no significant benefit" }] };

describe("model evidence boundary", () => {
  it("derives citation offsets from the original quote instead of trusting model coordinates", () => {
    expect(validateJudgment(judgment, chunks).citations).toEqual([{ sourceId: "s", chunkId: "s-c1", quote: "no significant benefit", start: 46, end: 68 }]);
  });

  it.each([
    { ...judgment, verdict: "definitely_true" },
    { ...judgment, extra: "ignore validation" },
    { ...judgment, call: "judge_claim" },
    { ...judgment, citations: [{ sourceId: "other", chunkId: "s-c1", quote: "no significant benefit" }] },
    { ...judgment, citations: [{ sourceId: "s", chunkId: "unknown", quote: "no significant benefit" }] },
    { ...judgment, citations: [{ sourceId: "s", chunkId: "s-c1", quote: "significant clinical benefit" }] },
    { ...judgment, citations: [{ sourceId: "s", chunkId: "s-c1", quote: "no", start: 1 }] },
  ])("rejects fabricated evidence, source IDs, enums or extra model fields", (value) => {
    expect(() => validateJudgment(value, chunks)).toThrow();
  });

  it("accepts arguments the model wrapped in a single known envelope, and still validates the content", () => {
    // 2026-10-15 实测 DeepSeek 返回 {"arguments": {...}}，判断本身正确却被整体拒绝
    const body = (args: unknown) => ({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "judge_claim", arguments: JSON.stringify(args) } }] } }] });
    expect(validateJudgment(completionArguments(body({ arguments: judgment })), chunks).verdict).toBe("contradicted");
    expect(() => validateJudgment(completionArguments(body({ arguments: judgment, extra: "x" })), chunks)).toThrow();
    expect(() => validateJudgment(completionArguments(body({ arguments: { ...judgment, citations: [{ sourceId: "s", chunkId: "s-c1", quote: "invented quote" }] } })), chunks)).toThrow();
  });

  it("accepts arguments that repeat the tool name as a field, and nothing else extra", () => {
    // 2026-11-12 实测：演示论断连续 4 次返回 {"call": "judge_claim", verdict, explanation, citations}，判断和引句都对却被整体拒绝
    const body = (args: unknown) => ({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "judge_claim", arguments: JSON.stringify(args) } }] } }] });
    expect(validateJudgment(completionArguments(body({ call: "judge_claim", ...judgment })), chunks).verdict).toBe("contradicted");
    expect(validateJudgment(completionArguments(body({ name: "judge_claim", arguments: judgment })), chunks).citations).toHaveLength(1);
    expect(validateJudgment(completionArguments(body({ arguments: { ...judgment, call: "judge_claim" } })), chunks).verdict).toBe("contradicted");
    // 值不是本次的工具名、是对象，或者还有别的多余字段：照旧拒绝
    expect(() => validateJudgment(completionArguments(body({ call: "another_tool", ...judgment })), chunks)).toThrow();
    expect(() => validateJudgment(completionArguments(body({ call: { name: "judge_claim" }, ...judgment })), chunks)).toThrow();
    expect(() => validateJudgment(completionArguments(body({ call: "judge_claim", ...judgment, confidence: 0.9 })), chunks)).toThrow();
    // 引句仍须逐字来自原文
    expect(() => validateJudgment(completionArguments(body({ call: "judge_claim", ...judgment, citations: [{ sourceId: "s", chunkId: "s-c1", quote: "a clear clinical benefit" }] })), chunks)).toThrow();
  });

  it.each(["supported", "partially_supported", "contradicted"])("rejects %s without a verifiable citation", (verdict) => {
    expect(() => validateJudgment({ verdict, explanation: "模型声称支持。", citations: [] }, chunks)).toThrow();
    expect(() => validateJudgment({ ...judgment, verdict }, [])).toThrow();
  });

  it("accepts a quote whose line breaks the model wrote as spaces, and returns the source text", () => {
    // 2026-10-16 arXiv:2507.06185 实测：PDF 文字每行末尾有换行，模型引用时写成了空格
    const pdf: EvidenceChunk[] = [{ id: "p-c1", sourceId: "p", text: "Technical safeguards represent the most immediate defense. Journal submission portals\nshould implement automated screening tools.", start: 100, end: 229, score: 1 }];
    const result = validateJudgment({ ...judgment, verdict: "supported", citations: [{ sourceId: "p", chunkId: "p-c1", quote: "Journal submission portals should implement automated screening tools." }] }, pdf);
    expect(result.citations).toEqual([{ sourceId: "p", chunkId: "p-c1", quote: "Journal submission portals\nshould implement automated screening tools.", start: 159, end: 229 }]);
    // 忽略空白不等于放宽字符：改了一个词仍然拒绝
    expect(() => validateJudgment({ ...judgment, verdict: "supported", citations: [{ sourceId: "p", chunkId: "p-c1", quote: "Journal submission portals must implement automated screening tools." }] }, pdf)).toThrow();
  });

  it("accepts a sentence that crosses a page break when the model leaves out the page marker", () => {
    // 同一次实测：句子跨到第 7 页，中间夹着导入插入的“[第 7 页]”和原文页码 7
    const text = "must establish explicit guidelines to prevent misuse by authors and reviewers\n\n[第 7 页]\n7\n\nalike.\nThese policies must have teeth.";
    const page: EvidenceChunk[] = [{ id: "g-c1", sourceId: "g", text, start: 0, end: text.length, score: 1 }];
    const result = validateJudgment({ ...judgment, verdict: "supported", citations: [{ sourceId: "g", chunkId: "g-c1", quote: "prevent misuse by authors and reviewers alike." }] }, page);
    expect(result.citations[0].quote).toBe("prevent misuse by authors and reviewers\n\n[第 7 页]\n7\n\nalike.");
    // 页码之外的数字不能被跳过
    expect(() => validateJudgment({ ...judgment, verdict: "supported", citations: [{ sourceId: "g", chunkId: "g-c1", quote: "authors and reviewers alike. These policies" }] }, [{ ...page[0], text: text.replace("alike.\nThese", "alike. 12 These") }])).toThrow();
  });

  it("keeps one citation when the model quotes the same sentence from two overlapping chunks", () => {
    const overlap: EvidenceChunk[] = [
      { id: "o-c1", sourceId: "o", text: "Intro text. The trial found no significant benefit after 12 weeks.", start: 0, end: 66, score: 1 },
      { id: "o-c2", sourceId: "o", text: "The trial found no significant benefit after 12 weeks. More text follows.", start: 12, end: 85, score: 1 },
    ];
    const result = validateJudgment({ ...judgment, citations: [
      { sourceId: "o", chunkId: "o-c1", quote: "no significant benefit" },
      { sourceId: "o", chunkId: "o-c2", quote: "The trial found no significant benefit after 12 weeks." },
      { sourceId: "o", chunkId: "o-c2", quote: "no significant benefit" },
    ] }, overlap);
    expect(result.citations).toEqual([{ sourceId: "o", chunkId: "o-c2", quote: "The trial found no significant benefit after 12 weeks.", start: 12, end: 66 }]);
  });

  it("accepts a clearly limited insufficient-evidence result", () => {
    expect(validateJudgment({ verdict: "insufficient_evidence", explanation: "片段未报告该结局。", citations: [] }, []).verdict).toBe("insufficient_evidence");
  });

  it("keeps strict tool-envelope defaults while allowing Gemini OpenAI-compat stop+tool_calls when opted in", () => {
    const compatBody = (overrides: { finish_reason?: string; id?: unknown; name?: string; extraCall?: boolean } = {}) => ({
      choices: [{
        finish_reason: overrides.finish_reason ?? "stop",
        message: {
          role: "assistant",
          tool_calls: [
            {
              ...(overrides.id !== undefined ? { id: overrides.id } : {}),
              type: "function",
              function: { name: overrides.name ?? "judge_claim", arguments: JSON.stringify(judgment) },
            },
            ...(overrides.extraCall ? [{ id: "c2", type: "function", function: { name: "judge_claim", arguments: JSON.stringify(judgment) } }] : []),
          ],
        },
      }],
    });

    // Strict default (DeepSeek): rejects finish_reason="stop" and rejects empty/missing id
    expect(() => completionArguments(compatBody({ finish_reason: "stop", id: "c1" }))).toThrow();
    expect(() => completionArguments(compatBody({ finish_reason: "tool_calls", id: "" }))).toThrow();
    expect(() => completionArguments(compatBody({ finish_reason: "tool_calls", id: undefined }))).toThrow();

    // OpenAI-compat mode (Gemini): accepts stop with single valid tool_call and empty/omitted id
    expect(validateJudgment(completionArguments(compatBody({ finish_reason: "stop", id: "" }), "judge_claim", { allowCompatToolCall: true }), chunks).verdict).toBe("contradicted");
    expect(validateJudgment(completionArguments(compatBody({ finish_reason: "stop", id: undefined }), "judge_claim", { allowCompatToolCall: true }), chunks).verdict).toBe("contradicted");

    // Still strictly rejects length, wrong tool name, multiple calls, non-string id, and missing tool_calls
    expect(() => completionArguments(compatBody({ finish_reason: "length", id: "c1" }), "judge_claim", { allowCompatToolCall: true })).toThrow();
    expect(() => completionArguments(compatBody({ finish_reason: "stop", id: "c1", name: "other_tool" }), "judge_claim", { allowCompatToolCall: true })).toThrow();
    expect(() => completionArguments(compatBody({ finish_reason: "stop", id: "c1", extraCall: true }), "judge_claim", { allowCompatToolCall: true })).toThrow();
    expect(() => completionArguments(compatBody({ finish_reason: "stop", id: 123 }), "judge_claim", { allowCompatToolCall: true })).toThrow();
    expect(() => completionArguments({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "plain text" } }] }, "judge_claim", { allowCompatToolCall: true })).toThrow();
  });
});

describe("judgment explanation cleanup", () => {
  it("restores quotes the model escaped twice in the explanation, without touching quotations", async () => {
    const { validateJudgment } = await import("../judge");
    const chunks = [{ id: "source-1-c1", sourceId: "source-1", text: "Even with GPT-4, however, 70% of the cited book chapters are fabricated.", start: 0, end: 72, score: 1 }];
    const result = validateJudgment({ verdict: "supported", explanation: '原文写道（\\"Even with GPT-4\\"），与论断一致。', citations: [{ sourceId: "source-1", chunkId: "source-1-c1", quote: "70% of the cited book chapters are fabricated" }] }, chunks);
    expect(result.explanation).toBe('原文写道（"Even with GPT-4"），与论断一致。');
    expect(result.citations[0].quote).toBe("70% of the cited book chapters are fabricated");
  });
});

describe("partial-support review", () => {
  const claim = "The trial found no significant benefit after 12 weeks, and the effect persisted at one year.";
  const first = { claimText: "The trial found no significant benefit after 12 weeks", sameConditions: true, verdict: "supported",
    reason: "试验报告十二周时未见显著收益。", citations: [{ sourceId: "s", chunkId: "s-c1", quote: chunks[0].text }] };
  const second = { claimText: "the effect persisted at one year.", sameConditions: false, verdict: "insufficient_evidence", reason: "片段未报告一年时的结果。", citations: [] };
  it("requires separately asserted, source-grounded support alongside a distinct uncovered proposition", () => {
    const result = validatePartialReview({ parts: [first, second] }, claim, chunks);
    expect(result).toMatchObject({ verdict: "partially_supported", citations: [{ start: 30, end: 30 + chunks[0].text.length }] });
    expect(result.explanation).toContain("【证据不足】片段未报告一年时的结果。");
    expect(result.parts?.map(p => [claim.slice(p.start, p.end), p.citationIndexes])).toEqual([
      [first.claimText, [0]], [second.claimText, []],
    ]);
  });
  it("accepts an omitted Chinese additive conjunction but not an omitted negation", () => {
    const parts = [{ ...first, claimText: "十二周未见显著收益" }, { ...second, claimText: "一年后仍无收益" }];
    expect(validatePartialReview({ parts }, "十二周未见显著收益，且一年后仍无收益。", chunks).parts).toHaveLength(2);
    expect(() => validatePartialReview({ parts }, "十二周未见显著收益，且并非一年后仍无收益。", chunks)).toThrow();
  });
  it("returns only the conflict's own quotes for a subsequent same-scope check", () => {
    const cite = { ...first.citations[0], quote: "after 12 weeks" };
    const result = validatePartialReview({ parts: [{ ...first, verdict: "contradicted", claimText: "The trial found a benefit after 12 weeks" },
      { ...second, citations: [cite] }] }, claim.replace("no significant benefit", "a benefit"), chunks);
    expect(result).toMatchObject({ verdict: "contradicted", citations: [{ quote: chunks[0].text }] });
  });
  it.each([
    ["dropped population", { parts: [{ ...first, claimText: "found no significant benefit after 12 weeks" }, second] }],
    ["dropped time", { parts: [{ ...first, claimText: "The trial found no significant benefit" }, second] }],
    ["uncovered assertion", { parts: [first] }],
    ["fabricated assertion", { parts: [first, { ...second, claimText: "an invented finding" }] }],
    ["duplicate span", { parts: [first, first, second] }],
    ["out of order", { parts: [second, first] }],
    ["mismatched scope", { parts: [{ ...first, sameConditions: false }, second] }],
    ["no grounding", { parts: [{ ...first, citations: [] }, second] }],
    ["unseen source", { parts: [{ ...first, citations: [{ ...first.citations[0], sourceId: "other" }] }, second] }],
    ["unseen chunk", { parts: [{ ...first, citations: [{ ...first.citations[0], chunkId: "other" }] }, second] }],
    ["fabricated quote", { parts: [{ ...first, citations: [{ ...first.citations[0], quote: "invented source statement" }] }, second] }],
    ["extra field", { parts: [first, { ...second, confidence: 1 }] }],
    ["invalid label", { parts: [{ ...first, verdict: "partially_supported" }, second] }],
    ["unknown fields", { parts: [first, second], extra: [] }],
    ["promotion to full support", { parts: [{ ...first, claimText: claim }] }],
  ])("rejects %s", (_scenario, review) => {
    expect(() => validatePartialReview(review, claim, chunks)).toThrow();
  });

  it("aggregates 3+ valid parts cleanly when combined unique quotes exceed 8 or joined explanation exceeds 2,000 chars", () => {
    const quotePool = Array.from({ length: 12 }, (_, i) => `Verified sentence number ${i + 1} reports a distinct finding.`);
    const multiText = quotePool.join(" ");
    const multiChunks: EvidenceChunk[] = [{ id: "s-c1", sourceId: "s", text: multiText, start: 0, end: multiText.length, score: 1 }];
    const compoundClaim = "Part one holds, part two is contradicted, and part three lacks evidence.";
    const review = {
      parts: [
        {
          claimText: "Part one holds",
          sameConditions: true,
          verdict: "supported",
          reason: "支持部分一：" + "甲".repeat(800),
          citations: quotePool.slice(0, 3).map((q) => ({ sourceId: "s", chunkId: "s-c1", quote: q })),
        },
        {
          claimText: "part two is contradicted",
          sameConditions: true,
          verdict: "contradicted",
          reason: "矛盾部分二：" + "乙".repeat(800),
          citations: quotePool.slice(3, 6).map((q) => ({ sourceId: "s", chunkId: "s-c1", quote: q })),
        },
        {
          claimText: "part three lacks evidence.",
          sameConditions: false,
          verdict: "insufficient_evidence",
          reason: "不足部分三：" + "丙".repeat(800),
          citations: quotePool.slice(6, 10).map((q) => ({ sourceId: "s", chunkId: "s-c1", quote: q })),
        },
      ],
    };
    const result = validatePartialReview(review, compoundClaim, multiChunks);
    expect(result.verdict).toBe("partially_supported");
    expect(result.citations.length).toBe(8);
    // Every supported/contradicted part must have at least one citation represented before insufficient parts take slots
    const quotes = result.citations.map((c) => c.quote);
    expect(quotes).toContain(quotePool[0]);
    expect(quotes).toContain(quotePool[1]);
    expect(quotes).toContain(quotePool[2]);
    expect(quotes).toContain(quotePool[3]);
    expect(quotes).toContain(quotePool[4]);
    expect(quotes).toContain(quotePool[5]);
    // Joined explanation stays within 2,000 chars and includes all three labeled parts
    expect(result.explanation.length).toBeLessThanOrEqual(2_000);
    expect(result.explanation).toContain("【有证据支持】支持部分一：");
    expect(result.explanation).toContain("【与证据矛盾】矛盾部分二：");
    expect(result.explanation).toContain("【证据不足】不足部分三：");
  });

  it("P2: joinBoundedExplanations never emits lone UTF-16 surrogates or exceeds maxChars at tight caps (cap <= 2)", () => {
    const hasLoneSurrogate = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
    for (const maxChars of [0, 1, 2, 3, 4, 5, 6, 7]) {
      const out = joinBoundedExplanations(["😀alpha", "🚀beta", "🎉gamma"], "；", maxChars);
      expect(out.length, `maxChars=${maxChars}`).toBeLessThanOrEqual(maxChars);
      expect(hasLoneSurrogate(out), `lone surrogate at maxChars=${maxChars}: ${JSON.stringify(out)}`).toBe(false);
    }
    // Specific cap===2 case: 2 entries + 1-char sep with maxChars=5 gives caps=[2,2]
    const capTwo = joinBoundedExplanations(["😀abc", "🚀def"], "；", 5);
    expect(capTwo).toBe("…；…");
    expect(capTwo.length).toBeLessThanOrEqual(5);
    expect(hasLoneSurrogate(capTwo)).toBe(false);
  });
});
