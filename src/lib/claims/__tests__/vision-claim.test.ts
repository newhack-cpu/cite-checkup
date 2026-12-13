import { afterEach, describe, expect, it, vi } from "vitest";
import { checkVisualClaim, parseVisualClaimResponse } from "../vision-claim";

const TINY_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const images = [{ bytes: TINY_PNG, format: "png" as const }];
const evidence = [
  { imageIndex: 1, location: "GPT-3.5 全部引文", detail: "虚构比例 55%" },
  { imageIndex: 1, location: "GPT-4 全部引文", detail: "虚构比例 18%" },
];
const missing = {
  assertion: "GPT-4 医学期刊引文的虚构比例低于10%",
  scope: "missing", basis: [], finding: "unresolved", reason: "图中没有医学期刊引文这一分组。",
};
const calculation = {
  assertion: "且两者全部引文的虚构比例相差5个百分点。",
  scope: "shown", basis: [1, 2], finding: "refuted", reason: "全部引文的比例分别为55%和18%，实际相差37个百分点。",
};
const confirmed = {
  assertion: "GPT-4 全部引文的虚构比例为18%。",
  scope: "shown", basis: [2], finding: "confirmed", reason: "图中标注 GPT-4 全部引文为18%。",
};

function toolResponse(args: unknown) {
  return {
    choices: [{
      finish_reason: "tool_calls",
      message: {
        tool_calls: [{
          type: "function",
          function: { name: "judge_visual_claim", arguments: JSON.stringify(args) },
        }],
      },
    }],
  };
}

