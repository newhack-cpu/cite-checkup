import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkContradictionScope, resolveClaimSpan } from "../assist";

beforeEach(() => {
  vi.stubEnv("DEEPSEEK_API_KEY", "test-only");
  vi.stubEnv("DEEPSEEK_BASE_URL", "https://api.deepseek.com");
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

function answer(index: number, opposingQuote: string, answerSpan = "four registers") {
  return { index, comparison: "Both texts describe the same case.", basis: "same_attribute", role: "asserted_answer", answerSpan, coexistence: "mutually_exclusive", opposingQuote, scopeQuote: "" };
}

const restriction = (index: number) => ({ index, comparison: "The quoted result concerns different conditions.", basis: "different_or_unknown", role: "restriction", answerSpan: "", coexistence: "possible_or_unknown", opposingQuote: "", scopeQuote: "" });

async function review(claim: string, quote: string | string[], flagged: string[], items: unknown[], context = Array.isArray(quote) ? quote.join(" ") : quote) {
  const calls: string[] = [];
  const fetcher = vi.fn(async (_input: unknown, init: RequestInit) => {
    const name = JSON.parse(String(init.body)).tool_choice.function.name;
    calls.push(name);
    const ordinary = { comparison: "The disputed answer is an independently reported fact.", finding: "ordinary_scope", assertion: "", memberQuote: "", resultQuote: "" };
    const args = name === "check_scope" ? { qualifiers: flagged.map(qualifier => ({ qualifier, inQuote: false })) }
      : name === "check_set_scope" ? ordinary : { items };
    const call = { name, arguments: JSON.stringify(args) };
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ function: call }] } }] });
  });
  vi.stubGlobal("fetch", fetcher);
  const result = await checkContradictionScope(claim, Array.isArray(quote) ? quote : [quote], [context], new AbortController().signal);
  expect(calls.filter(name => name !== "check_set_scope")).toEqual(flagged.length ? ["check_scope", "review_scope_answers"] : ["check_scope"]);
  return result;
}

