/** Extremes over partitions of a visit total, without a population cap.
 * Intermediate integers need not all be possible (e.g. singletons with cap 2). */
export function visitRange(totalEvents: number, perMemberLimit: number, exactFrequency?: number) {
  const n = totalEvents, m = perMemberLimit, k = exactFrequency;
  const ok = (x: number, low = 1) => Number.isInteger(x) && x >= low && x <= 1e9;
  if (!ok(n, 0) || !ok(m) || (k !== undefined && !ok(k))) return null;
  if (!n || (k !== undefined && k > m)) return { min: 0, max: 0 };
  if (k === undefined) return { min: Math.ceil(n / m), max: n };
  if (k > 1) return { min: 0, max: Math.floor(n / k) };
  // If m >= 3, every n >= 2 can be written as the sum of twos and threes.
  return { min: m === 1 ? n : m === 2 ? n % 2 : Number(n === 1), max: n };
}
