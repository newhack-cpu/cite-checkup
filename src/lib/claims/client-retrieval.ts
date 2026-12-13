// Browser-safe 端云协同隐私预筛模块：在用户本地浏览器内完成隐形字符清洗、文档切块与双路粗排（BM25 + 子词 TF-IDF 余弦向量 + RRF 融合），
// 选取最多 6 个窗口并合并重叠区间。短文可能全部入选，实际请求正文由 selectedText 给出。
import { applyHiddenText } from "../documents/hidden";
import { chunkEvidence, localResearchTerms, MAX_RETRIEVED_CHUNKS, measurementCandidates, normalizeEvidence, rankEvidence, termWeights } from "./retrieval";
import type { EvidenceChunk } from "./types";

export interface ClientPrefilterResult {
  /** 仅包含本地精选出的片段，以空行分隔，用于发往云端大模型精判 */
  selectedText: string;
  totalChars: number;
  sentChars: number;
  /** 已选区间在清洗后原文中覆盖的字符数，排除拼接分隔符。 */
  coveredChars: number;
  /** 清洗后原文中此次未选中的字符百分比（0–100）。 */
  keptLocalPercent: number;
  totalChunks: number;
  selectedChunks: number;
  scrubbedHiddenCount: number;
  scrubbedInstructionCount: number;
  /** 长文档本地词面与子词向量均零命中，被迫退回文首前 6 段时为 true */
  zeroMatchFallback?: boolean;
  /** 同一浏览器内补查跨语言术语或计量单位，仍然只交付原文片段。 */
  localTranslation?: boolean;
  /** 本机预筛过程中产生的提示（如零宽字符清理、零命中回退文首提示） */
  warnings: string[];
  ms: number;
}

/** 与 documents/hidden.ts 保持一致的零宽字符集合，用于计入本地清洗统计 */
const ZERO_WIDTH_RE = /[\u200B\u2060-\u2064\uFEFF\u180E]/g;

/** 生成中英子词特征（英文 3-gram + 中文二字/单字），捕捉词形变化与局部语义重叠 */
function subwordFeatures(text: string): string[] {
  const norm = text.normalize("NFKC").toLowerCase();
  const feats: string[] = [];
  for (const word of norm.match(/[a-z0-9]{2,}/g) ?? []) {
    if (word.length <= 3) {
      feats.push(`w:${word}`);
    } else {
      for (let i = 0; i + 3 <= word.length; i++) feats.push(`g:${word.slice(i, i + 3)}`);
    }
  }
  for (const run of norm.match(/[\p{Script=Han}]+/gu) ?? []) {
    const chars = [...run];
    for (let i = 0; i < chars.length; i++) {
      feats.push(`h1:${chars[i]}`);
      if (i + 1 < chars.length) feats.push(`h2:${chars[i]}${chars[i + 1]}`);
    }
  }
  return feats;
}