describe("audit of flagged contradiction scope", () => {
  it.each([
    { step: "check_scope", claim: "The terminal uses four registers at half load.", expected: null },
    { step: "check_set_scope", claim: "Every terminal uses four registers at half load.", expected: { sameScope: false, missing: ["at half load"] } },
    { step: "review_scope_answers", claim: "The terminal uses four registers at half load.", expected: { sameScope: false, missing: ["at half load"] } },
  ])("preserves the existing review fallback when $step alone times out", async ({ step, claim, expected }) => {
    vi.useFakeTimers();
    const tools: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const name = JSON.parse(String(init.body)).tool_choice.function.name;
      tools.push(name);
      if (name === step) return new Promise<Response>(() => {});
      const args = { qualifiers: [{ qualifier: "at half load", inQuote: false }] };
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] } }] });
    }));
    const quote = "At full load the terminal uses seven registers.";
    const pending = expect(checkContradictionScope(claim, [quote], [quote], new AbortController().signal)).resolves.toEqual(expected);
    await Promise.all([pending, vi.advanceTimersByTimeAsync(15_000)]);
    expect(tools).toEqual(step === "check_scope" ? [step] : ["check_scope", step]);
  });

  it.each([
    ["The counter uses four registers.", "The counter uses seven registers.", "four registers", "uses seven registers"],
    ["The logger records the median.", "The logger records the maximum.", "records the median", "records the maximum"],
  ])("keeps a conflict for an incompatible, located answer to the same question", async (claim, quote, flagged, alternative) => {
    expect(await review(claim, quote, [flagged], [answer(0, alternative, flagged)])).toEqual({ sameScope: true, missing: [] });
  });

  it("preserves a missing condition alongside an incompatible answer and handles reverse item order", async () => {
    const scope = await review("At half load the counter uses four registers.", "The counter uses seven registers.",
      ["At half load", "four registers"], [answer(1, "uses seven registers"), restriction(0)]);
    expect(scope).toEqual({ sameScope: false, missing: ["At half load"] });
  });

  it.each([
    ["At 50 kPa the delay is 8 ms.", "At 50 kPa", "At 5 kPa the delay is 3 ms."],
    ["During retrieval the delay is 8 ms.", "During retrieval", "During training the delay is 3 ms."],
    ["The field measurements confirm frost.", "field measurements", "The simulation indicates frost is possible."],
  ])("retains uncovered operating conditions, tasks and evidence types", async (claim, flagged, quote) => {
    expect(await review(claim, quote, [flagged], [restriction(0)])).toEqual({ sameScope: false, missing: [flagged] });
  });

  it.each([
    ["four registers", "only in the full passage"],
    ["a claim phrase that is absent", "uses seven registers"],
    ["four registers", "seven"],
  ])("retains flags when a claimed or quoted span cannot be verified", async (flagged, alternative) => {
    const quote = "The counter uses seven registers.";
    const scope = await review("The counter uses four registers.", quote, [flagged], [answer(0, alternative)],
      quote + " This result appears only in the full passage.");
    expect(scope).toEqual({ sameScope: false, missing: [flagged] });
  });

  it.each([
    { ...answer(0, "At full load"), role: "restriction" },
    { ...answer(0, "At full load"), coexistence: "possible_or_unknown" },
  ])("does not let a quoted phrase alone override a missing condition", async item => {
    expect(await review("At half load the counter uses four registers.", "At full load the counter uses seven registers.",
      ["At half load"], [item])).toEqual({ sameScope: false, missing: ["At half load"] });
  });

  it.each([
    [answer(0, "uses seven registers"), answer(0, "uses seven registers")],
    [answer(1, "uses seven registers")],
    [answer(1, "uses seven registers"), { ...restriction(0), role: "something_else" }],
  ])("retains all flags on malformed, duplicated or incomplete coverage", async (...items) => {
    const flagged = ["At half load", "four registers"];
    expect(await review("At half load the counter uses four registers.", "The counter uses seven registers.", flagged, items))
      .toEqual({ sameScope: false, missing: flagged });
  });

  it("accepts a completed first read directly when no restriction was flagged", async () => {
    expect(await review("The counter uses four registers.", "The counter uses seven registers.", [], [])).toEqual({ sameScope: true, missing: [] });
  });

  it("retains a subgroup when the incompatible value occurs elsewhere in the claim", async () => {
    expect(await review("Half of the defective items broke.", "Ten percent of all items broke.", ["defective items"],
      [answer(0, "Ten percent of all items", "Half")])).toEqual({ sameScope: false, missing: ["defective items"] });
  });

  it("allows an anchored answer to include its surrounding modal verb", async () => {
    expect(await review("It must read twice.", "It reads exactly once.", ["read twice"],
      [answer(0, "reads exactly once", "must read twice")])).toEqual({ sameScope: true, missing: [] });
    expect(await review("It must read twice.", "It reads exactly once.", ["read twice"],
      [answer(0, "reads exactly once", "may read twice")])).toEqual({ sameScope: false, missing: ["read twice"] });
  });

  const claim = "The reader must scan the ticket it validated again to issue its receipt.";
  const quote = "The scan validates a ticket and issues its receipt in the same scan.";
  const flagged = "the ticket it validated";
  const linked = { ...answer(0, "issues its receipt in the same scan"), basis: "linked_output", role: "restriction", scopeQuote: "validates a ticket and issues its receipt" };

  it("accepts a procedure's linked output when one citation grounds both the identity and the conflict", async () => {
    expect(await review(claim, quote, [flagged], [linked])).toEqual({ sameScope: true, missing: [] });
  });

  it.each([
    { ...linked, scopeQuote: undefined }, { ...linked, scopeQuote: "validates the externally supplied ticket" },
    { ...linked, coexistence: "possible_or_unknown" }, { ...linked, scopeQuote: 4 },
    { ...linked, basis: "different_or_unknown" }, { ...linked, basis: "same_attribute" },
  ])("retains the flagged referent without a located link or incompatible result", async item => {
    expect(await review(claim, quote, [flagged], [item])).toEqual({ sameScope: false, missing: [flagged] });
  });

  it("keeps an externally supplied subset even if a different flag for the same workflow was resolved", async () => {
    const stage = "during offline replay";
    expect(await review(claim + " This applies " + stage + ".", quote, [flagged, stage], [linked, restriction(1)]))
      .toEqual({ sameScope: false, missing: [stage] });
  });

  it("does not join evidence about different records or stages across quotations", async () => {
    const quotes = ["The first scan validates each paper ticket.", "The second scanner issues its receipt in the same scan."];
    expect(await review(claim, quotes, [flagged], [{ ...linked, scopeQuote: "validates each paper ticket" }]))
      .toEqual({ sameScope: false, missing: [flagged] });
  });

  const purpose = "To study scale";
  const comparison = purpose + ", they sampled more on X than on Y.";
  const result = "They sampled ten on X and twenty on Y.";
  const orders = { claimA: "X", claimB: "Y", quoteA: "X", quoteB: "Y", claimOrder: "greater", quoteOrder: "less",
    sameMeasureAndCases: true, passage: "sampled ten on X and twenty on Y" };
  const identified = { ...restriction(0), role: "background_purpose", orderedComparison: orders };

  it("retains a conflict for an identified comparison even when its stated motive is unreported", async () => {
    expect(await review(comparison, result, [purpose], [identified])).toEqual({ sameScope: true, missing: [] });
  });

  it.each([
    { ...identified, role: "restriction" }, { ...identified, orderedComparison: undefined },
    { ...identified, orderedComparison: { ...orders, sameMeasureAndCases: false } },
    { ...identified, orderedComparison: { ...orders, passage: "an unrelated comparison" } },
    { ...identified, orderedComparison: { ...orders, claimOrder: "less" } },
    { ...identified, orderedComparison: { ...orders, quoteOrder: "unknown" } },
    { ...identified, orderedComparison: { ...orders, claimA: "Z" } },
    { ...identified, orderedComparison: { ...orders, quoteA: "Z" } },
    { ...identified, orderedComparison: { ...orders, quoteA: "Y", quoteB: "X" } },
    { ...identified, orderedComparison: { ...orders, claimB: "X" } },
    { ...identified, answerSpan: "study scale" },
  ])("requires an incidental motive and two grounded, incompatible orders for the same comparison", async item => {
    expect(await review(comparison, result, [purpose], [item])).toEqual({ sameScope: false, missing: [purpose] });
  });

  it("preserves a purpose-specific subset and does not combine the two cases across independent citations", async () => {
    const specific = "only for scale experiments";
    expect(await review("They sampled more on X than Y " + specific + ".", result, [specific], [restriction(0)]))
      .toEqual({ sameScope: false, missing: [specific] });
    const quotes = ["They ran earlier tests on X and Y.", "They sampled ten in the follow-up."];
    const split = { ...identified, orderedComparison: { ...orders, passage: quotes.join(" ") } };
    expect(await review(comparison, quotes, [purpose], [split])).toEqual({ sameScope: false, missing: [purpose] });
  });

  it("requires a grounded incompatible start time before clearing a time qualifier", async () => {
    const onset = "Only after sunset does the station record air pressure.";
    const earlier = "The station records air pressure before sunset.";
    expect(await review(onset, earlier, ["after sunset"], [answer(0, "records air pressure before sunset", "after sunset")]))
      .toEqual({ sameScope: true, missing: [] });
    expect(await review("The station also records air pressure after sunset.", earlier, ["after sunset"], [restriction(0)]))
      .toEqual({ sameScope: false, missing: ["after sunset"] });
  });

  it("resolves a recombined coordinated qualifier grounded in the claim (PJ-2) while blocking fabricated and unreported subgroup flags", async () => {
    const pjClaim = "In the pull-tab food packaging study, the sample included both left-handed and right-handed university students so that handedness effects could be compared directly.";
    const pjQuote = "Only right-handed participants were included to control for potential confounds related to handedness.";
    // Recombined coordinated span maps cleanly to the covering claim span
    expect(resolveClaimSpan("left-handed university students", pjClaim)).toBe("left-handed and right-handed university students");
    expect(resolveClaimSpan("左利手大学生", "本研究纳入了左利手和右利手大学生。")).toBe("左利手和右利手大学生");
    // Negative controls: fabricated words, cross-sentence stitching, word-boundary substring, and out-of-order words
    expect(resolveClaimSpan("left-handed high-school students", pjClaim)).toBeNull();
    expect(resolveClaimSpan("a claim phrase that is absent", "The counter uses four registers.")).toBeNull();
    expect(resolveClaimSpan("age study", pjClaim)).toBeNull();
    expect(resolveClaimSpan("adults placebo", "Healthy adults received drug A. Later, pregnant women received placebo.")).toBeNull();
    expect(resolveClaimSpan("2020 improved", "In 2020, hospitalized patients over 80 improved.")).toBeNull();

    // PJ-2 genuine asserted_answer conflict with answerSpan="left-handed" or full covering span clears cleanly
    expect(await review(pjClaim, pjQuote, ["left-handed university students"], [
      answer(0, "Only right-handed participants were included", "left-handed"),
    ])).toEqual({ sameScope: true, missing: [] });
    expect(await review(pjClaim, pjQuote, ["left-handed university students"], [
      answer(0, "Only right-handed participants were included", "both left-handed and right-handed university students"),
    ])).toEqual({ sameScope: true, missing: [] });

    // Negative control: cannot clear recombined flag using an excluded gap word ("right-handed")
    expect(await review(pjClaim, pjQuote, ["left-handed university students"], [
      answer(0, "Only right-handed participants were included", "right-handed"),
    ])).toEqual({ sameScope: false, missing: ["left-handed university students"] });

    // Negative control: genuine unreported coordinated subgroup classified as restriction is retained
    const subgroupClaim = "Both left-handed and right-handed university students showed faster reaction times.";
    const rightOnlyQuote = "Right-handed university students showed no change in reaction times.";
    expect(await review(subgroupClaim, rightOnlyQuote, ["left-handed university students"], [
      restriction(0),
    ])).toEqual({ sameScope: false, missing: ["left-handed university students"] });

    // P0 #3 negative controls: non-coordinated gaps MUST NOT stitch words across clauses or populations
    const pediatricClaim = "The drug did not improve survival in pediatric patients.";
    const adultQuote = "In adult patients, the drug significantly improved survival.";
    expect(resolveClaimSpan("improve pediatric patients", pediatricClaim)).toBeNull();
    expect(resolveClaimSpan("2020 improved", "In 2020 hospitalized patients over 80 improved.")).toBeNull();
    expect(resolveClaimSpan("improve pediatric patients", "The drug did not improve pain and survival in pediatric patients.")).toBeNull();
    expect(await review(pediatricClaim, adultQuote, ["pediatric patients"], [
      answer(0, "the drug significantly improved survival", "improve pediatric patients"),
    ])).toEqual({ sameScope: false, missing: ["pediatric patients"] });

    // Chinese opposite-group negative control: never stitch 对照组 with 显著 across contrasting clause
    const zhOppositeClaim = "对照组患者未见明显改善而实验组患者表现出显著疗效。";
    const zhOppositeQuote = "实验组患者未见显著疗效。";
    expect(resolveClaimSpan("对照组显著", zhOppositeClaim)).toBeNull();
    expect(resolveClaimSpan("对照组显著", "对照组和空白组未见明显改善而实验组表现出显著疗效。")).toBeNull();
    expect(await review(zhOppositeClaim, zhOppositeQuote, ["对照组"], [
      answer(0, "实验组患者未见显著疗效", "对照组显著"),
    ])).toEqual({ sameScope: false, missing: ["对照组"] });
  });

  it("P0 #3 (Round 8): closes comma-started, negation/contrast, vs/versus, and ZH comma bypasses while allowing Han-ASCII coordination", async () => {
    // 1. EN comma+and bypass
    const commaClaim = "In pediatric patients, drug A and drug B caused severe fever.";
    const commaQuote = "In adult patients, drug A and drug B caused no fever.";
    expect(resolveClaimSpan("pediatric patients fever", commaClaim)).toBeNull();
    expect(await review(commaClaim, commaQuote, ["pediatric patients"], [
      answer(0, "drug A and drug B caused no fever", "pediatric patients fever"),
    ])).toEqual({ sameScope: false, missing: ["pediatric patients"] });

    // 2. EN negation / exclusion bypass
    const negClaim = "The drug improved pain and fever in adults, not pediatric patients.";
    const negQuote = "The drug failed to improve pain and fever in adults.";
    expect(resolveClaimSpan("improved pain pediatric patients", negClaim)).toBeNull();
    expect(resolveClaimSpan("improved pain pediatric patients", "The drug improved pain and fever rather than pediatric patients.")).toBeNull();
    expect(resolveClaimSpan("improved pain pediatric patients", "The drug improved pain and fever instead of pediatric patients.")).toBeNull();
    expect(resolveClaimSpan("improved pain pediatric patients", "The drug improved pain and fever without pediatric patients.")).toBeNull();
    expect(resolveClaimSpan("improved pain pediatric patients", "The drug improved pain and fever excluding pediatric patients.")).toBeNull();
    expect(resolveClaimSpan("drug A reduced", "Drug A vs. Drug B reduced mortality.")).toBeNull();
    expect(resolveClaimSpan("drug A reduced", "Drug A versus Drug B reduced mortality.")).toBeNull();
    expect(await review(negClaim, negQuote, ["pediatric patients"], [
      answer(0, "failed to improve pain and fever in adults", "improved pain pediatric patients"),
    ])).toEqual({ sameScope: false, missing: ["pediatric patients"] });

    // 3. ZH comma clause after coordination bypass
    const zhCommaClaim = "老年组和中年组明显改善，青年组未改善。";
    const zhCommaQuote = "青年组表现出明显改善。";
    expect(resolveClaimSpan("老年组未改善", zhCommaClaim)).toBeNull();
    expect(await review(zhCommaClaim, zhCommaQuote, ["老年组"], [
      answer(0, "青年组表现出明显改善", "老年组未改善"),
    ])).toEqual({ sameScope: false, missing: ["老年组"] });

    // 4. ZH contrast ('不同' / '并非' / '而非' / '除外') bypass
    const zhContrastClaim = "A组与B组不同，B组显著提高。";
    const zhContrastQuote = "B组未见显著提高。";
    expect(resolveClaimSpan("A组提高", zhContrastClaim)).toBeNull();
    expect(resolveClaimSpan("A组提高", "A组与B组不同导致B组显著提高。")).toBeNull();
    expect(resolveClaimSpan("A组提高", "A组与B组并非同时提高。")).toBeNull();
    expect(resolveClaimSpan("A组提高", "A组与B组除外C组显著提高。")).toBeNull();
    expect(await review(zhContrastClaim, zhContrastQuote, ["A组"], [
      answer(0, "B组未见显著提高", "A组提高"),
    ])).toEqual({ sameScope: false, missing: ["A组"] });

    // Positive controls: Oxford comma coordination & legitimate Han-ASCII boundary ("疗法A均未改善")
    expect(resolveClaimSpan("left-handed university students", "The sample included left-handed, and right-handed university students."))
      .toBe("left-handed, and right-handed university students");
    const zhCoordClaim = "疗法A和疗法B均未改善患者预后。";
    const zhCoordQuote = "疗法A显著改善了患者预后。";
    expect(resolveClaimSpan("疗法A均未改善", zhCoordClaim)).toBe("疗法A和疗法B均未改善");
    expect(await review(zhCoordClaim, zhCoordQuote, ["疗法A均未改善"], [
      answer(0, "疗法A显著改善了患者预后", "疗法A均未改善"),
    ])).toEqual({ sameScope: true, missing: [] });
  });
});

