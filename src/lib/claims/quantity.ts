/** A narrow arithmetic witness for resolving disagreements about a ratio's spelling.
 * Identical numbers cannot establish a shared measure, comparator or population. */
type Ratio = { expression: string; notation: "percent" | "fraction" | "fold"; top: bigint; bottom: bigint };

const chineseDigit = "零一二三四五六七八九";
const numeral = "[零〇一二两三四五六七八九十百千]+";
const arabic = "[0-9]{1,9}(?:\\.[0-9]{1,6})?";
const number = `(?:${arabic}|${numeral})`;
const boundary = "(?<![A-Za-z0-9./,+−负-])";
const patterns = {
  percent: new RegExp(`${boundary}(${arabic})\\s*(?:%|％|percent\\b)(?!\\s*(?:points?\\b|个百分点))`, "gi"),
  fraction: new RegExp(`${boundary}(${arabic})\\s*/\\s*(${arabic})(?![A-Za-z0-9/%％]|\\.\\d)`, "g"),
  chinese: new RegExp(`(?<![A-Za-z0-9./零〇一二两三四五六七八九十百千万点负−-])(${number})分之(${number})(?![0-9零〇一二两三四五六七八九十百千万点%％]|\\.\\d)`, "g"),
  fold: new RegExp(`${boundary}(${arabic})\\s*(?:[x×]|[- ]?fold|times)\\s+(?:fewer|less|smaller|reduction)\\b`, "gi"),
};

function readNumber(value: string): [bigint, bigint] | undefined {
  if (/^\d/.test(value)) {
    const [whole, decimal = ""] = value.split(".");
    return [BigInt(whole + decimal), BigInt("1" + "0".repeat(decimal.length))];
  }
  let total = 0, lastUnit = 10000, digit: number | undefined;
  for (const char of value.replaceAll("两", "二").replaceAll("〇", "零")) {
    const next = chineseDigit.indexOf(char);
    if (next >= 0) {
      if (digit !== undefined && digit !== 0) return;
      digit = next;
      continue;
    }
    const unit = ({ 十: 10, 百: 100, 千: 1000 } as Record<string, number>)[char];
    if (!unit || unit >= lastUnit || (digit === undefined && !(unit === 10 && total === 0))) return;
    total += (digit ?? 1) * unit;
    lastUnit = unit;
    digit = undefined;
  }
  return [BigInt(total + (digit ?? 0)), BigInt(1)];
}

function ratios(text: string): Ratio[] {
  const found: Ratio[] = [];
  function add(expression: string, notation: Ratio["notation"], numerator: string, denominator: string) {
    const n = readNumber(numerator), d = readNumber(denominator);
    if (!n || !d || n[0] <= 0 || d[0] <= 0 || (notation === "fold" && d[0] <= d[1])) return;
    found.push({ expression, notation, top: n[0] * d[1], bottom: n[1] * d[0] });
  }
  for (const [expression, n] of text.matchAll(patterns.percent)) add(expression, "percent", n, "100");
  for (const [expression, n, d] of text.matchAll(patterns.fraction)) add(expression, "fraction", n, d);
  for (const [expression, d, n] of text.matchAll(patterns.chinese)) {
    // “百分之二” uses 百 as a conventional denominator, while “一百分之一” spells it out.
    add(expression, d === "百" ? "percent" : "fraction", n, d === "百" ? "100" : d);
  }
  for (const [expression, d] of text.matchAll(patterns.fold)) add(expression, "fold", "1", d);
  return found;
}

export function equivalentRatio(claim: string, quotes: string[]) {
  const left = ratios(claim);
  if (left.length !== 1) return;
  // Multiple differing quantities can be measured in the same quoted passage. Abstain if
  // more than one spelling is available to compare. Repeated copies of a quote are harmless.
  const right = [...new Map(quotes.flatMap(ratios).map(r => [r.expression, r])).values()];
  if (right.length !== 1) return;
  const [a] = left, [b] = right;
  if (a.notation !== b.notation && a.top * b.bottom === b.top * a.bottom) {
    return { claimExpression: a.expression, evidenceExpression: b.expression, claimFraction: `${a.top}/${a.bottom}`, evidenceFraction: `${b.top}/${b.bottom}` };
  }
}
