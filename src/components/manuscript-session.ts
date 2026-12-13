import type { ParsedRef } from "@/lib/verify/types";

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CJK_RUN_RE = /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+)/;
const LEADING_NUM_RE = /^\s*(?:[\[［(（]\s*\d{1,3}\s*[\]］)）]|\d{1,3}\s*[.．、)）])\s*/;

/** 当粘贴操作覆盖原文本框 >= 80% 内容时，视为整表替换意图 */
export function isSubstantialPasteSelection(
  selectionStart: number | null,
  selectionEnd: number | null,
  totalLength: number,
  pastedText: string,
): boolean {
  if (!pastedText.trim() || totalLength <= 0) return false;
  const start = selectionStart ?? 0;
  const end = selectionEnd ?? 0;
  const selected = Math.max(0, end - start);
  return selected / totalLength >= 0.8;
}

function normalizeDoi(doi?: string): string | undefined {
  if (!doi) return undefined;
  const cleaned = doi
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi\s*[:：]\s*/i, "")
    .replace(/[.,;:\s]+$/, "")
    .toLowerCase();
  return cleaned.startsWith("10.") ? cleaned : undefined;
}

function normalizeComparable(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function textTokens(norm: string): Set<string> {
  const tokens = new Set<string>();
  for (const piece of norm.split(" ")) {
    if (!piece) continue;
    for (const part of piece.split(CJK_RUN_RE)) {
      if (!part) continue;
      if (CJK_CHAR_RE.test(part[0])) {
        if (part.length === 1) {
          tokens.add(part);
        } else {
          for (let i = 0; i < part.length - 1; i++) tokens.add(part.slice(i, i + 2));
        }
      } else if (part.length >= 2 || /\d/.test(part)) {
        tokens.add(part);
      }
    }
  }
  return tokens;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of small) {
    if (large.has(token)) shared++;
  }
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

function similarNormalizedText(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  const longer = Math.max(a.length, b.length);
  if (shorter >= 8 && shorter / longer >= 0.7 && (a.includes(b) || b.includes(a))) return true;
  return jaccard(textTokens(a), textTokens(b)) >= 0.65;
}

function isSameReference(base: ParsedRef, next: ParsedRef): boolean {
  const baseDoi = normalizeDoi(base.doi);
  const nextDoi = normalizeDoi(next.doi);
  // 双方都有 DOI 时必须完全一致；更换成另一篇论文的 DOI 绝不复用旧文稿正文
  if (baseDoi && nextDoi) return baseDoi === nextDoi;

  const baseTitle = base.titleGuess ? normalizeComparable(base.titleGuess) : "";
  const nextTitle = next.titleGuess ? normalizeComparable(next.titleGuess) : "";
  if (baseTitle.length >= 6 && nextTitle.length >= 6) {
    return similarNormalizedText(baseTitle, nextTitle);
  }

  const baseRaw = normalizeComparable(base.raw.replace(LEADING_NUM_RE, ""));
  const nextRaw = normalizeComparable(next.raw.replace(LEADING_NUM_RE, ""));
  return similarNormalizedText(baseRaw, nextRaw);
}

function countMatchedRefs(baseline: readonly ParsedRef[], next: readonly ParsedRef[]): number {
  const used = new Set<number>();
  let matched = 0;

  // 第一轮：优先精确匹配 DOI
  const unmatchedNext: number[] = [];
  next.forEach((item, ni) => {
    const nextDoi = normalizeDoi(item.doi);
    if (nextDoi) {
      const bi = baseline.findIndex((b, idx) => !used.has(idx) && normalizeDoi(b.doi) === nextDoi);
      if (bi >= 0) {
        used.add(bi);
        matched++;
        return;
      }
    }
    unmatchedNext.push(ni);
  });

  // 第二轮：按题名或去编号原文相似度一对一匹配
  for (const ni of unmatchedNext) {
    const item = next[ni];
    const bi = baseline.findIndex((b, idx) => !used.has(idx) && isSameReference(b, item));
    if (bi >= 0) {
      used.add(bi);
      matched++;
    }
  }
  return matched;
}

function lineEntries(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => normalizeComparable(line.replace(LEADING_NUM_RE, "")))
    .filter((line) => line.length >= 4);
}

