// 字段级视觉差异对比（纯逻辑、零外部依赖）：
// 用于 ResultCard 中将 mismatch 字段的“引用中的写法”与“数据库记录”切分为精确的相同片段与差异片段，
// 让作者和评审在 1 秒内看出具体错在哪个词、年份、刊名、作者或 DOI。
import type { FieldName } from "./verify/types";

export interface DiffSpan {
  text: string;
  changed: boolean;
}

export interface FieldDiffResult {
  citedSpans: DiffSpan[];
  actualSpans: DiffSpan[];
  /** true 表示局部词元级高亮；false 表示整体高亮更清晰（如年份、DOI 或两段文字差异过大） */
  granular: boolean;
}

const TOKEN_RE = /[A-Za-z0-9]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|\s+|[^\sA-Za-z0-9\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const MEANINGFUL_RE = /[A-Za-z0-9\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const MAX_LCS_TOKENS = 80;
const MIN_COMMON_RATIO = 0.28;

function tokenize(text: string): string[] {
  return text.match(TOKEN_RE) ?? [text];
}

function meaningfulLength(text: string): number {
  let count = 0;
  for (const ch of text) {
    if (MEANINGFUL_RE.test(ch)) count++;
  }
  return count;
}

function coalesce(spans: DiffSpan[]): DiffSpan[] {
  const merged: DiffSpan[] = [];
  for (const span of spans) {
    if (!span.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.changed === span.changed) {
      prev.text += span.text;
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

/** 将夹在两段差异之间且仅含标点/空格的碎片并入差异段，避免红绿高亮被逗号或空格切得零碎 */
function smoothSpans(spans: DiffSpan[]): DiffSpan[] {
  const initial = coalesce(spans);
  if (initial.length < 3) return initial;
  const next = initial.map((s) => ({ ...s }));
  for (let i = 1; i < next.length - 1; i++) {
    if (!next[i].changed && next[i - 1].changed && next[i + 1].changed && meaningfulLength(next[i].text) === 0) {
      next[i].changed = true;
    }
  }
  return coalesce(next);
}

function wholeDiff(cited?: string, actual?: string): FieldDiffResult {
  return {
    citedSpans: cited ? [{ text: cited, changed: true }] : [],
    actualSpans: actual ? [{ text: actual, changed: true }] : [],
    granular: false,
  };
}

/**
 * 计算单字段的引用写法 vs 数据库记录差异片段。
 * - year / doi 始终整段高亮，避免出现 `201~~9~~` 或折断 DOI 链接；
 * - venue / title / authors 在有足够公共词元（≥28% 有效字符）时使用词元级 LCS 精准标出出错片段，
 *   否则整体高亮以保持视觉干净。
 */
export function diffFieldValues(field: FieldName, cited?: string, actual?: string): FieldDiffResult {
  if (!cited || !actual) return wholeDiff(cited, actual);
  if (field === "year" || field === "doi") return wholeDiff(cited, actual);

  const a = tokenize(cited);
  const b = tokenize(actual);
  if (a.length > MAX_LCS_TOKENS || b.length > MAX_LCS_TOKENS) return wholeDiff(cited, actual);

  const aNorm = a.map((t) => t.toLowerCase());
  const bNorm = b.map((t) => t.toLowerCase());
  const m = a.length;
  const n = b.length;

  // LCS 动态规划表
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = aNorm[i] === bNorm[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const citedRaw: DiffSpan[] = [];
  const actualRaw: DiffSpan[] = [];
  let matchedMeaningful = 0;
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aNorm[i] === bNorm[j]) {
      citedRaw.push({ text: a[i], changed: false });
      actualRaw.push({ text: b[j], changed: false });
      matchedMeaningful += meaningfulLength(a[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      citedRaw.push({ text: a[i], changed: true });
      i++;
    } else {
      actualRaw.push({ text: b[j], changed: true });
      j++;
    }
  }
  while (i < m) citedRaw.push({ text: a[i++], changed: true });
  while (j < n) actualRaw.push({ text: b[j++], changed: true });

  const denom = Math.max(meaningfulLength(cited), meaningfulLength(actual));
  const citedSpans = smoothSpans(citedRaw);
  const actualSpans = smoothSpans(actualRaw);
  const hasVisibleChange = citedSpans.some((s) => s.changed) || actualSpans.some((s) => s.changed);

  if (!hasVisibleChange || denom === 0 || matchedMeaningful / denom < MIN_COMMON_RATIO) {
    return wholeDiff(cited, actual);
  }

  return { citedSpans, actualSpans, granular: true };
}
