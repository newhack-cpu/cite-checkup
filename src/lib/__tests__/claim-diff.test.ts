import { describe, expect, it } from "vitest";
import { claimDiff } from "../claim-diff";

type Parts = ReturnType<typeof claimDiff>["before"];

function changed(parts: Parts): string[] {
  return parts.filter(p => p.changed).map(p => p.text);
}

function check(before: string, after: string) {
  const result = claimDiff(before, after);
  const join = (parts: Parts) => parts.map(p => p.text).join("");
  expect(join(result.before)).toBe(before);
  expect(join(result.after)).toBe(after);
  expect(join(result.before.filter(p => !p.changed))).toBe(
    join(result.after.filter(p => !p.changed)),
  );
  for (const parts of [result.before, result.after]) {
    expect(parts.every(p => p.text.length > 0)).toBe(true);
    expect(parts.every((p, i) => i === 0 || p.changed !== parts[i - 1].changed))
      .toBe(true);
  }
  return result;
}

describe("claimDiff", () => {
  it.each([
    ["80%", "72%"],
    ["0.87", "0.78"],
    [".87", ".78"],
    ["-12.50%", "-12.75%"],
    ["1.2e-3", "1.3e-3"],
    ["1,200.50", "1,300.50"],
    ["８０％", "７２％"],
    ["80 %", "72 %"],
    ["80%", "80"],
  ])("完整标记 %s → %s", (oldValue, newValue) => {
    const result = check(`约${oldValue}。`, `约${newValue}。`);
    expect(changed(result.before)).toEqual([oldValue]);
    expect(changed(result.after)).toEqual([newValue]);
  });

  it("同时保留开头、中间、末尾的多处独立改动", () => {
    const result = check("80% 与 0.87，单位 mg", "72% 与 0.78，单位 mL");
    expect(changed(result.before)).toEqual(["80%", "0.87", "mg"]);
    expect(changed(result.after)).toEqual(["72%", "0.78", "mL"]);
  });

  it("比较词、否定和大小写变化均可见", () => {
    const result = check("至少 10 人，剂量为 mg", "至多 10 人，剂量为 MG");
    expect(changed(result.before)).toEqual(["至少", "mg"]);
    expect(changed(result.after)).toEqual(["至多", "MG"]);
    const negative = check("结果显著", "结果不显著");
    expect(changed(negative.before)).toEqual([]);
    expect(changed(negative.after)).toEqual(["不"]);
    const casing = check("ABC", "abc");
    expect(changed(casing.before)).toEqual(["ABC"]);
    expect(changed(casing.after)).toEqual(["abc"]);
  });

  it("保留空格、制表符和不同换行符", () => {
    const result = check("A \tB\r\nC", "A  B\nC");
    expect(changed(result.before)).toEqual(["\t", "\r\n"]);
    expect(changed(result.after)).toEqual([" ", "\n"]);
    const blank = check("甲乙", "甲 \n乙");
    expect(changed(blank.before)).toEqual([]);
    expect(changed(blank.after)).toEqual([" \n"]);
  });

  it("保留复合 emoji、组合音标、扩展汉字原始编码", () => {
    const before = "甲👩🏽‍💻乙e\u0301丙𠮷";
    const after = "甲👩🏼‍💻乙e\u0300丙𠮟";
    const result = check(before, after);
    if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      expect(changed(result.before)).toEqual(["👩🏽‍💻", "e\u0301", "𠮷"]);
      expect(changed(result.after)).toEqual(["👩🏼‍💻", "e\u0300", "𠮟"]);
    } else {
      expect(changed(result.before)).toEqual([before]);
      expect(changed(result.after)).toEqual([after]);
    }
  });

  it("相同内容、空串、纯插入、纯删除均不产生占位文字", () => {
    expect(check("", "")).toEqual({ before: [], after: [] });
    expect(check("相同\n", "相同\n")).toEqual({
      before: [{ text: "相同\n", changed: false }],
      after: [{ text: "相同\n", changed: false }],
    });
    expect(check("", "新增")).toEqual({
      before: [], after: [{ text: "新增", changed: true }],
    });
    expect(check("删除", "")).toEqual({
      before: [{ text: "删除", changed: true }], after: [],
    });
    const deletion = check("结果不显著", "结果显著");
    expect(changed(deletion.before)).toEqual(["不"]);
    expect(changed(deletion.after)).toEqual([]);
  });

  it("重复数值只高亮发生变化的位置", () => {
    const result = check("80% 后 80%", "72% 后 80%");
    expect(result.before).toEqual([
      { text: "80%", changed: true },
      { text: " 后 80%", changed: false },
    ]);
    expect(result.after).toEqual([
      { text: "72%", changed: true },
      { text: " 后 80%", changed: false },
    ]);
  });

  it("区间端点和区间符号分开比较，保留负数和指数", () => {
    const range = check("95% CI 10-20%", "95% CI 10–20%");
    expect(changed(range.before)).toEqual(["-"]);
    expect(changed(range.after)).toEqual(["–"]);
    const below = check("温度 -10--5", "温度 -10--3");
    expect(changed(below.before)).toEqual(["-5"]);
    expect(changed(below.after)).toEqual(["-3"]);
    expect(changed(check("0%-30%", "0%-45%").after)).toEqual(["45%"]);
  });

  it("无公共字素和接近上限的扩展字符都能完整还原", () => {
    expect(check("甲".repeat(2000), "乙".repeat(2000)).before).toEqual([{ text: "甲".repeat(2000), changed: true }]);
    const prefix = "𠮷".repeat(1999);
    const edit = check(prefix + "甲", prefix + "乙");
    if (typeof Intl.Segmenter === "function") expect(changed(edit.after)).toEqual(["乙"]);
    const over = prefix + "𠮷";
    expect(changed(check(over + "甲", over + "乙").before)).toEqual([over + "甲"]);
  });

  it("2000 字仍可局部对齐，超过上限整段降级", () => {
    const prefix = "甲".repeat(1999);
    const edge = check(prefix + "乙", prefix + "丙");
    expect(changed(edge.before)).toEqual(["乙"]);
    expect(changed(edge.after)).toEqual(["丙"]);
    const long = prefix + "甲乙";
    const over = check(long, prefix + "甲丙");
    expect(changed(over.before)).toEqual([long]);
    expect(changed(over.after)).toEqual([prefix + "甲丙"]);
    expect(changed(check(long, long).before)).toEqual([]);
  });
});
