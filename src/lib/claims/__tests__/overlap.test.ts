import { describe, expect, it } from 'vitest';
import { overlapExamples, overlapRange, type Comparison } from '../overlap';

const predicates: Record<Comparison, (s: number, t: number) => boolean> = {
  eq: (s, t) => s === t,
  gte: (s, t) => s >= t,
  gt: (s, t) => s > t,
  lte: (s, t) => s <= t,
  lt: (s, t) => s < t,
};

function cardinality(mask: number): number {
  let count = 0;
  while (mask !== 0) {
    mask &= mask - 1;
    count++;
  }
  return count;
}

describe('overlapRange', () => {
  it('穷举 N=1..5 的全部子集对，独立核对上下界与五种命题', () => {
    const comparisons = Object.keys(predicates) as Comparison[];
    for (let total = 1; total <= 5; total++) {
      const masks = Array.from({ length: 2 ** total }, (_, i) => i);
      const groups = Array.from({ length: total + 1 }, (_, n) =>
        masks.filter((mask) => cardinality(mask) === n),
      );

      for (const [left, a] of groups.entries()) {
        for (const [right, b] of groups.entries()) {
          const sizes = a.flatMap((x) => b.map((y) => cardinality(x & y)));
          const min = Math.min(...sizes);
          const max = Math.max(...sizes);

          for (let target = 0; target <= total + 1; target++) {
            for (const comparison of comparisons) {
              const matches = sizes.filter((s) => predicates[comparison](s, target));
              const relation = matches.length === sizes.length
                ? 'entailed'
                : matches.length === 0
                  ? 'impossible'
                  : 'undetermined';
              expect(
                overlapRange(total, left, right, comparison, target),
                JSON.stringify({ total, left, right, comparison, target }),
              ).toEqual({ min, max, relation });
              const ex = overlapExamples(total, left, right, comparison, target);
              for (const key of ['satisfying', 'violating'] as const) {
                const ok = sizes.filter(s => predicates[comparison](s, target) === (key === 'satisfying'));
                const row = ex?.[key];
                if (!row) {
                  expect(row).toBeNull();
                  expect(ok).toHaveLength(0);
                  continue;
                }
                const { both: n, leftOnly: l, rightOnly: r, neither: d } = row;
                expect(ok).toContain(n);
                expect([n, l, r, d].every(x => Number.isInteger(x) && x >= 0)).toBe(true);
                expect([n + l, n + r, n + l + r + d]).toEqual([left, right, total]);
              }
            }
          }
        }
      }
    }
  });

  it('区分上下界处的严格与非严格比较', () => {
    expect(overlapExamples(10, 7, 11, 'eq', 3)).toBeNull();
    expect(overlapExamples(1_000_000_000, 500_000_000, 750_000_000, 'eq', 400_000_000)).toEqual({
      satisfying: { both: 400_000_000, leftOnly: 100_000_000, rightOnly: 350_000_000, neither: 150_000_000 },
      violating: { both: 250_000_000, leftOnly: 250_000_000, rightOnly: 500_000_000, neither: 0 },
    });
    const check = (op: Comparison, target: number) =>
      overlapRange(10, 7, 6, op, target);
    const bounds = { min: 3, max: 6 };
    expect(check('gte', 3)).toEqual({ ...bounds, relation: 'entailed' });
    expect(check('gt', 3)).toEqual({ ...bounds, relation: 'undetermined' });
    expect(check('lt', 3)).toEqual({ ...bounds, relation: 'impossible' });
    expect(check('lte', 6)).toEqual({ ...bounds, relation: 'entailed' });
    expect(check('lt', 6)).toEqual({ ...bounds, relation: 'undetermined' });
    expect(check('gt', 6)).toEqual({ ...bounds, relation: 'impossible' });
    expect(check('eq', 4)).toEqual({ ...bounds, relation: 'undetermined' });
  });

  it('允许空子集、确定交集及超过总体的合法目标', () => {
    expect(overlapRange(8, 0, 8, 'eq', 0)).toEqual({
      min: 0, max: 0, relation: 'entailed',
    });
    expect(overlapRange(8, 8, 4, 'eq', 4)).toEqual({
      min: 4, max: 4, relation: 'entailed',
    });
    expect(overlapRange(8, 5, 4, 'eq', 9)).toEqual({
      min: 1, max: 4, relation: 'impossible',
    });
    expect(overlapRange(8, 5, 4, 'lt', 1_000_000_000)).toEqual({
      min: 1, max: 4, relation: 'entailed',
    });
  });

  it('接受数值上限并精确计算较大的交集', () => {
    const limit = 1_000_000_000;
    expect(overlapRange(limit, limit, limit, 'eq', limit)).toEqual({
      min: limit, max: limit, relation: 'entailed',
    });
    expect(overlapRange(limit, 900_000_000, 800_000_000, 'gte', 700_000_000))
      .toEqual({ min: 700_000_000, max: 800_000_000, relation: 'entailed' });
  });

  it('拒绝空总体以及超过总体的成员数', () => {
    expect(overlapRange(0, 0, 0, 'eq', 0)).toBeNull();
    expect(overlapRange(3, 4, 1, 'eq', 1)).toBeNull();
    expect(overlapRange(3, 1, 4, 'eq', 1)).toBeNull();
  });

  it('逐个参数拒绝负数、非整数、非有限数和超限数', () => {
    for (const bad of [-1, 0.5, NaN, Infinity, -Infinity, 1_000_000_001]) {
      expect(overlapRange(bad, 0, 0, 'eq', 0)).toBeNull();
      expect(overlapRange(10, bad, 0, 'eq', 0)).toBeNull();
      expect(overlapRange(10, 0, bad, 'eq', 0)).toBeNull();
      expect(overlapRange(10, 0, 0, 'eq', bad)).toBeNull();
    }
  });

  it('拒绝运行时传入的未知比较符及非数值参数', () => {
    expect(overlapRange(5, 2, 3, 'ne' as Comparison, 1)).toBeNull();
    expect(overlapRange(5, 2, 3, 'eq', '1' as unknown as number)).toBeNull();
    expect(overlapRange(5, null as unknown as number, 3, 'eq', 1)).toBeNull();
  });
});
