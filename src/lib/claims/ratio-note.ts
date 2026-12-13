import type { ClaimCitation, ClaimResult } from "./types";

export interface RatioNote {
  claimExpression: string;
  evidenceExpression: string;
  /** Exact integer ratios before reduction. */
  claimFraction: string;
  evidenceFraction: string;
  reducedFraction: string;
  /** Zero-based index into the supplied, validated citation list. */
  citationIndex: number;
  reminder: string;
}

type Witness = {
  expression: string;
  fraction: string;
  reduced: string;
};

const small = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const digits = "零一二三四五六七八九";
const names = new Map<string, number>([["one hundred", 100], ["两", 2]]);

// Canonical spellings only. In particular, do not guess the value of 一百二.
for (let n = 0; n < 1000; n++) {
  const h = Math.floor(n / 100), t = Math.floor(n / 10) % 10, u = n % 10;
  if (n < 100) {
    const en = n < 20 ? small[n] : tens[t] + (u ? " " + small[u] : "");
    names.set(en, n);
  }
  const zh = (h ? digits[h] + "百" : "") +
    (t ? (t === 1 && !h ? "" : digits[t]) + "十" : h && u ? "零" : "") +
    (u || !n ? digits[u] : "");
  names.set(zh, n);
}

// Scan the entire string, including quantities outside the candidate expression.
// Unsupported number words and Unicode numbers still count as competing tokens.
const tokens = new RegExp(
  String.raw`\d+(?:\.\d+)?|\p{N}|[零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二三四五六七八九]+)?|` +
  String.raw`\b(?:one hundred|(?:${tens.slice(2).join("|")})(?:[ -](?:${small.slice(1, 10).join("|")}))?|${small.join("|")}|hundred|thousand|million|billion|trillion|half|halves|quarter|third|dozen)\b`,
  "giu",
);

function decimal(raw: string): string | undefined {
  if (/^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/.test(raw)) return raw;
  const [word, tail] = raw.toLowerCase().replace("-", " ").replaceAll("〇", "零").replace(/^两百/, "二百").split("点");
  const value = names.get(word);
  if (value === undefined || (tail && tail.length > 6)) return;
  return String(value) + (tail ? "." + Array.from(tail, c => digits.indexOf(c)).join("") : "");
}

const fuzzy = /[≈≃≅~～<>≤≥≠±∼≲≳]|\b(?:about|around|roughly|approximately|approx|nearly|almost|circa|ca|estimated|estimates?|rounded|rough|over|under|above|below|exceeds?|exceeded|between|range|ranges|ranged|minimum|maximum|up to|at least|at most|more than|less than|fewer than|no more|no less|higher|lower|greater|upwards|no fewer|or more|or less|or fewer|close to|as many as|as few as|just over|just under|not|never|negative|minus|plus)\b|(?<!预|合|签|节|契|邀|相)约|近|大概|估计|估算|左右|上下|大致|差不多|至少|至多|最多|最少|超过|多于|少于|低于|高于|不及|不足|不到|以上|以下|以内|以外|余|逾|接近|将近|几乎|多达|高达|介于|范围|四舍五入|并非|不是|未达|负/iu;
const nonRatio = /\b(?:points?|pts?|pp|percentage[- ]points?|fold|times|odds|confidence interval|CI|stars?|rating|score|page|figure|fig|chapter|rank|item|step)\b|百分点|百分比点|个点|倍|置信区间|评分|页码|第[零〇一二两三四五六七八九十百千万亿\d]/iu;
const dateLeft = /(?:\b(?:on|dated?|since|until|as of|before|after|by)|日期|截至|截止|于|自|在|从|到)\s*$/iu;
const proportionCue = /\b(?:proportion|fraction|ratio|rate|prevalence|of|participants?|patients?|respondents?|subjects?|samples?|cases?|individuals?|passed|responded|survived|succeeded)\b|比例|占比|占|率|受试者|患者|样本|病例|人|例|名|的/iu;

