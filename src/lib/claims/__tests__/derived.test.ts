import { describe, expect, it } from "vitest";
import { visitRange } from "../visit-range";
import { pooledRate } from "../pooled-rate";
import { derivationTask, deriveFinding, prepareDerivation } from "../derived";

describe("visit extrema", () => {
  it("agrees with every integer partition up to 12, including holes", () => {
    for (let n = 0; n <= 12; n++) {
      for (let m = 1; m <= 6; m++) {
        for (let k = 0; k <= m + 1; k++) {
          const possibilities: number[] = [];
          function split(rest: number, limit: number, count: number) {
            if (!rest) possibilities.push(count);
            for (let i = 1; i <= limit && i <= rest; i++) {
              split(rest - i, i, count + Number(!k || k === i));
            }
          }
          split(n, m, 0);
          expect(visitRange(n, m, k || undefined)).toEqual({ min: Math.min(...possibilities), max: Math.max(...possibilities) });
          if (n === 4 && m === 2 && k === 1) expect(possibilities).toEqual([4, 2, 0]);
        }
      }
    }
  });
  it("limits the input domain and stays constant time for large counts", () => {
    expect(visitRange(1e9, 1e9, 1e9)).toEqual({ min: 0, max: 1 });
    for (const x of [-1, 0.5, NaN, Infinity, 1e9 + 1]) {
      expect(visitRange(x, 1)).toBeNull();
      expect(visitRange(1, x)).toBeNull();
      expect(visitRange(1, 1, x)).toBeNull();
    }
    expect(visitRange(1, 0)).toBeNull();
    expect(visitRange(1, 1, 0)).toBeNull();
  });
});

describe("pooling exact discrete rates", () => {
  it("sums events and denominators and never rounds repeating decimals", () => {
    expect(pooledRate(2, "50", 6, "100", "87.500")).toEqual({
      first: 1, second: 6, numerator: 7, denominator: 8, percent: "87.5", equal: true,
    });
    expect(pooledRate(1, "100", 2, "0", "33.333333")).toMatchObject({ percent: null, equal: false });
    expect(pooledRate(1e9, "99.999999", 1e9, "99.999999", "100")).toMatchObject({ numerator: 1999999980, percent: "99.999999", equal: false });
    expect(pooledRate(1, "100", 2, "100", "100.00")?.percent).toBe("100");
    expect(pooledRate(4, "0", 6, "0", "0")?.percent).toBe("0");
    for (const value of ["01", "~0", "1e1", "100.1", "0.0000000", " 9", "80%", "0\n"]) {
      expect(pooledRate(1000, value, 1, "0", "0")).toBeNull();
    }
    expect(pooledRate(3, "33.333333", 1, "0", "0")).toBeNull();
    expect(pooledRate(0, "0", 1, "0", "0")).toBeNull();
  });
});

const checks = { onlyAssertion: true, exactInputs: true, matchingScope: true, validPartitionOrCap: true, correctUnits: true };
function review(claim: string, quotes: string[], operands: object, audit: object = {}) {
  const task = derivationTask(claim);
  if (!task) return;
  const proof = prepareDerivation(task, claim, quotes, quotes);
  const first = proof?.choose({ ...checks, ...operands });
  const second = proof?.choose({ ...checks, ...operands, ...audit });
  if (first && second) return deriveFinding(task, claim, first, second);
}

describe("prerequisites for derived quantities", () => {
  const visits = { totalEvents: 1, memberCap: 2 };
  const sentence = "A total of 27 visits, at most three visits per person.";
  const claim = "至少有9名不同的访客到访。";
  it("distinguishes distinct visitors, repeats, and first use", () => {
    expect(review(claim, [sentence], visits)?.verdict).toBe("supported");
    expect(review(claim.replace("9", "10"), [sentence], visits)).toBeUndefined();
    expect(review("有15名不同访客各到访两次。", [sentence], visits)?.verdict).toBe("contradicted");
    expect(review("Exactly 7 distinct visitors each visited twice.", [sentence], visits)).toBeUndefined();
    expect(review("当日80人次中至少一半为当天首次使用。", ["当日80人次中有35名独立用户。"], { totalEvents: 1, distinctMembers: 2 })?.verdict).toBe("contradicted");
    expect(review("当日80人次中至少一半为当天首次使用。", ["当日81人次中有35名独立用户。"], { totalEvents: 1, distinctMembers: 2 })).toBeUndefined();
  });
  it("requires two independent confirmations of every flag and exact same input", () => {
    const task = derivationTask(claim)!;
    const call = prepareDerivation(task, claim, [sentence], [sentence])!;
    const data = JSON.parse(call.input);
    expect(data.claim).toEqual("至少有K名不同的访客到访。");
    expect(data.quotes).toEqual([sentence]);
    expect(data.candidates.map((x: { token: string }) => x.token)).toEqual(["27", "three"]);
    for (const key of Object.keys(checks)) expect(review(claim, [sentence], visits, { [key]: false })).toBeUndefined();
    for (const invalid of [{ totalEvents: 0 }, { memberCap: 1 }, { memberCap: 1.5 }, { totalEvents: 3 }, { extra: true }]) {
      expect(review(claim, [sentence], visits, invalid)).toBeUndefined();
    }
    expect(review(claim, [sentence + " Another station had 29 visits."], visits, { totalEvents: 3 })).toBeUndefined();
    expect(review(claim, [sentence.replace("27", "about 27")], visits)).toBeUndefined();
    expect(review(claim, [sentence.replace("at most", "at least")], visits)).toBeUndefined();
    expect(review(claim, [sentence.replace("at most", "")], visits)).toBeUndefined();
  });
  it("requires exact percentages, complete numerators and explicit group applicability", () => {
    const pooled = { firstSize: 1, firstRate: 2, secondSize: 3, secondRate: 4 };
    const rows = ["东组有20名参与者，恰好25%入选。", "西组有40名参与者，恰好40%入选。"];
    const statement = "Exactly 35% of all participants were selected.";
    expect(review(statement, rows, pooled)?.verdict).toBe("supported");
    expect(review(statement.replace("35", "32.5"), rows, pooled)?.verdict).toBe("contradicted");
    expect(review(statement, rows, pooled, { validPartitionOrCap: false })).toBeUndefined();
    expect(review(statement, [rows[0].replace("恰好", ""), rows[1]], pooled)).toBeUndefined();
    expect(review(statement, [rows[0].replace("20", "21"), rows[1]], pooled)).toBeUndefined();
    expect(review(statement, rows.slice(0, 1), pooled)).toBeUndefined();
    expect(review(statement.replace("Exactly", "About"), rows, pooled)).toBeUndefined();
  });
});
