import { afterEach, describe, expect, it, vi } from "vitest";
import { hybridRetrieve } from "../assist";
import { localResearchTerms, measurementCandidates } from "../retrieval";

const chunks = [
  "Enrollment reached 250 readers at the end of the week.",
  "The page advanced after a delay of 25 ms.",
  "Each participant was invited to read an MS Word document.",
  "A display window measured 250 millimeters.",
  "The software recorded response latency in milliseconds.",
].map((text, index) => ({ text, start: 100 * index, end: 100 * index + text.length, sourceId: "s", id: "k" + index, score: 0 }));

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
describe("unit fallback without semantic or expanded retrieval", () => {
  it("requires two distinct concepts and only matches whole English words", () => {
    expect(localResearchTerms("显著显著")).toEqual([]);
    expect(localResearchTerms("The incomplete experimenter")).toEqual([]);
    expect(localResearchTerms("Participants completed surveys.").join(" ")).toContain("问卷");
    expect(localResearchTerms("随机分组实验").join(" ")).toContain("allocated");
  });
  it("considers opposite findings from the other language while leaving explicit overrides untouched", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "local-test-key");
    vi.stubEnv("DEEPSEEK_BASE_URL", "https://example.test");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network")));
    const data = [...chunks, { ...chunks[0], id: "other", text: "There was no significant difference in accuracy." }];
    const claim = "两组的准确率差异显著。";
    const signal = new AbortController().signal;
    const options = { vector: false, rerank: false };
    const found = await hybridRetrieve(claim, data, signal, options);
    expect(found.chunks[0].id).toBe("other");
    expect(found.warnings.join("")).toContain("术语表");
    expect(found.expansion).toBeUndefined();
    expect((await hybridRetrieve(claim, data, signal, { ...options, expand: false })).chunks).toEqual([]);
    expect((await hybridRetrieve(claim, data, signal, { ...options, expansion: [] })).chunks).toEqual([]);
  });
  it("looks for measured values rather than bare acronyms or equal numbers", () => {
    expect(measurementCandidates("页面延迟250毫秒后切换。", chunks, 3).map(c => c.id)).toEqual(["k1"]);
    expect(measurementCandidates("The delay was 250 ms.", [{ ...chunks[0], text: "延迟25毫秒。" }], 3)).toHaveLength(1);
    expect(measurementCandidates("窗口宽25毫米。", chunks, 3).map(c => c.id)).toEqual(["k3"]);
    expect(measurementCandidates("有250名读者报名。", chunks, 3)).toEqual([]);
    expect(measurementCandidates("等待25秒", chunks, 3)).toEqual([]);
  });
  it("retains the original lexical result, flags the fallback and leaves a requested lexical-only run alone", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "local-test-key");
    vi.stubEnv("DEEPSEEK_BASE_URL", "https://example.test");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network")));
    const claim = "页面等待250毫秒。";
    const result = await hybridRetrieve(claim, chunks, new AbortController().signal, { vector: false, rerank: false });
    expect(result.chunks.map(c => c.id)).toEqual(expect.arrayContaining(["k0", "k1"]));
    expect(result.warnings.join("")).toContain("计量单位");
    const control = await hybridRetrieve(claim, chunks, new AbortController().signal, { vector: false, rerank: false, expand: false });
    expect(control.chunks.map(c => c.id)).not.toContain("k1");
    expect(control.warnings).toEqual([]);
  });
});