function countMatchedLines(baseline: readonly string[], next: readonly string[]): number {
  const used = new Set<number>();
  let matched = 0;
  for (const item of next) {
    const bi = baseline.findIndex((b, idx) => !used.has(idx) && similarNormalizedText(b, item));
    if (bi >= 0) {
      used.add(bi);
      matched++;
    }
  }
  return matched;
}

/**
 * 解析导入预览确认时的论文书目基线：
 * 当用户在导入预览中裁剪了超限学位论文（如从 95 条裁成前 80 条），
 * 仍保留完整原始参考文献作为 `sourceRefs` / `sourceText` 基线，避免切到第 2 批时误解绑正文。
 */
export function resolveManuscriptBaseline(
  trimmedText: string,
  rawRefsText: string | undefined,
  parse: (text: string) => ParsedRef[],
): {
  previewRefs: ParsedRef[];
  sourceRefs: ParsedRef[];
  sourceText: string;
  totalImportedRefs: number;
} {
  const previewRefs = parse(trimmedText);
  const rawTrimmed = rawRefsText?.trim();
  if (rawTrimmed && rawTrimmed !== trimmedText) {
    const fullRefs = parse(rawTrimmed);
    if (fullRefs.length > previewRefs.length) {
      return {
        previewRefs,
        sourceRefs: fullRefs,
        sourceText: rawTrimmed,
        totalImportedRefs: fullRefs.length,
      };
    }
  }
  return {
    previewRefs,
    sourceRefs: previewRefs,
    sourceText: trimmedText,
    totalImportedRefs: previewRefs.length,
  };
}

/**
 * 判断当前参考文献编辑是否已实质性替换为另一篇论文的列表，若是则返回 true 以自动解绑旧文稿正文。
 * - 支持超 80 条学位论文分批裁剪（如 95 条裁成 [1..80] 或 [81..95]），并允许在分批内对少量条目做纠错编辑（例如修正 1 条 DOI）。
 * - 若粘贴覆盖 >= 80% 文本且不是超限原稿的有效分批，或 > 50% 原条目消失 / DOI 或题名更换 / 新增大量外来条目，则立即解绑。
 */
export function shouldDetachManuscript({
  baselineRefs,
  baselineText,
  nextRefs,
  nextText,
  substantialPaste = false,
  maxSingleBatch = 80,
}: {
  baselineRefs?: readonly ParsedRef[];
  baselineText?: string;
  nextRefs?: readonly ParsedRef[];
  nextText: string;
  substantialPaste?: boolean;
  maxSingleBatch?: number;
}): boolean {
  if (!nextText.trim()) return true;

  if (baselineRefs && baselineRefs.length > 0 && nextRefs) {
    if (nextRefs.length === 0) return true;
    const matched = countMatchedRefs(baselineRefs, nextRefs);
    const retainedRatio = matched / baselineRefs.length;
    const foreignRatio = (nextRefs.length - matched) / nextRefs.length;
    // 超单批上限的原稿（如 95 条学位论文）被裁剪为同文稿分批（如 [1..80] 或 [81..95]）时保留正文联动，
    // 且容忍批次内的少量用户纠错（foreignRatio <= 0.25 且至少匹配 2 条，短批 <=2 条须全匹配），同时仍严格解绑跨论文粘贴
    if (
      baselineRefs.length > maxSingleBatch &&
      foreignRatio <= 0.25 &&
      matched >= Math.min(2, nextRefs.length)
    ) {
      return false;
    }
    if (substantialPaste) return true;
    return retainedRatio < 0.5 || foreignRatio > 0.5;
  }

  if (baselineText) {
    const baseLines = lineEntries(baselineText);
    const nextLines = lineEntries(nextText);
    if (baseLines.length > 0 && nextLines.length > 0) {
      const matched = countMatchedLines(baseLines, nextLines);
      const retainedRatio = matched / baseLines.length;
      const foreignRatio = (nextLines.length - matched) / nextLines.length;
      if (
        baseLines.length > maxSingleBatch &&
        foreignRatio <= 0.25 &&
        matched >= Math.min(2, nextLines.length)
      ) {
        return false;
      }
      if (substantialPaste) return true;
      return retainedRatio < 0.5 || foreignRatio > 0.5;
    }
  }

  return substantialPaste;
}