/** undefined means no numeric tokens, null means unsafe to use. */
function parse(text: string): Witness | null | undefined {
  const found = Array.from(text.matchAll(tokens));
  if (!found.length) return;
  if (found.length > 2 || fuzzy.test(text) || nonRatio.test(text)) return null;
  const [a, b] = found;
  const start = a.index!;
  const left = text.slice(0, start);
  let end = start + a[0].length;
  let numerator = a[0], denominator = "100";
  let percent = false;

  if (!b) {
    const suffix = /^\s*(?:[%％]|per\s*cent\b)/iu.exec(text.slice(end));
    if (!suffix) return null;
    end += suffix[0].length;
    percent = true;
  } else {
    const gap = text.slice(end, b.index!);
    end = b.index! + b[0].length;
    denominator = b[0];
    const count = /^\s*(人|例|名|位|个|项|次|份|只)(?:中|之中)(?:有)?\s*$/u.exec(gap);
    const people = /^\s*(?:名|位)(?:参与者|受试者|报名者|报名人员|参加者|受访者|读者|访客|学生|居民|志愿者|会员|学员|教师|患者|选手)(?:中|之中)(?:有)?\s*$/u.test(gap);
    if (/^\s*分之\s*$/u.test(gap)) {
      percent = a[0] === "百";
      denominator = percent ? "100" : a[0];
      numerator = b[0];
    } else if (count || people) {
      const head = text.slice(end);
      // 人次 counts visits. It cannot be silently read as distinct people.
      if (people || (count && /^[名位人]$/u.test(count[1]))) {
        if (!/^(?:人(?!次|时|天|年|月|日|周|分钟|小时)|名|位)/u.test(head)) return null;
      } else if (!count || !head.startsWith(count[1])) return null;
      end += 1;
      numerator = b[0];
      denominator = a[0];
    } else if (/^\s*\/\s*$/u.test(gap)) {
      if (!/^\d+$/.test(a[0]) || !/^\d+$/.test(b[0])) return null;
      const x = Number(a[0]), y = Number(b[0]);
      const year = /^(?:18|19|20|21)\d{2}$/;
      if (dateLeft.test(left) || year.test(a[0]) || (x <= 12 && year.test(b[0]))) return null;
      // A short slash expression without a proportion cue could be a date.
      if (x <= 12 && y <= 31 && (!proportionCue.test(text) ||
          !(/^(?:\s+of\s+(?:the\s+)?[a-z]+|\s*(?:的人|的受访者|的参与者|的样本|的患者|的病例|的学生))/iu.test(text.slice(end)) ||
            /(?:\b(?:proportion|ratio|fraction|rate)\b(?:\s+(?:was|is|of))?|比例|占比|率|占)\s*(?:为|是|=)?\s*$/iu.test(left)))) return null;
    } else if (!/^\s+(?:out\s+)?of\s+$/iu.test(gap)) {
      return null;
    }
  }

  const right = text.slice(end);
  if (/[a-z_.,]$|[+−﹣－–—\-/%％:]\s*$/iu.test(left) ||
      /^[a-z_]|^\s*(?:[+−﹣－–—\-/%％:×]|\.\d|per\s*cent\b|percentage\b|points?\b|pts?\b|p\.?p\.?\b|年|月|日|号|成|多|分之|克|千克|毫升|米|公里|分钟|小时|千米|个百分点|个点|(?:g|mg|kg|μg|ug|ml|l|m|mm|cm|km|oz|lb|ft|inches?|mg\/kg|ms|seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b)/iu.test(right)) return null;

  const n = decimal(numerator), d = decimal(denominator);
  if (n === undefined || d === undefined || d.includes(".") || (!percent && n.includes("."))) return null;
  const [whole, tail = ""] = n.split(".");
  const top = BigInt(whole + tail), bottom = BigInt(d + "0".repeat(tail.length));
  if (bottom === BigInt(0) || top > bottom) return null;
  let x = top, y = bottom;
  while (y !== BigInt(0)) [x, y] = [y, x % y];
  return {
    expression: text.slice(start, end),
    fraction: `${top}/${bottom}`,
    reduced: `${top / x}/${bottom / x}`,
  };
}

/** Only pass already validated verbatim citations from the completed check. */
function uniquePair(claim: string, citations: readonly ClaimCitation[]) {
  const a = parse(claim);
  const sourceId = citations[0]?.sourceId;
  if (!a || !sourceId) return;
  let match: { witness: Witness; index: number } | undefined;
  for (const [index, citation] of citations.entries()) {
    if (citation.sourceId !== sourceId) return;
    const witness = parse(citation.quote);
    if (witness === undefined) continue;
    if (witness === null || match) return;
    match = { witness, index };
  }
  if (match) return { a, match };
}

export function ratioNote(claim: string, citations: readonly ClaimCitation[]): RatioNote | undefined {
  const pair = uniquePair(claim, citations);
  if (!pair || pair.a.reduced !== pair.match.witness.reduced) return;
  const { a, match } = pair;
  return {
    claimExpression: a.expression,
    evidenceExpression: match.witness.expression,
    claimFraction: a.fraction,
    evidenceFraction: match.witness.fraction,
    reducedFraction: a.reduced,
    citationIndex: match.index,
    reminder: "不同比例写法可约为同一数值。不同样本也可能得出相同比例，请核对分母、人群与时间。",
  };
}

// Only display an exact decimal. Do not assert a difference by rounding a recurring fraction.
function millionthsOfAPoint(fraction: string) {
  const [n, d] = fraction.split("/").map(BigInt);
  const scaled = n * BigInt(100_000_000);
  if (scaled % d === BigInt(0)) return Number(scaled / d);
}

export function ratioGap(result: Pick<ClaimResult, "status" | "verdict" | "claim" | "citations">) {
  if (result.status !== "complete" || result.verdict !== "contradicted") return;
  const pair = uniquePair(result.claim, result.citations);
  if (!pair) return;
  const { a, match: { witness, index } } = pair;
  const left = millionthsOfAPoint(a.fraction), right = millionthsOfAPoint(witness.fraction);
  if (left === undefined || right === undefined || left === right) return;
  const points = Math.abs(left - right) / 1_000_000;
  return {
    claimExpression: a.expression, evidenceExpression: witness.expression, citationIndex: index,
    claimPercent: left / 1_000_000, evidencePercent: right / 1_000_000, points,
    label: "引句数值比论断" + (right < left ? "低" : "高") + " " + points + " 个百分点",
    reminder: "只比较两处比例的数值。请确认分母、人群与时间相同。",
  };
}