/** 浏览器端轻量 TF-IDF 稀疏向量余弦相似度排序（纯内存计算，零模型下载） */
function rankBySubwordCosine(claim: string, chunks: EvidenceChunk[], limit: number): EvidenceChunk[] {
  const queryFeats = subwordFeatures(claim);
  if (!queryFeats.length || !chunks.length) return [];

  const docMaps = chunks.map((chunk) => {
    const tf = new Map<string, number>();
    for (const f of subwordFeatures(chunk.text)) tf.set(f, (tf.get(f) ?? 0) + 1);
    return { chunk, tf };
  });

  const df = new Map<string, number>();
  for (const { tf } of docMaps) {
    for (const k of tf.keys()) df.set(k, (df.get(k) ?? 0) + 1);
  }
  const n = chunks.length;
  const idf = (k: string) => Math.log(1 + n / ((df.get(k) ?? 0) + 1));

  const qVec = new Map<string, number>();
  for (const f of queryFeats) qVec.set(f, (qVec.get(f) ?? 0) + 1);
  let qNormSq = 0;
  for (const [k, v] of qVec) {
    const w = (1 + Math.log(v)) * idf(k);
    qVec.set(k, w);
    qNormSq += w * w;
  }
  const qNorm = Math.sqrt(qNormSq);
  if (!qNorm) return [];

  return docMaps
    .map(({ chunk, tf }) => {
      let dot = 0;
      let dNormSq = 0;
      for (const [k, v] of tf) {
        const w = (1 + Math.log(v)) * idf(k);
        dNormSq += w * w;
        const qw = qVec.get(k);
        if (qw) dot += qw * w;
      }
      const score = dNormSq > 0 ? dot / (qNorm * Math.sqrt(dNormSq)) : 0;
      return { ...chunk, score: Math.round(score * 1_000_000) / 1_000_000 };
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score || a.start - b.start)
    .slice(0, limit);
}

/** RRF 倒数排名融合 */
function rrfFuse(lists: EvidenceChunk[][], k = 20): EvidenceChunk[] {
  const map = new Map<string, { chunk: EvidenceChunk; score: number }>();
  for (const list of lists) {
    list.forEach((chunk, rank) => {
      const cur = map.get(chunk.id) ?? { chunk, score: 0 };
      cur.score += 1 / (k + rank + 1);
      map.set(chunk.id, cur);
    });
  }
  return [...map.values()].sort((a, b) => b.score - a.score || a.chunk.start - b.chunk.start).map((e) => e.chunk);
}

interface SelectedRange {
  start: number;
  end: number;
  bestRank: number;
  matchStart: number;
  matchEnd: number;
}

function locateQuerySpan(slice: string, queryTerms: string[]): { start: number; end: number } {
  if (!queryTerms.length || !slice.length) return { start: 0, end: 0 };
  const lower = slice.toLowerCase();
  let first = slice.length;
  let last = 0;
  for (const term of queryTerms) {
    if (!term) continue;
    const at = lower.indexOf(term);
    if (at >= 0) {
      if (at < first) first = at;
      const rev = lower.lastIndexOf(term);
      if (rev + term.length > last) last = rev + term.length;
    }
  }
  return first < last ? { start: first, end: last } : { start: 0, end: 0 };
}

function trimRangeEdges(text: string, range: SelectedRange, amount: number): boolean {
  const len = range.end - range.start;
  if (len <= 120) return false;
  const step = Math.min(amount, len - 120);
  const leftMargin = Math.max(0, range.matchStart - range.start);
  const rightMargin = Math.max(0, range.end - range.matchEnd);
  const trimRight = rightMargin >= leftMargin;

  if (trimRight) {
    let nextEnd = range.end - step;
    const windowStart = Math.max(range.start + 120, nextEnd - 40);
    const windowText = text.slice(windowStart, Math.min(range.end, nextEnd + 20));
    const boundary = [...windowText.matchAll(/\n|[。！？.!?]\s*|\s+/g)].at(-1);
    if (boundary?.index !== undefined) {
      const candidate = windowStart + boundary.index + (boundary[0].trim() ? boundary[0].length : 0);
      if (candidate >= range.start + 120 && candidate < range.end) nextEnd = candidate;
    }
    while (nextEnd > range.start + 120 && /\s/.test(text[nextEnd - 1] ?? "")) nextEnd--;
    if (/^[\uDC00-\uDFFF]$/.test(text[nextEnd] ?? "")) nextEnd--;
    if (nextEnd >= range.end) nextEnd = range.end - step;
    if (/^[\uDC00-\uDFFF]$/.test(text[nextEnd] ?? "")) nextEnd--;
    range.end = Math.max(range.start + 120, nextEnd);
  } else {
    let nextStart = range.start + step;
    const windowEnd = Math.min(range.end - 120, nextStart + 40);
    const windowText = text.slice(Math.max(range.start, nextStart - 20), windowEnd);
    const boundary = /\n|[。！？.!?]\s*|\s+/.exec(windowText);
    if (boundary?.index !== undefined) {
      const candidate = Math.max(range.start, nextStart - 20) + boundary.index + boundary[0].length;
      if (candidate > range.start && candidate <= range.end - 120) nextStart = candidate;
    }
    while (nextStart < range.end - 120 && /\s/.test(text[nextStart] ?? "")) nextStart++;
    if (/^[\uDC00-\uDFFF]$/.test(text[nextStart] ?? "")) nextStart++;
    if (nextStart <= range.start) nextStart = range.start + step;
    if (/^[\uDC00-\uDFFF]$/.test(text[nextStart] ?? "")) nextStart++;
    range.start = Math.min(range.end - 120, nextStart);
  }
  range.matchStart = Math.max(range.start, Math.min(range.matchStart, range.end));
  range.matchEnd = Math.max(range.matchStart, Math.min(range.matchEnd, range.end));
  return range.end - range.start < len;
}

/**
 * 在浏览器本地对长篇未发表论文正文做隐私预筛：
 * 1. 本地检测并剔除 Unicode 隐形指令与零宽字符；
 * 2. 本地分块并用 BM25 + 子词向量余弦相似度双路 RRF 召回 Top-6；
 * 3. 返回精简后的片段与“留在本地比例”统计，其余正文不上传云端。
 */
export function runClientPrivacyPrefilter(claim: string, fullText: string, useLexicon = true): ClientPrefilterResult {
  const started = Date.now();
  const zeroWidthCount = fullText.match(ZERO_WIDTH_RE)?.length ?? 0;
  const scrubbed = applyHiddenText(fullText);
  const warnings = [...scrubbed.warnings];
  const normalized = normalizeEvidence(scrubbed.text);
  const totalChars = normalized.length;
  const allChunks = chunkEvidence(normalized, "local-edge");

  let picked: EvidenceChunk[];
  let zeroMatchFallback = false;
  let localTranslation = false;
  let translated: string[] = [];
  const rankOf = new Map<string, number>();
  if (allChunks.length <= MAX_RETRIEVED_CHUNKS) {
    picked = allChunks;
    picked.forEach((chunk, index) => rankOf.set(chunk.id, index));
  } else {
    const bm25 = rankEvidence(termWeights(claim), allChunks, 12);
    const vec = rankBySubwordCosine(claim, allChunks, 12);
    const lists = [bm25, vec];
    const han = (normalized.match(/\p{Script=Han}/gu) ?? []).length;
    const crossLanguage = /\p{Script=Han}/u.test(claim) ? han < totalChars * 0.1 : han > totalChars * 0.3;
    if (useLexicon && crossLanguage) {
      translated = localResearchTerms(claim, true);
      const units = measurementCandidates(claim, allChunks, 12);
      if (!bm25.length && !vec.length && !units.length && translated.length) {
        // One broad translated word such as "trial" is weak evidence in an
        // otherwise unrelated paper. Require two different concepts in the
        // original text before suppressing the zero-match fallback warning.
        const body = normalized.toLowerCase();
        const words = new Set(body.match(/[a-z]+(?:-[a-z]+)*/g));
        const distinct = new Set<string>();
        for (const group of translated) {
          const match = group.split(" ").find(term => !distinct.has(term) &&
            (/\p{Script=Han}/u.test(term) ? body.includes(term) : words.has(term)));
          if (match) distinct.add(match);
        }
        if (distinct.size < 2) translated = [];
      }
      const matches = translated.length ? rankEvidence(termWeights(translated.join("\n")), allChunks, 12) : [];
      if (units.length || matches.length) {
        // Treat the two related lexical passes as one source of votes. This
        // prevents a bare shared number from drowning out translated concepts.
        const original = rrfFuse(lists);
        lists.splice(0, lists.length, original, matches, units);
        localTranslation = true;
        warnings.push("预筛使用本机中英研究术语或计量单位补查，仍可能遗漏其他表达。请预览选中段落。");
      }
    }
    const fused = rrfFuse(lists).slice(0, MAX_RETRIEVED_CHUNKS);
    if (fused.length > 0) {
      picked = fused;
    } else {
      zeroMatchFallback = true;
      picked = allChunks.slice(0, MAX_RETRIEVED_CHUNKS);
      warnings.push("本机词面与子词检索未命中匹配片段（可能因中英文跨语言或措辞差异），已退回仅发送文首前 6 段；若关键结果位于后文，建议补充与原文一致的关键词或关闭隐私预筛以启用服务端向量召回。");
    }
    picked.forEach((chunk, index) => rankOf.set(chunk.id, index));
    // 保持原文出现顺序，便于模型理解上下文逻辑
    picked = [...picked].sort((a, b) => a.start - b.start);
  }

  const queryTerms = [...termWeights([claim, ...translated].join("\n")).keys()];
  const ranges: SelectedRange[] = [];
  for (const chunk of picked) {
    const rank = rankOf.get(chunk.id) ?? MAX_RETRIEVED_CHUNKS;
    const previous = ranges.at(-1);
    if (previous && chunk.start <= previous.end) {
      previous.end = Math.max(previous.end, chunk.end);
      previous.bestRank = Math.min(previous.bestRank, rank);
    } else {
      ranges.push({ start: chunk.start, end: chunk.end, bestRank: rank, matchStart: chunk.start, matchEnd: chunk.start });
    }
  }
  for (const range of ranges) {
    const span = locateQuerySpan(normalized.slice(range.start, range.end), queryTerms);
    range.matchStart = range.start + span.start;
    range.matchEnd = range.start + span.end;
  }

  const joinRanges = () => ranges.map(({ start, end }) => normalized.slice(start, end)).join("\n\n");
  let selectedText = joinRanges();
  // 防止 6 个互不重叠的本机片段拼接后超过服务端 6 段切块上限（引发二次截断或跨段重排）
  while (ranges.length > 1 && chunkEvidence(normalizeEvidence(selectedText), "local-edge").length > MAX_RETRIEVED_CHUNKS) {
    let target: SelectedRange | undefined;
    let bestScore = -Infinity;
    for (const range of ranges) {
      const len = range.end - range.start;
      if (len <= 120) continue;
      // 优先裁剪非首名且较长的片段边缘，尽量保留最相关段落的完整上下文
      const priorityBias = range.bestRank === 0 ? -300 : range.bestRank * 40;
      const score = len + priorityBias;
      if (score > bestScore) {
        bestScore = score;
        target = range;
      }
    }
    if (!target || !trimRangeEdges(normalized, target, 140)) break;
    selectedText = joinRanges();
  }

  const coveredChars = ranges.reduce((sum, range) => sum + range.end - range.start, 0);
  const sentChars = selectedText.length;
  const keptLocalPercent = totalChars > 0 ? Math.round((1 - coveredChars / totalChars) * 100) : 0;

  return {
    selectedText,
    totalChars,
    sentChars,
    coveredChars,
    keptLocalPercent,
    totalChunks: allChunks.length,
    selectedChunks: picked.length,
    scrubbedHiddenCount: (scrubbed.hidden?.total ?? 0) + zeroWidthCount,
    scrubbedInstructionCount: scrubbed.hidden?.instructions ?? 0,
    zeroMatchFallback,
    localTranslation,
    warnings,
    ms: Math.max(1, Date.now() - started),
  };
}
