export type Comparison = 'eq' | 'gte' | 'gt' | 'lte' | 'lt';

type OverlapResult = {
  min: number;
  max: number;
  relation: 'entailed' | 'impossible' | 'undetermined';
};

export function overlapRange(
  total: number,
  left: number,
  right: number,
  comparison: Comparison,
  target: number,
): OverlapResult | null {
  if (
    ![total, left, right, target].every(
      (n) => Number.isInteger(n) && n >= 0 && n <= 1_000_000_000,
    ) ||
    total === 0 ||
    left > total ||
    right > total
  ) {
    return null;
  }

  const min = Math.max(0, left + right - total);
  const max = Math.min(left, right);
  return classifyCountRange(min, max, comparison, target);
}

export function classifyCountRange(min: number, max: number, comparison: Comparison, target: number): OverlapResult | null {
  if (![min, max, target].every(n => Number.isSafeInteger(n) && n >= 0) || min > max) return null;
  const classify = (all: boolean, none: boolean): OverlapResult => ({
    min,
    max,
    relation: all ? 'entailed' : none ? 'impossible' : 'undetermined',
  });

  switch (comparison) {
    case 'eq':
      return classify(min === target && max === target, target < min || target > max);
    case 'gte':
      return classify(min >= target, max < target);
    case 'gt':
      return classify(min > target, max <= target);
    case 'lte':
      return classify(max <= target, min > target);
    case 'lt':
      return classify(max < target, min >= target);
    default:
      return null;
  }
}

/** Concrete examples under the marginal counts alone. Each endpoint is
 * feasible. Equality can also hold strictly inside the interval. */
export function overlapExamples(
  total: number, left: number, right: number,
  comparison: Comparison, target: number,
) {
  const range = overlapRange(total, left, right, comparison, target);
  if (!range) return null;
  const { min, max } = range;
  const pick = (relation: 'entailed' | 'impossible') => {
    const both = [min, max, target].find(x =>
      x >= min && x <= max &&
      classifyCountRange(x, x, comparison, target)?.relation === relation,
    );
    return both === undefined ? null : {
      both,
      leftOnly: left - both,
      rightOnly: right - both,
      neither: total - left - right + both,
    };
  };
  return { satisfying: pick('entailed'), violating: pick('impossible') };
}