describe("counterexamples to universal and exclusive claims", () => {
  const claim = "Every meter in the batch passed inspection.";
  const cited = "One meter in this batch failed inspection.";
  const witness = { comparison: "One batch member failed this inspection.", finding: "member_conflict",
    assertion: "Every meter in the batch", memberQuote: "One meter in this batch", resultQuote: "failed inspection" };
  const noWitness = { comparison: "No failed meter in this batch is reported.", finding: "no_witness",
    assertion: "Every meter in the batch", memberQuote: "", resultQuote: "" };

  async function check(finding: unknown, flagged: string[], quotes = [cited], context = quotes, text = claim) {
    const tools: string[] = [];
    const fetcher = vi.fn(async (_input: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      const tool = request.tool_choice.function.name;
      tools.push(tool);
      const args = tool === "check_scope" ? { qualifiers: flagged.map(qualifier => ({ qualifier, inQuote: false })) }
        : tool === "check_set_scope" ? finding : { items: flagged.map((_, index) => restriction(index)) };
      if (tool === "check_set_scope") expect(JSON.parse(request.messages[1].content)).toEqual({ claim: text, quotes, context, flagged });
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ function: { name: tool, arguments: JSON.stringify(args) } }] } }] });
    });
    vi.stubGlobal("fetch", fetcher);
    const result = await checkContradictionScope(text, quotes, context, new AbortController().signal);
    return { result, tools };
  }

  it("accepts a grounded exception even when the first reader added a gloss or flagged both the group and its member", async () => {
    expect(await check(witness, ["the batch (the study group)", "Every meter"])).toEqual({
      result: { sameScope: true, missing: [] }, tools: ["check_scope", "check_set_scope"],
    });
  });

  it("checks an explicit counterexample even when the populations match on the first read", async () => {
    expect(await check(noWitness, [], ["Only meters in this batch passed inspection."])).toEqual({
      result: { sameScope: false, missing: ["Every meter in the batch"], reason: "no_counterexample" },
      tools: ["check_scope", "check_set_scope"],
    });
  });

  it.each([
    { ...witness, assertion: "A different group" }, { ...witness, memberQuote: "" }, { ...witness, resultQuote: "failed" },
    { ...witness, resultQuote: "was excluded from inspection" }, { ...witness, finding: "looks_unlikely" },
    { ...witness, comparison: "" }, { ...witness, extra: true }, { ...noWitness, memberQuote: "One meter" },
  ])("retains the original missing condition when a witness fails validation", async finding => {
    const { result } = await check(finding, ["the batch"], [cited], [cited+" An unrelated line was excluded from inspection."]);
    expect(result).toEqual({ sameScope: false, missing: ["the batch"] });
  });

  it("requires the member and its opposing result to occur in the same citation", async () => {
    const { result } = await check(witness, [], ["One meter in this batch was selected.", "A different batch failed inspection."]);
    expect(result).toBeNull();
  });

  it("continues the existing scope check for an independent factual conflict", async () => {
    const ordinary = { comparison: "The disputed fact is the inspection temperature.", finding: "ordinary_scope",
      assertion: "", memberQuote: "", resultQuote: "" };
    const { result, tools } = await check(ordinary, ["at 60 °C"], [cited], [cited], claim+" Testing at 60 °C took an hour.");
    expect(tools).toEqual(["check_scope", "check_set_scope", "review_scope_answers"]);
    expect(result).toEqual({ sameScope: false, missing: ["at 60 °C"] });
  });

  const existential = "At least one eligible panel has a negative charge.";
  const universal = "Every eligible panel has strictly positive charge.";
  const exclusion = { comparison: "The quote excludes a negative charge for each eligible panel.", finding: "domain_exclusion",
    assertion: "At least one eligible panel", memberQuote: "Every eligible panel", resultQuote: "has strictly positive charge" };

  it.each(["At least one eligible panel", "Some eligible panel", "There exists an eligible panel", "至少存在一个合格面板", "有些合格面板"])(
    "accepts an exhaustive, grounded opposing result without a named individual (%s)", async quantifier => {
      const text = quantifier + " has a negative charge.";
      expect(await check({ ...exclusion, assertion: quantifier }, [quantifier], [universal], [universal], text)).toEqual({
        result: { sameScope: true, missing: [] }, tools: ["check_scope", "check_set_scope"],
      });
    });

  it.each([
    { ...exclusion, assertion: "Three other panels" },
    { ...exclusion, memberQuote: "" },
    { ...exclusion, memberQuote: "Every tested cell" },
    { ...exclusion, resultQuote: "has zero charge" },
    { ...exclusion, resultQuote: "po" },
  ])("requires the reported domain and incompatible result to be present in the cited text", async finding => {
    const { result } = await check(finding, [exclusion.assertion], [universal], ["Every tested cell has zero charge."], existential);
    expect(result).toEqual({ sameScope: false, missing: [exclusion.assertion] });
  });

  it("requires a single citation to ground exhaustive coverage and the contrary result", async () => {
    const quotes = ["Every eligible panel was inspected.", "A replacement cell has strictly positive charge."];
    expect((await check(exclusion, [], quotes, quotes, existential)).result).toBeNull();
  });

  it.each(["都漏水", "每个箱子都漏水"])("grounds a short predicate adjoining its domain or in the complete sentence (%s)", async resultQuote => {
    const text = "至少有一个箱子不漏水。";
    const quotes = ["每个箱子都漏水。"];
    const found = { ...exclusion, assertion: "至少有一个箱子", memberQuote: "每个箱子", resultQuote };
    expect((await check(found, [found.assertion], quotes, quotes, text)).result).toEqual({ sameScope: true, missing: [] });
  });

  it.each([
    ["全员。", "全员"], ["全员全员。", "全员全员"], ["全员？？", "？？"],
    ["全员在场时清点箱子。", "全员在场"], ["全员都到齐。", "均缺席"],
  ])("rejects a repeated subject, punctuation, incomplete clause or absent predicate (%s)", async (quote, resultQuote) => {
    const text = "至少有一名成员缺席。";
    const found = { ...exclusion, assertion: "至少有一名成员", memberQuote: "全员", resultQuote };
    expect((await check(found, [found.assertion], [quote], [quote], text)).result).toEqual({ sameScope: false, missing: [found.assertion] });
  });

  it("does not treat incidental substrings as existential claims", async () => {
    const text = "The panel's charge was somewhat negative.";
    expect((await check(exclusion, [], [universal], [universal], text)).tools).toEqual(["check_scope"]);
  });

  it("rejects the new proof type for an ordinary universal assertion", async () => {
    expect((await check({ ...witness, finding: "domain_exclusion" }, [], [cited])).result).toBeNull();
  });
});