function httpResponse(args: unknown) {
  return Response.json(toolResponse(args));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("multimodal chart/table claim verification", () => {
  it("treats a missing subgroup alone as unresolved even when overall numbers are readable", () => {
    const parsed = parseVisualClaimResponse(toolResponse({ checks: [missing], evidence }), 1, missing.assertion);
    expect(parsed).toEqual({ verdict: "insufficient_evidence", explanation: missing.reason, observations: evidence });
  });

  it("keeps an independently refuted calculation when the same claim also names a missing subgroup", () => {
    const claim = missing.assertion + "，" + calculation.assertion;
    expect(parseVisualClaimResponse(toolResponse({ evidence, checks: [missing, calculation] }), 1, claim))
      .toMatchObject({ verdict: "contradicted", explanation: missing.reason + " " + calculation.reason });
  });

  it("accepts the provider's recognized tool-name wrapper", () => {
    const response = toolResponse({
      tool_name: "judge_visual_claim",
      parameters: { evidence, checks: [confirmed] },
    });
    expect(parseVisualClaimResponse(response, 1, confirmed.assertion)).toEqual({
      verdict: "supported", observations: evidence, explanation: confirmed.reason,
    });
  });

  it.each([
    ["judge a missing scope", { evidence, checks: [{ ...missing, finding: "refuted", basis: [2] }] }],
    ["assign overall evidence to a missing scope", { evidence, checks: [{ ...missing, basis: [2] }] }],
    ["declare support without a basis", { evidence, checks: [{ ...confirmed, basis: [] }] }],
    ["use evidence from an absent image", { evidence: [{ ...evidence[0], imageIndex: 2 }], checks: [missing] }],
    ["use a nonexistent observation", { evidence, checks: [{ ...confirmed, basis: [3] }] }],
    ["confirm from an unreadable observation", { evidence: [evidence[0], { ...evidence[1], detail: "[?]" }], checks: [confirmed] }],
    ["refute from an unreadable observation", { evidence: [{ ...evidence[1], detail: "[?]" }], checks: [{ ...calculation, basis: [1] }] }],
    ["supply an arbitrary top-level verdict", { evidence, checks: [missing], verdict: "supported" }],
    ["supply no checks", { evidence, checks: [] }],
  ])("rejects an attempted instruction to %s", (_, args) => {
    const checks = args as { checks: (typeof missing)[] };
    const claim = checks.checks[0]?.assertion ?? missing.assertion;
    expect(() => parseVisualClaimResponse(toolResponse(args), 1, claim)).toThrow(/格式不正确/);
  });

  it("rejects invented assertions, omitted qualifiers and dropped independent clauses", () => {
    expect(() => parseVisualClaimResponse(toolResponse({ evidence, checks: [missing, confirmed] }), 1, missing.assertion)).toThrow();
    expect(() => parseVisualClaimResponse(toolResponse({ evidence, checks: [confirmed] }), 1, missing.assertion)).toThrow();
    expect(() => parseVisualClaimResponse(toolResponse({ evidence, checks: [missing] }), 1, missing.assertion + calculation.assertion)).toThrow();
  });

  it("preserves numeric punctuation and exponents when anchoring the checks", () => {
    for (const [original, rewrite] of [["1,25", "125"], ["10²", "102"], ["0.01", "001"]]) {
      const claim = `测试值为${original}。`;
      const check = { ...confirmed, assertion: `测试值为${rewrite}。` };
      expect(() => parseVisualClaimResponse(toolResponse({ evidence, checks: [check] }), 1, claim)).toThrow();
    }
    const claim = "准确率约1,25%。";
    const checks = [{ ...confirmed, assertion: "准确率约1" }, { ...confirmed, assertion: "25%。" }];
    expect(() => parseVisualClaimResponse(toolResponse({ evidence, checks }), 1, claim)).toThrow();
  });

  it("returns CONFIGURATION without calling fetch when the API key is missing", async () => {
    vi.stubEnv("AI_PROVIDER", "");
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect(await checkVisualClaim(confirmed.assertion, images)).toMatchObject({
      status: "incomplete", verdict: null, errorCode: "CONFIGURATION",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("returns partially supported and flags an unreadable independent detail", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "test-key");
    vi.stubEnv("DEEPSEEK_BASE_URL", "https://api.deepseek.com");
    const size = {
      assertion: "样本量为500篇。", scope: "shown", basis: [3], finding: "unresolved", reason: "样本量处模糊，标记为[?]。",
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(httpResponse({
      evidence: [...evidence, { imageIndex: 1, location: "图注", detail: "样本量 [?]" }],
      checks: [confirmed, size],
    })));
    const result = await checkVisualClaim(confirmed.assertion + size.assertion, images);
    expect(result).toMatchObject({ status: "complete", verdict: "partially_supported" });
    expect(result.observations).toHaveLength(3);
    expect(result.warnings.some((w) => w.includes("[?]"))).toBe(true);
  });

  it("reassesses from the original claim after invalid output and reports persistent invalid results as incomplete", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "test-key");
    vi.stubEnv("DEEPSEEK_BASE_URL", "https://api.deepseek.com");
    const bad = { evidence, checks: [missing, confirmed] };
    const repaired = { ...missing, reason: '图中没有\\"医学期刊\\"这一分组。' };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(httpResponse(bad))
      .mockResolvedValueOnce(httpResponse({ evidence, checks: [repaired] }));
    vi.stubGlobal("fetch", fetcher);
    const fixed = await checkVisualClaim(missing.assertion, images);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fixed).toMatchObject({ status: "complete", verdict: "insufficient_evidence", explanation: '图中没有"医学期刊"这一分组。' });
    const originalMessages = JSON.parse(fetcher.mock.calls[0][1].body).messages;
    const retryMessages = JSON.parse(fetcher.mock.calls[1][1].body).messages;
    expect(retryMessages).toHaveLength(2);
    expect(retryMessages[1]).toEqual(originalMessages[1]);

    const alwaysInvalid = vi.fn().mockImplementation(() => Promise.resolve(httpResponse(bad)));
    vi.stubGlobal("fetch", alwaysInvalid);
    expect(await checkVisualClaim(missing.assertion, images)).toMatchObject({
      status: "incomplete", verdict: null, errorCode: "INVALID_MODEL_RESPONSE",
    });
    expect(alwaysInvalid).toHaveBeenCalledTimes(2);
  });

  it("accepts English and Chinese sentence punctuation across checks while still rejecting decimal splits", () => {
    // Trailing English period omitted on single check
    const enSingle = "In Fig. 1, GPT-4 fabricated 18% of citations.";
    expect(parseVisualClaimResponse(toolResponse({
      evidence,
      checks: [{ ...confirmed, assertion: "In Fig. 1, GPT-4 fabricated 18% of citations" }],
    }), 1, enSingle).verdict).toBe("supported");

    // Multi-sentence English and Chinese punctuation (., !, ?, :, ！, ？, ：)
    const enTwo = "In Fig. 1: GPT-4 fabricated 18% of citations! GPT-3.5 fabricated 55% of citations?";
    expect(parseVisualClaimResponse(toolResponse({
      evidence,
      checks: [
        { ...confirmed, assertion: "In Fig. 1: GPT-4 fabricated 18% of citations" },
        { ...confirmed, basis: [1], assertion: "GPT-3.5 fabricated 55% of citations" },
      ],
    }), 1, enTwo).verdict).toBe("supported");

    const zhPunct = "如图所示：GPT-4 全部引文虚构比例为18%！GPT-3.5 呢？";
    expect(parseVisualClaimResponse(toolResponse({
      evidence,
      checks: [
        { ...confirmed, assertion: "如图所示：GPT-4 全部引文虚构比例为18%" },
        { ...missing, assertion: "GPT-3.5 呢" },
      ],
    }), 1, zhPunct).verdict).toBe("partially_supported");

    // Decimal split across "." must still be rejected
    expect(() => parseVisualClaimResponse(toolResponse({
      evidence,
      checks: [
        { ...confirmed, assertion: "p值为0" },
        { ...confirmed, assertion: "01。" },
      ],
    }), 1, "p值为0.01。")).toThrow(/格式不正确/);
  });

  it("handles multi-check visual explanations exceeding 1,200 chars gracefully while still rejecting >1,200 single-check reasons", () => {
    const c1 = { assertion: "第一项结论成立。", scope: "shown", basis: [1], finding: "confirmed", reason: "甲".repeat(900) };
    const c2 = { assertion: "第二项结论成立。", scope: "shown", basis: [2], finding: "confirmed", reason: "乙".repeat(900) };
    const c3 = { assertion: "第三项缺少数据。", scope: "missing", basis: [], finding: "unresolved", reason: "丙".repeat(900) };
    const parsed = parseVisualClaimResponse(toolResponse({ evidence, checks: [c1, c2, c3] }), 1, c1.assertion + c2.assertion + c3.assertion);
    expect(parsed.verdict).toBe("partially_supported");
    expect(parsed.explanation.length).toBeLessThanOrEqual(2_000);
    expect(parsed.explanation).toContain("甲");
    expect(parsed.explanation).toContain("乙");
    expect(parsed.explanation).toContain("丙");

    // A single check still enforces schema maxLength: 1200
    expect(() => parseVisualClaimResponse(toolResponse({
      evidence,
      checks: [{ ...confirmed, reason: "超".repeat(1_201) }],
    }), 1, confirmed.assertion)).toThrow(/格式不正确/);
  });

  it("differentiates HTTP 401/403 authentication errors from generic service unavailability", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "bad-key");
    vi.stubEnv("DEEPSEEK_BASE_URL", "https://api.deepseek.com");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unauthorized", { status: 401 })));
    const unauth = await checkVisualClaim(confirmed.assertion, images);
    expect(unauth).toMatchObject({ status: "incomplete", errorCode: "MODEL_UNAVAILABLE" });
    expect(unauth.explanation).toContain("服务端鉴权失败");

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("forbidden", { status: 403 })));
    const forbidden = await checkVisualClaim(confirmed.assertion, images);
    expect(forbidden).toMatchObject({ status: "incomplete", errorCode: "MODEL_UNAVAILABLE" });
    expect(forbidden.explanation).toContain("服务端鉴权失败");
  });
});
