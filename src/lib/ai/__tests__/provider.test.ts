import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatPayloadExtras, deepseekConfiguration, getAIStatus, prepareAIReferences } from "../index";
import { callAgentModel, parseAssistantTurn } from "../../agent/model";
import { getAgentStatus } from "../../agent";
import { checkClaim, getClaimStatus } from "../../claims";
import { checkVisualClaim, getVisualClaimStatus } from "../../claims/vision-claim";
import { getVisionStatus, transcribeReferences } from "../../vision";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const RAW_REF = "Smith, J. | 2020 | A difficult citation format | Journal of Examples | 10.1234/example.5";

function clearProviderEnvs() {
  vi.stubEnv("AI_PROVIDER", "");
  vi.stubEnv("DEEPSEEK_API_KEY", "");
  vi.stubEnv("DEEPSEEK_MODEL", "");
  vi.stubEnv("DEEPSEEK_BASE_URL", "");
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("GOOGLE_API_KEY", "");
  vi.stubEnv("GEMINI_MODEL", "");
  vi.stubEnv("GEMINI_BASE_URL", "");
}

beforeEach(() => {
  clearProviderEnvs();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("centralized multi-provider configuration", () => {
  it("preserves DeepSeek default behavior when DEEPSEEK_API_KEY is configured (even if GEMINI_API_KEY is also set)", () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "ds-fixture-key");
    vi.stubEnv("GEMINI_API_KEY", "gm-fixture-key");

    const cfg = deepseekConfiguration();
    expect(cfg).toEqual({
      apiKey: "ds-fixture-key",
      model: "deepseek-flash",
      endpoint: "https://api.deepseek.com/chat/completions",
      searchEndpoint: "https://api.deepseek.com/v1/tools/search",
      provider: "DeepSeek",
      isDeepSeek: true,
    });
    expect(chatPayloadExtras(cfg)).toEqual({ thinking: { type: "disabled" } });
    expect(getAIStatus()).toEqual({ available: true, provider: "DeepSeek", model: "deepseek-flash" });
    expect(getClaimStatus()).toMatchObject({ available: true, provider: "DeepSeek", model: "deepseek-flash" });
    expect(getVisualClaimStatus()).toMatchObject({ available: true, provider: "DeepSeek", model: "deepseek-flash" });
    expect(getVisionStatus()).toMatchObject({ available: true, provider: "DeepSeek", model: "deepseek-flash" });
    expect(getAgentStatus()).toMatchObject({ available: true, provider: "DeepSeek", model: "deepseek-flash" });
  });

  it("treats *.deepseek.com hosts as DeepSeek and omits thinking for custom non-DeepSeek gateways", () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "ds-fixture-key");
    vi.stubEnv("DEEPSEEK_BASE_URL", "https://cn.deepseek.com/v1/");
    const sub = deepseekConfiguration();
    expect(sub.isDeepSeek).toBe(true);
    expect(chatPayloadExtras(sub)).toEqual({ thinking: { type: "disabled" } });

    vi.stubEnv("DEEPSEEK_BASE_URL", "https://gateway.example/v1/");
    const gateway = deepseekConfiguration();
    expect(gateway).toMatchObject({
      provider: "DeepSeek",
      isDeepSeek: false,
      endpoint: "https://gateway.example/v1/chat/completions",
      searchEndpoint: "https://gateway.example/v1/tools/search",
    });
    expect(chatPayloadExtras(gateway)).toEqual({});
  });

  it("uses Gemini OpenAI-compat endpoint when AI_PROVIDER=gemini is explicitly set", () => {
    vi.stubEnv("AI_PROVIDER", " Gemini ");
    vi.stubEnv("DEEPSEEK_API_KEY", "ds-fixture-key");
    vi.stubEnv("GEMINI_API_KEY", "gm-fixture-key");

    const cfg = deepseekConfiguration();
    expect(cfg).toEqual({
      apiKey: "gm-fixture-key",
      model: "gemini-2.5-flash",
      endpoint: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      searchEndpoint: undefined,
      provider: "Gemini",
      isDeepSeek: false,
    });
    expect(chatPayloadExtras(cfg)).toEqual({ reasoning_effort: "none" });
    expect(chatPayloadExtras({ ...cfg, model: "gemini-2.0-flash" })).toEqual({});
    expect(getAIStatus()).toEqual({ available: true, provider: "Gemini", model: "gemini-2.5-flash" });
    expect(getClaimStatus()).toMatchObject({ available: true, provider: "Gemini", model: "gemini-2.5-flash" });
    expect(getVisualClaimStatus()).toMatchObject({ available: true, provider: "Gemini", model: "gemini-2.5-flash" });
    expect(getVisionStatus()).toMatchObject({ available: true, provider: "Gemini", model: "gemini-2.5-flash" });
    expect(getAgentStatus()).toMatchObject({ available: true, provider: "Gemini", model: "gemini-2.5-flash" });
  });

  it("supports GOOGLE_API_KEY fallback and custom GEMINI_MODEL / GEMINI_BASE_URL", () => {
    vi.stubEnv("AI_PROVIDER", "gemini");
    vi.stubEnv("GOOGLE_API_KEY", "google-fixture-key");
    vi.stubEnv("GEMINI_MODEL", "gemini-2.5-pro");
    vi.stubEnv("GEMINI_BASE_URL", "https://proxy.example/gemini/v1beta/openai/");

    const cfg = deepseekConfiguration();
    expect(cfg).toEqual({
      apiKey: "google-fixture-key",
      model: "gemini-2.5-pro",
      endpoint: "https://proxy.example/gemini/v1beta/openai/chat/completions",
      searchEndpoint: undefined,
      provider: "Gemini",
      isDeepSeek: false,
    });
  });

  it("does not fall back to DeepSeek when AI_PROVIDER=gemini has no Gemini key", async () => {
    vi.stubEnv("AI_PROVIDER", "gemini");
    vi.stubEnv("DEEPSEEK_API_KEY", "ds-fixture-key");

    expect(getAIStatus()).toEqual({ available: false, provider: "Gemini", model: "gemini-2.5-flash" });
    expect(getClaimStatus()).toMatchObject({ available: false, provider: "Gemini", model: "gemini-2.5-flash" });
    const unconfiguredClaim = await checkClaim({ claim: "The trial found a benefit.", evidenceText: "The trial found no benefit." });
    expect(unconfiguredClaim).toMatchObject({ status: "incomplete", errorCode: "CONFIGURATION" });
    expect(unconfiguredClaim.explanation).toContain("Gemini");
    expect(unconfiguredClaim.explanation).not.toContain("DeepSeek");
  });

  it("auto-fails over to Gemini when DEEPSEEK_API_KEY is empty and GEMINI_API_KEY (or GOOGLE_API_KEY) is set", () => {
    vi.stubEnv("GEMINI_API_KEY", "gm-failover-key");
    expect(deepseekConfiguration()).toEqual({
      apiKey: "gm-failover-key",
      model: "gemini-2.5-flash",
      endpoint: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      searchEndpoint: undefined,
      provider: "Gemini",
      isDeepSeek: false,
    });

    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "google-failover-key");
    expect(deepseekConfiguration()).toMatchObject({
      apiKey: "google-failover-key",
      provider: "Gemini",
      isDeepSeek: false,
    });
  });

  it("does not auto-fail over to Gemini when AI_PROVIDER=deepseek is explicitly locked", () => {
    vi.stubEnv("AI_PROVIDER", "deepseek");
    vi.stubEnv("GEMINI_API_KEY", "gm-failover-key");

    expect(getAIStatus()).toEqual({ available: false, provider: "DeepSeek", model: "deepseek-flash" });
    expect(deepseekConfiguration()).toMatchObject({ apiKey: "", provider: "DeepSeek" });
  });

  it.each([
    "http://generativelanguage.googleapis.com/v1beta/openai",
    "https://user:pass@generativelanguage.googleapis.com/v1beta/openai",
    "https://generativelanguage.googleapis.com/v1beta/openai?key=secret",
    "https://generativelanguage.googleapis.com/v1beta/openai#frag",
    "not-a-valid-url",
  ])("rejects invalid GEMINI_BASE_URL: %s", (badUrl) => {
    vi.stubEnv("AI_PROVIDER", "gemini");
    vi.stubEnv("GEMINI_API_KEY", "gm-fixture-key");
    vi.stubEnv("GEMINI_BASE_URL", badUrl);

    const cfg = deepseekConfiguration();
    expect(cfg.endpoint).toBeUndefined();
    expect(getAIStatus()).toEqual({ available: false, provider: "Gemini", model: "gemini-2.5-flash" });
    expect(JSON.stringify(getAIStatus())).not.toContain("secret");
  });
});

