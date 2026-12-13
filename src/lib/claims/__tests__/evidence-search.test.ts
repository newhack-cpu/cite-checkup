import { describe, expect, it } from "vitest";
import { findEvidence } from "../evidence-search";
import { evidenceSegments } from "../evidence-segments";

function c(text: string, start = 0, id = "c", sourceId = "s") {
  return { id, sourceId, text, start };
}

function h(start: number, end: number, chunkId = "c", sourceId = "s") {
  return { chunkId, sourceId, start, end };
}

describe("findEvidence", () => {
  it("在首字符为表情的重叠片段中只导航一次，跨引句边界完整保留原文", () => {
    const text = "😀观察值 0.87。";
    const start = 40;
    const chunks = [c(text, start, "full"), c(".87。", start + text.indexOf("."), "overlap")];
    const matches = findEvidence(chunks, ".87");
    expect(matches).toHaveLength(1);
    const hits = matches.map((m, index) => ({index, start: m.start - start, end: m.end - start}));
    const segments = evidenceSegments(text, [{ start: 2, end: text.indexOf("8") }], hits);
    const original = (s: {start:number; end:number}) => text.slice(s.start, s.end);
    expect(segments.map(original).join("")).toBe(text);
    expect(segments.filter(s => s.hit === 0).map(original).join("")).toBe("0.87");
    expect(segments.filter(s => s.quoted && s.hit === 0).map(original).join("")).toBe("0.");
  });
  it("忽略空白查询并限制查询长度", () => {
    const chunks = [c("a".repeat(81))];
    expect(findEvidence(chunks, "")).toEqual([]);
    expect(findEvidence(chunks, " \r\n\t　")).toEqual([]);
    expect(findEvidence(chunks, "a".repeat(81))).toEqual([]);
    expect(findEvidence(chunks, "a".repeat(80))).toEqual([
      h(0, 80), h(1, 81),
    ]);
  });

  it("中英文混排、大小写和换行保持原文 UTF-16 偏移", () => {
    const part = "Ab\r\n \t中😀";
    const chunk = c("İ😀" + part + "尾", 20);
    const hits = findEvidence([chunk], "  aB   中😀  ");
    expect(hits).toEqual([h(23, 32)]);
    expect(chunk.text.slice(hits[0]!.start - 20, hits[0]!.end - 20))
      .toBe(part);
  });

  it("多段空白分别匹配，缺失空白时不命中", () => {
    expect(findEvidence([c("A\nB\t C AB C A BC")], "a b c"))
      .toEqual([h(0, 6)]);
  });

  it("正则元字符及反斜杠只作字面匹配", () => {
    const q = ".*+?^${}()|[]\\/";
    expect(findEvidence([c("a" + q + "b")], q))
      .toEqual([h(1, 1 + q.length)]);
    expect(findEvidence([c("abc")], ".*")).toEqual([]);
    expect(findEvidence([c("aaa")], "(a+)+$")).toEqual([]);
  });

  it("同来源重叠区间去重，异来源保留并遵循输入顺序", () => {
    const doc = "Hit hit HIT";
    const chunks = [
      c(doc.slice(0, 7), 20, "a", "paper"),
      c(doc.slice(4), 24, "b", "paper"),
      c("hit", 20, "x", "supp"),
      c("hit", 1, "z", "paper"),
    ];
    expect(findEvidence(chunks, "hit")).toEqual([
      h(20, 23, "a", "paper"),
      h(24, 27, "a", "paper"),
      h(28, 31, "b", "paper"),
      h(20, 23, "x", "supp"),
      h(1, 4, "z", "paper"),
    ]);
  });

  it("0.87 与 .87 双向等价并覆盖完整数字", () => {
    const chunks = [
      c("10.87 0.871 .870 00.87 9.0.87"),
      c("值0.87和.87。", 100, "good"),
    ];
    for (const q of ["0.87", ".87"]) {
      expect(findEvidence(chunks, q)).toEqual([
        h(101, 105, "good"), h(106, 109, "good"),
      ]);
    }
  });

  it("整数不匹配其他数字的局部，允许句末句点", () => {
    expect(findEvidence([
      c("0.87 .87 187 870 87.1"), c("87.", 42, "ok"),
    ], "87")).toEqual([h(42, 44, "ok")]);
  });

  it("百分号宽度兼容并检查数值左边界", () => {
    const chunks = [
      c("180% 180％ 0.80% 800%"),
      c("80%与80％", 100, "ok"),
    ];
    for (const q of ["80%", "80％"]) {
      expect(findEvidence(chunks, q)).toEqual([
        h(100, 103, "ok"), h(104, 107, "ok"),
      ]);
    }
    expect(findEvidence([c("0.87％ .87% 10.87%")], ".87%"))
      .toEqual([h(0, 5), h(6, 10)]);
  });

  it("正逆序均剔除截断数字，仅完整片段承载前导零", () => {
    const doc = "180% 0.87 0.871";
    const chunks = [
      c(doc, 0, "full"),
      c(doc.slice(1, 4), 1, "left"),
      c(doc.slice(6, 9), 6, "zero"),
      c(doc.slice(10, 14), 10, "right"),
    ];
    for (const order of [chunks, chunks.slice().reverse()]) {
      expect(findEvidence(order, "80%")).toEqual([]);
      expect(findEvidence(order, "80％")).toEqual([]);
      for (const q of [".87", "0.87"]) {
        expect(findEvidence(order, q)).toEqual([h(5, 9, "full")]);
      }
    }
  });

  it("不同来源即使绝对位置重合也不借用数字边界", () => {
    const paper = c("180% 0.87 0.871", 0, "full", "paper");
    const supp = [
      c("80%", 1, "p", "supp"),
      c(".87", 6, "short", "supp"),
      c("0.87", 10, "end", "supp"),
    ];
    const chunks = [...supp, paper];
    expect(findEvidence(chunks, "80%")).toEqual([h(1, 4, "p", "supp")]);
    expect(findEvidence(chunks, "0.87")).toEqual([
      h(6, 9, "short", "supp"),
      h(10, 14, "end", "supp"),
      h(5, 9, "full", "paper"),
    ]);
    expect(findEvidence([paper, ...supp], ".87")).toEqual([
      h(5, 9, "full", "paper"),
      h(6, 9, "short", "supp"),
      h(10, 14, "end", "supp"),
    ]);
  });

  it("已知前导零但无完整覆盖片段时不拼接命中", () => {
    const chunks = [c("0.", 4, "prefix"), c(".87", 5, "suffix")];
    expect(findEvidence(chunks, ".87")).toEqual([]);
    expect(findEvidence(chunks.slice().reverse(), "0.87")).toEqual([]);
  });

  it("核验前导零左侧及整数右侧跨片段的小数边界", () => {
    const chunks = [
      c("87", 0, "integer"),
      c("7.", 1, "dot"),
      c(".1", 2, "decimal"),
      c("10.", 40, "prefix"),
      c("0.87", 41, "suffix"),
    ];
    expect(findEvidence(chunks, "87")).toEqual([]);
    expect(findEvidence(chunks, ".87")).toEqual([]);
  });

  it("截断产生的误命中不占用 100 条配额", () => {
    const doc = "180% ".repeat(105) + "80% ".repeat(105);
    const clipped = Array.from({ length: 105 }, (_, i) => {
      const start = 5 * i + 1;
      return c(doc.slice(start, start + 3), start, `bad${i}`);
    });
    const hits = findEvidence([...clipped, c(doc, 0, "full")], "80%");
    expect(hits).toEqual(Array.from({ length: 100 }, (_, i) =>
      h(525 + 4 * i, 528 + 4 * i, "full"),
    ));
  });

  it("支持同片段内自重叠且不会切开代理对", () => {
    expect(findEvidence([c("😀😀😀")], "😀😀"))
      .toEqual([h(0, 4), h(2, 6)]);
  });

  it("先去重再截取前 100 个唯一命中", () => {
    const hits = findEvidence([
      c("a".repeat(60), 0, "a"),
      c("a".repeat(120), 10, "b"),
      c("a", 0, "other", "supp"),
    ], "a");
    expect(hits).toHaveLength(100);
    expect(hits[0]).toEqual(h(0, 1, "a"));
    expect(hits[59]).toEqual(h(59, 60, "a"));
    expect(hits[60]).toEqual(h(60, 61, "b"));
    expect(hits[99]).toEqual(h(99, 100, "b"));
  });
});
