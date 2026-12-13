import { describe, expect, it } from "vitest";
import { trialRecord } from "../trial-record";

const batch = { total: 8, flagged: 3, elapsedMs: 2123 };
function form() {
  const f = new FormData();
  for (const [key, value] of Object.entries({ role: "教师", confirmed: "2", again: "4", original: "yes", private: "unwanted text" })) f.set(key, value);
  return f;
}
describe("local-only trial summaries", () => {
  it("exports only the requested aggregate values and leaves unmeasured time empty", () => {
    expect(trialRecord(batch, form())?.split("\r\n")[1]).toBe("教师,8,,2.123,3,2,4");
  });
  it.each([["original",""], ["confirmed","4"], ["confirmed",""], ["again","6"], ["role","=1"], ["manual","-2"]])("rejects invalid %s %s", (field, value) => {
    const f = form();
    f.set(field, value);
    expect(trialRecord(batch, f)).toBeNull();
  });
  it("never extrapolates a five-item comparison from a short batch", () => {
    const f = form();
    f.set("manual", "2.5");
    expect(trialRecord({ ...batch, total: 4 }, f)).toBeNull();
  });
});
