import { describe, expect, it } from 'vitest';
import { evidenceSegments } from '../evidence-segments';

describe('evidenceSegments', () => {
  it('空文本返回空数组，无标记时保留整段原文', () => {
    expect(evidenceSegments('', [], [])).toStrictEqual([]);
    const text = '甲😀乙\r\n尾';
    expect(evidenceSegments(text, [], [])).toStrictEqual([
      { start: 0, end: 7, quoted: false },
    ]);
  });

  it('按 UTF-16 处理中文和 emoji，保留引句与 0 号命中的叠加', () => {
    const text = '甲😀乙中文终';
    const quotes = Object.freeze([
      Object.freeze({ start: 4, end: 6 }),
      Object.freeze({ start: 1, end: 5 }),
      Object.freeze({ start: 1, end: 5 }),
    ]);
    const hits = Object.freeze([
      Object.freeze({ start: 3, end: 7, index: 0 }),
    ]);
    const segments = evidenceSegments(text, quotes, hits);

    expect(segments).toStrictEqual([
      { start: 0, end: 1, quoted: false },
      { start: 1, end: 3, quoted: true },
      { start: 3, end: 6, quoted: true, hit: 0 },
      { start: 6, end: 7, quoted: false, hit: 0 },
    ]);
    expect(segments.map(s => text.slice(s.start, s.end))).toEqual([
      '甲', '😀', '乙中文', '终',
    ]);
    expect(segments.map(s => text.slice(s.start, s.end)).join('')).toBe(text);
  });

  it('乱序重叠命中按传入顺序优先，保留后传入命中的未覆盖部分', () => {
    const hits = [
      { start: 3, end: 6, index: 9 },
      { start: 0, end: 9, index: 0 },
      { start: 3, end: 6, index: 1 },
      { start: 9, end: 10, index: 0 },
    ];
    expect(evidenceSegments('0123456789', [], hits)).toStrictEqual([
      { start: 0, end: 3, quoted: false, hit: 0 },
      { start: 3, end: 6, quoted: false, hit: 9 },
      { start: 6, end: 10, quoted: false, hit: 0 },
    ]);
  });

  it('合并相邻引句，保留不同命中索引及两类标记的边界', () => {
    const quotes = [
      { start: 4, end: 6 },
      { start: 0, end: 2 },
      { start: 2, end: 4 },
      { start: 1, end: 3 },
    ];
    const hits = [
      { start: 1, end: 3, index: 2 },
      { start: 3, end: 5, index: 3 },
    ];
    expect(evidenceSegments('甲乙丙丁戊己庚', quotes, hits)).toStrictEqual([
      { start: 0, end: 1, quoted: true },
      { start: 1, end: 3, quoted: true, hit: 2 },
      { start: 3, end: 5, quoted: true, hit: 3 },
      { start: 5, end: 6, quoted: true },
      { start: 6, end: 7, quoted: false },
    ]);
  });

  it('整体过滤负数、越界、空、反向、小数及非有限跨度', () => {
    const text = '甲乙丙丁';
    const invalid = [
      { start: -1, end: 2 },
      { start: 1, end: 5 },
      { start: 2, end: 2 },
      { start: 3, end: 1 },
      { start: 0.5, end: 2 },
      { start: 1, end: 3.5 },
      { start: Number.NaN, end: 3 },
      { start: 0, end: Number.POSITIVE_INFINITY },
    ];
    const invalidHits = invalid.map((span, index) => ({ ...span, index }));
    expect(evidenceSegments(text, invalid, invalidHits)).toStrictEqual([
      { start: 0, end: 4, quoted: false },
    ]);
    expect(evidenceSegments(
      text,
      [{ start: 1, end: 3 }],
      [...invalidHits, { start: 0, end: 2, index: 0 }],
    )).toStrictEqual([
      { start: 0, end: 1, quoted: false, hit: 0 },
      { start: 1, end: 2, quoted: true, hit: 0 },
      { start: 2, end: 3, quoted: true },
      { start: 3, end: 4, quoted: false },
    ]);
  });

  it('8 条引句和 100 个命中下，原文连续完整且无冗余切分', () => {
    const text = '甲😀乙'.repeat(100);
    const quotes = Array.from({ length: 8 }, (_, i) => ({
      start: i * 48,
      end: i * 48 + 4,
    }));
    const hits = Array.from({ length: 100 }, (_, i) => ({
      start: i * 4 + 1,
      end: i * 4 + 3,
      index: i,
    }));
    const segments = evidenceSegments(text, quotes, hits);
    let cursor = 0;
    let previous: (typeof segments)[number] | undefined;

    for (const segment of segments) {
      expect(segment.start).toBe(cursor);
      expect(segment.end).toBeGreaterThan(segment.start);
      if (previous) {
        expect(
          previous.quoted === segment.quoted && previous.hit === segment.hit,
        ).toBe(false);
      }
      cursor = segment.end;
      previous = segment;
    }

    expect(cursor).toBe(text.length);
    expect(segments.map(s => text.slice(s.start, s.end)).join('')).toBe(text);
    expect(segments.filter(s => s.hit !== undefined).map(s => s.hit))
      .toEqual(hits.map(h => h.index));
    expect(segments.filter(s => s.quoted).map(s => text.slice(s.start, s.end)).join(''))
      .toBe('甲😀乙'.repeat(8));
  });
});