describe("explicit method exclusions", () => {
  it.each([
    ["Samples were sorted by weight, never by color.", true],
    ["Samples were never sorted by color during the final pass.", false],
    ["It was never reported whether samples were sorted by color.", false],
    ["Samples were never sorted by color except on the first pass.", false],
  ] as const)("checks absolute procedure rules against a documented occurrence: %s", async (quote, accepted) => {
    const claim = "Samples were sorted by color on the first pass.";
    const context = "All samples went through the first pass. " + quote;
    const item = { ...restriction(0), basis: "same_attribute", coexistence: "mutually_exclusive", opposingQuote: quote };
    expect(await review(claim, quote, ["first pass"], [item], context)).toMatchObject({ sameScope: accepted });
  });
  it("does not infer an undocumented phase from an absolute rule", async () => {
    const quote = "Samples were sorted by weight, never by color.";
    const item = { ...restriction(0), basis: "same_attribute", coexistence: "mutually_exclusive", opposingQuote: quote };
    expect(await review("The last run used color.", quote, ["last run"], [item])).toMatchObject({ sameScope: false });
  });
  function methodItem(
    claimClause: string, caseQuote: string, opposingQuote: string,
    kind: "direct_denial" | "closed_composition" = "direct_denial",
  ) {
    return {
      ...restriction(0),
      comparison: "The quoted protocol excludes the asserted case.",
      basis: "same_attribute", coexistence: "mutually_exclusive",
      opposingQuote,
      methodExclusion: { kind, claimClause, caseQuote, sameDesign: true, samePeriod: true },
    };
  }

  const blind = "Both participants and assessors were blinded throughout the trial.";
  const denied = "Assessors were blinded, but participants could not be blinded.";
  const sample = "The sample included both left-handed and right-handed university students.";
  const closed = "Only right-handed university students were recruited.";

  it("recognizes an expressly denied role in a coordinated method", async () => {
    const result = await review(blind, denied, ["participants"], [
      methodItem(blind, "participants", denied),
    ]);
    expect(result).toMatchObject({ sameScope: true, missing: [] });
  });

  it("recognizes a closed composition with a recombined claim span", async () => {
    const result = await review(sample, closed, ["left-handed university students"], [
      methodItem(sample, "right-handed university students", closed, "closed_composition"),
    ]);
    expect(result).toMatchObject({ sameScope: true, missing: [] });
  });

  it("accepts a Chinese explicit exclusion after ordinary set review", async () => {
    const claim = "参与者和评估者均在整个试验期间接受盲法。";
    const quote = "评估者接受盲法，但参与者无法设盲。";
    expect(await review(claim, quote, ["参与者"], [
      methodItem(claim, "参与者", quote),
    ])).toMatchObject({ sameScope: true, missing: [] });
  });

  it("does not infer denial from an unmentioned role", async () => {
    const quote = "Assessors were blinded throughout the trial.";
    expect(await review(blind, quote, ["participants"], [restriction(0)]))
      .toMatchObject({ sameScope: false, missing: ["participants"] });
  });

  it("rejects non-reporting even with a proposed denial proof", async () => {
    const quote = "Blinding of participants was not reported.";
    expect(await review(blind, quote, ["participants"], [
      methodItem(blind, "participants", quote),
    ])).toMatchObject({ sameScope: false, missing: ["participants"] });
  });

  it("does not transfer a denial from a different time", async () => {
    const claim = "The participants were blinded at follow-up.";
    const quote = "At enrollment participants were not blinded.";
    const item = methodItem(claim, "participants", quote);
    item.methodExclusion.samePeriod = false;
    expect(await review(claim, quote, ["participants"], [item]))
      .toMatchObject({ sameScope: false, missing: ["participants"] });
  });

  it("does not transfer an exclusion from another arm", async () => {
    const quote = "In the pilot arm only right-handed students were recruited.";
    const item = methodItem(sample, "right-handed students", quote, "closed_composition");
    item.methodExclusion.sameDesign = false;
    expect(await review(sample, quote, ["left-handed"], [item]))
      .toMatchObject({ sameScope: false, missing: ["left-handed"] });
  });

  it("keeps an unreported subgroup when only a pooled result is available", async () => {
    const claim = "The response rate in younger participants was 70%.";
    const quote = "Only overall results were reported for participants: 18%.";
    expect(await review(claim, quote, ["younger participants"], [
      methodItem(claim, "participants", quote, "closed_composition"),
    ])).toMatchObject({ sameScope: false, missing: ["younger participants"] });
  });

  it("does not turn an observed sample subset into an exhaustive rule", async () => {
    const quote = "Right-handed university students were recruited.";
    expect(await review(sample, quote, ["left-handed"], [
      methodItem(sample, "Right-handed university students", quote, "closed_composition"),
    ])).toMatchObject({ sameScope: false, missing: ["left-handed"] });
  });

  it("does not accept a denial found only in context", async () => {
    const quote = "Assessors were blinded and investigators were not blinded.";
    expect(await review(blind, quote, ["participants"], [
      methodItem(blind, "participants", denied),
    ], `${quote} ${denied}`)).toMatchObject({ sameScope: false, missing: ["participants"] });
  });

  it("does not combine an operator and a case from separate citations", async () => {
    const quotes = ["Investigators could not be blinded.", "Participants attended the trial."];
    expect(await review(blind, quotes, ["participants"], [
      methodItem(blind, "Participants", quotes[0]),
    ])).toMatchObject({ sameScope: false, missing: ["participants"] });
  });

  it.each([
    "Participants were blinded throughout the trial but investigators were not blinded.",
    "It was not clear whether participants were blinded throughout the trial.",
  ])("does not treat a different role or uncertainty as a denial: %s", async quote => {
    const claim = "Participants were blinded throughout the trial.";
    const target = quote.startsWith("Participants") ? "Participants" : "participants";
    expect(await review(claim, quote, ["Participants"], [methodItem(claim, target, quote)]))
      .toMatchObject({ sameScope: false });
  });

  it("separates enrollment from an analysis subset", async () => {
    const quote = "Only right-handed participants were analyzed.";
    const claim = "The sample included left-handed participants.";
    expect(await review(claim, quote, ["left-handed participants"], [
      methodItem(claim, "right-handed participants", quote, "closed_composition"),
    ])).toMatchObject({ sameScope: false });
  });

  it("does not clear a separate unresolved flag", async () => {
    const claim = `${blind} The trial took place in rural clinics.`;
    expect(await review(claim, denied, ["participants", "rural clinics"], [
      methodItem(blind, "participants", denied), { ...methodItem(claim, "participants", denied), index: 1 },
    ])).toMatchObject({ sameScope: false, missing: ["rural clinics"] });
  });
});
