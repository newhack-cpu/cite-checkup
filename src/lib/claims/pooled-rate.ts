// Millionths of one percentage point per unit. Never round a group count.
const WHOLE = BigInt(100_000_000);
function parse(s: string) {
  if (typeof s !== "string" || !/^(0|[1-9]\d{0,2})(\.\d{1,6})?$/.test(s)) return null;
  const [integer, fraction = ""] = s.split(".");
  const value = BigInt(integer + fraction.padEnd(6, "0"));
  return value <= WHOLE ? value : null;
}

/** Only for mutually exclusive groups that exhaust the target population
 * and supply exact rates of a discrete outcome with the same definition. */
export function pooledRate(n1: number, p1: string, n2: number, p2: string, claimed: string) {
  if (![n1, n2].every(n => Number.isInteger(n) && n > 0 && n <= 1e9)) return null;
  const a = parse(p1), b = parse(p2), c = parse(claimed);
  if (a === null || b === null || c === null) return null;
  const x = BigInt(n1) * a, y = BigInt(n2) * b;
  if (x % WHOLE || y % WHOLE) return null;
  const t = x + y, d = BigInt(n1 + n2);
  const s = String(t / d).padStart(7, "0");
  return {
    first: Number(x / WHOLE), second: Number(y / WHOLE),
    numerator: Number(t / WHOLE), denominator: Number(d),
    percent: t % d ? null : (s.slice(0, -6) + "." + s.slice(-6)).replace(/\.?0+$/, ""),
    equal: t === c * d,
  };
}