describe("end-to-end payload compatibility and Gemini tool-call handling", () => {
  it("omits thinking on Gemini and accepts finish_reason=stop with a single valid tool call and empty id across all modules", async () => {
    vi.stubEnv("AI_PROVIDER", "gemini");
    vi.stubEnv("GEMINI_API_KEY", "gm-fixture-key");

    // 1. prepareAIReferences
    const aiFetch = vi.fn().mockResolvedValue(Response.json({
      choices: [{
        finish_reason: "stop",
        message: {
          role: "assistant",
          tool_calls: [{
            id: "",
            type: "function",
            function: {
              name: "verify_references",
              arguments: JSON.stringify({ references: [{ sourceIndex: 1, raw: RAW_REF, title: "A difficult citation format" }] }),
            },
          }],
        },
      }],
    }));
    vi.stubGlobal("fetch", aiFetch);
    const aiRes = await prepareAIReferences(RAW_REF);
    expect(aiRes.model).toBe("gemini-2.5-flash");
    expect(aiRes.refs[0].titleGuess).toBe("A difficult citation format");
    const [aiUrl, aiInit] = aiFetch.mock.calls[0];
    expect(aiUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect(new Headers(aiInit.headers).get("authorization")).toBe("Bearer gm-fixture-key");
    expect(JSON.parse(aiInit.body)).not.toHaveProperty("thinking");
    expect(JSON.parse(aiInit.body)).toHaveProperty("reasoning_effort", "none");

    // 2. checkClaim (judge_claim + check_scope via assist.ts)
    const claimFetch = vi.fn().mockImplementation(async (_url, init: RequestInit) => {
      const req = JSON.parse(String(init.body));
      expect(req).not.toHaveProperty("thinking");
      expect(req).toHaveProperty("reasoning_effort", "none");
      const name = req.tool_choice.function.name;
      const args = name === "check_scope"
        ? { qualifiers: [{ qualifier: "The trial", inQuote: true }] }
        : { verdict: "contradicted", explanation: "试验未观察到收益。", citations: [{ sourceId: "source-1", chunkId: "source-1-c1", quote: "no significant benefit" }] };
      return Response.json({
        choices: [{
          finish_reason: "stop",
          message: { role: "assistant", tool_calls: [{ type: "function", function: { name, arguments: JSON.stringify(args) } }] },
        }],
      });
    });
    vi.stubGlobal("fetch", claimFetch);
    const claimRes = await checkClaim({ claim: "The trial found a benefit.", evidenceText: "The trial found no significant benefit after 12 weeks." });
    expect(claimRes).toMatchObject({ status: "complete", verdict: "contradicted", model: "gemini-2.5-flash" });
    expect(claimFetch).toHaveBeenCalledTimes(2);
    expect(claimFetch.mock.calls[0][0]).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");

    // 3. checkVisualClaim
    const vcFetch = vi.fn().mockResolvedValue(Response.json({
      choices: [{
        finish_reason: "stop",
        message: {
          tool_calls: [{
            type: "function",
            function: {
              name: "judge_visual_claim",
              arguments: JSON.stringify({
                evidence: [{ imageIndex: 1, location: "图1", detail: "18%" }],
                checks: [{ assertion: "比例为18%。", scope: "shown", basis: [1], finding: "confirmed", reason: "图1显示18%。" }],
              }),
            },
          }],
        },
      }],
    }));
    vi.stubGlobal("fetch", vcFetch);
    const vcRes = await checkVisualClaim("比例为18%。", [{ bytes: PNG, format: "png" }]);
    expect(vcRes).toMatchObject({ status: "complete", verdict: "supported", model: "gemini-2.5-flash" });
    expect(vcFetch.mock.calls[0][0]).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect(JSON.parse(vcFetch.mock.calls[0][1].body)).not.toHaveProperty("thinking");
    expect(JSON.parse(vcFetch.mock.calls[0][1].body)).toHaveProperty("reasoning_effort", "none");

    // 4. transcribeReferences
    const visionFetch = vi.fn().mockResolvedValue(Response.json({
      choices: [{
        finish_reason: "stop",
        message: {
          role: "assistant",
          tool_calls: [{ type: "function", function: { name: "submit_references", arguments: JSON.stringify({ entries: ["[1] Example reference."] }) } }],
        },
      }],
    }));
    vi.stubGlobal("fetch", visionFetch);
    const visionRes = await transcribeReferences([{ bytes: PNG, format: "png" }]);
    expect(visionRes).toMatchObject({ entries: ["[1] Example reference."], model: "gemini-2.5-flash" });
    expect(visionFetch.mock.calls[0][0]).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect(JSON.parse(visionFetch.mock.calls[0][1].body)).not.toHaveProperty("thinking");
    expect(JSON.parse(visionFetch.mock.calls[0][1].body)).toHaveProperty("reasoning_effort", "none");

    // 5. callAgentModel (synthesizes call_1 when id is empty)
    const agentFetch = vi.fn().mockResolvedValue(Response.json({
      choices: [{
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "", type: "function", function: { name: "finish", arguments: JSON.stringify({ note: "检索结束" }) } }],
        },
      }],
      usage: { total_tokens: 42 },
    }));
    vi.stubGlobal("fetch", agentFetch);
    const turn = await callAgentModel([{ role: "user", content: "hi" }], [], new AbortController().signal);
    expect(turn).toEqual({
      content: null,
      calls: [{ id: "call_1", name: "finish", arguments: JSON.stringify({ note: "检索结束" }) }],
      tokens: 42,
      model: "gemini-2.5-flash",
    });
    expect(agentFetch.mock.calls[0][0]).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect(JSON.parse(agentFetch.mock.calls[0][1].body)).not.toHaveProperty("thinking");
    expect(JSON.parse(agentFetch.mock.calls[0][1].body)).toHaveProperty("reasoning_effort", "none");
  });

  it("omits thinking when using a custom non-DeepSeek DEEPSEEK_BASE_URL", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "ds-fixture-key");
    vi.stubEnv("DEEPSEEK_BASE_URL", "https://gateway.example/v1/");

    const fetcher = vi.fn().mockResolvedValue(Response.json({
      choices: [{
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          tool_calls: [{
            id: "c1",
            type: "function",
            function: {
              name: "judge_claim",
              arguments: JSON.stringify({ verdict: "insufficient_evidence", explanation: "缺少相关结局。", citations: [] }),
            },
          }],
        },
      }],
    }));
    vi.stubGlobal("fetch", fetcher);

    const res = await checkClaim({ claim: "Trial improved sleep.", evidenceText: "Only eligibility criteria were reported." });
    expect(res).toMatchObject({ status: "complete", verdict: "insufficient_evidence" });
    expect(fetcher.mock.calls[0][0]).toBe("https://gateway.example/v1/chat/completions");
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).not.toHaveProperty("thinking");
  });

  it("still enforces strict schema and grounding on Gemini when finish_reason=stop lacks a valid tool call or fabricates quotes", async () => {
    vi.stubEnv("AI_PROVIDER", "gemini");
    vi.stubEnv("GEMINI_API_KEY", "gm-fixture-key");

    // stop without tool_calls -> rejected
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "supported" } }],
    })));
    await expect(prepareAIReferences(RAW_REF)).rejects.toThrow(/工具|中断/);
    expect(await checkClaim({ claim: "Trial helped.", evidenceText: "The trial found no benefit." }))
      .toMatchObject({ status: "incomplete", verdict: null, errorCode: "INVALID_MODEL_RESPONSE" });

    // stop with valid tool_calls but fabricated quote -> rejected
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      choices: [{
        finish_reason: "stop",
        message: {
          role: "assistant",
          tool_calls: [{
            id: "",
            type: "function",
            function: {
              name: "judge_claim",
              arguments: JSON.stringify({
                verdict: "supported",
                explanation: "伪造支持。",
                citations: [{ sourceId: "source-1", chunkId: "source-1-c1", quote: "fabricated quote not in text" }],
              }),
            },
          }],
        },
      }],
    })));
    expect(await checkClaim({ claim: "Trial helped.", evidenceText: "The trial found no benefit." }))
      .toMatchObject({ status: "incomplete", verdict: null, errorCode: "INVALID_MODEL_RESPONSE" });

    // parseAssistantTurn keeps strict DeepSeek defaults when allowCompatToolCall is false
    const stopWithCall = {
      choices: [{
        finish_reason: "stop",
        message: { role: "assistant", content: null, tool_calls: [{ id: "", type: "function", function: { name: "finish", arguments: "{}" } }] },
      }],
    };
    expect(parseAssistantTurn(stopWithCall).calls).toEqual([]);
    expect(parseAssistantTurn(stopWithCall, { allowCompatToolCall: true }).calls).toEqual([
      { id: "call_1", name: "finish", arguments: "{}" },
    ]);
  });
});
