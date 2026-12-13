import type { ClaimCitation, EvidenceChunk } from "./types";

/** Server-only offsets in the normalized JATS text. Never add headings to the quote itself. */
export interface SectionRange { heading: string; start: number; end: number }

export function citedContext(chunk: EvidenceChunk, citations: ClaimCitation[], sections?: SectionRange[]): string {
  if (!sections?.length) return chunk.text;
  const locations = citations.flatMap((c, i) => {
    if (c.chunkId !== chunk.id || c.sourceId !== chunk.sourceId) return [];
    const path = sections.filter(s => s.start <= c.start && c.end <= s.end)
      .sort((a, b) => a.start - b.start).slice(0, 4).map(s => s.heading);
    return path.length ? ["Quote " + (i + 1) + " — section path: " + JSON.stringify(path)] : [];
  });
  return [...locations, chunk.text].join("\n");
}

export const MAX_RETRIEVED_CHUNKS = 6;
const MAX_CHUNK_CHARS = 1_200;
const OVERLAP_CHARS = 160;
const STOP_WORDS = new Set("a an and are as at be been but by can did do does for from had has have how if in into is it its may of on or our that the their these they this those to was were what when where which who will with would".split(" "));

/** Preserve content; normalize only layout and invisible control characters. */
export function normalizeEvidence(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim();
}

/** Deterministic overlapping windows, preferring nearby paragraph/sentence ends. */
export function chunkEvidence(text: string, sourceId: string): EvidenceChunk[] {
  const chunks: EvidenceChunk[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + MAX_CHUNK_CHARS, text.length);
    if (end < text.length) {
      const tail = text.slice(start + 720, end);
      const matches = [...tail.matchAll(/\n|[。！？.!?](?:\s|$)/g)];
      const last = matches.at(-1);
      if (last?.index !== undefined) end = start + 720 + last.index + last[0].length;
      // Do not split a UTF-16 surrogate pair.
      if (/^[\uDC00-\uDFFF]$/.test(text[end] ?? "")) end--;
    }
    chunks.push({ id: `${sourceId}-c${chunks.length + 1}`, sourceId, text: text.slice(start, end), start, end, score: 0 });
    if (end === text.length) break;
    start = end - OVERLAP_CHARS;
    if (/^[\uDC00-\uDFFF]$/.test(text[start] ?? "")) start--;
  }
  return chunks;
}

function terms(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  const result = (normalized.match(/[a-z0-9]+(?:[-'][a-z0-9]+)*/g) ?? []).filter((word) => !STOP_WORDS.has(word));
  for (const run of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
    const chars = [...run];
    if (chars.length === 1) result.push(chars[0]);
    for (let i = 0; i + 1 < chars.length; i++) result.push(chars[i] + chars[i + 1]);
  }
  return result;
}

/** 查询词及权重：每个不同的词计一次，weight 用于给扩展词降权 */
export function termWeights(text: string, weight = 1): Map<string, number> {
  return new Map([...new Set(terms(text))].map((term) => [term, weight]));
}

/** BM25 over an in-memory per-request index, with English words and Han bigrams. */
export function retrieveEvidence(claim: string, chunks: EvidenceChunk[]): EvidenceChunk[] {
  return rankEvidence(termWeights(claim), chunks, MAX_RETRIEVED_CHUNKS);
}

// Local fallback for a translated claim when query expansion fails. A bare
// numeral is a weak match across languages. Require an actual measurement, not
// an acronym, and allow a different magnitude so conflicting reports survive.
const measurementUnits = [
  /\d\s*(?:毫秒|ms\b|msec\b|milliseconds?\b)/iu,
  /\d\s*(?:秒钟?|sec(?:ond)?s?\b|s\b)/iu,
  /\d\s*(?:分钟|min(?:ute)?s?\b)/iu,
  /\d\s*(?:小时|hours?\b|hrs?\b)/iu,
  /\d\s*(?:天|days?\b)/iu,
  /\d\s*(?:周|星期|weeks?\b)/iu,
  /\d\s*(?:个月|months?\b)/iu,
  /\d\s*(?:千米|公里|km\b|kilomet(?:re|er)s?\b)/iu,
  /\d\s*(?:厘米|cm\b|centimet(?:re|er)s?\b)/iu,
  /\d\s*(?:毫米|mm\b|millimet(?:re|er)s?\b)/iu,
  /\d\s*(?:千克|公斤|kg\b|kilograms?\b)/iu,
  /\d\s*(?:克|g\b|grams?\b)/iu,
  /\d\s*(?:赫兹|Hz\b|hertz\b)/iu,
  /\d\s*(?:摄氏度|°\s*C\b|degrees?\s+Celsius\b)/iu,
  /\d\s*(?:个百分点|percentage points?\b)/iu,
];

export function measurementCandidates(claim: string, chunks: EvidenceChunk[], limit: number) {
  const units = measurementUnits.filter(pattern => pattern.test(claim));
  if (!units.length) return [];
  return chunks.map(chunk => ({ ...chunk, score: units.filter(pattern => pattern.test(chunk.text)).length }))
    .filter(chunk => chunk.score > 0).sort((a, b) => b.score - a.score || a.start - b.start).slice(0, limit);
}

// A deliberately small methods vocabulary for an interrupted translation.
// Restrict triggers to two different concepts. The index still supplies the
// ordering and the judge receives the original claim, never these search terms.
const researchTerms = [
  ["问卷", "questionnaire questionnaires survey surveys"],
  ["参与者 参加者 受访者 受试者", "participants respondents subjects"],
  ["志愿者 自愿", "voluntary voluntarily volunteers"],
  ["完成 填完", "complete completed completing completion"],
  ["必须 必填 要求 强制", "required mandatory compulsory"],
  ["所有 全部 整份", "all entire whole"],
  ["分配 分派 分组", "allocated allocation assigned assignment"],
  ["随机", "random randomly randomized randomised randomization randomisation"],
  ["抽样 样本", "sampling sample samples"],
  ["招募 纳入 入组", "recruited recruitment included enrolled enrollment"],
  ["对照组", "control controls"],
  ["实验组 干预组", "intervention treatment"],
  ["实验 试验", "experiment experiments trial trials"],
  ["大学生 本科生", "undergraduates undergraduate college university students"],
  ["线上 在线 远程", "online remotely remote"],
  ["线下 现场 面对面", "in-person onsite face-to-face"],
  ["评分 评阅", "grading graders graded scoring scores"],
  ["平均 均值", "mean average"],
  ["中位数", "median"],
  ["基线", "baseline"],
  ["随访 追踪", "follow-up followup"],
  ["准确率 正确率", "accuracy"],
  ["显著 显著性", "significant significantly significance"],
  ["差异 差别", "difference differences"],
  ["相关性 关联 相关", "associated association correlation correlated"],
] as const;

// In a local-only preview the browser cannot ask an external model to expand
// a query. Include common academic-writing and evaluation vocabulary here.
const academicTerms = [
  ["引文 引用 参考文献 文献", "citations citation references reference bibliographic"],
  ["作者 署名", "authors author authorship"],
  ["期刊", "journal journals"],
  ["文章 论文", "articles article papers paper"],
  ["年份 年份错误", "year years date"],
  ["出版 发表", "publication published"],
  ["撤稿 撤回", "retraction retracted withdrawn"],
  ["错误 有误 不正确", "error errors incorrect inaccurate"],
  ["虚构 编造 捏造 伪造", "fabricated fabrication invented nonexistent fictitious"],
  ["真实 存在 确认", "genuine real verified existing"],
  ["生成 产生", "generated generate produced"],
  ["模型", "models model"],
  ["机器学习", "machine learning"],
  ["深度学习", "deep learning"],
  ["预测", "prediction predicted predictions"],
  ["数据集", "dataset datasets"],
  ["训练", "trained training"],
  ["考试 测验", "examination examinations exams test tests"],
  ["试题 题目 问题", "questions question items"],
  ["解答 回答 答案", "responses answers response answer"],
  ["解释 理由", "explanation explanations rationale reasoning"],
  ["通过 合格", "pass passed passing"],
  ["一致性 一致", "concordance agreement consistency concordant"],
  ["置信度 信心", "confidence"],
  ["评估 评价", "assessment evaluated evaluation"],
  ["提高 改善 提升", "improved improvement increase increased"],
  ["降低 下降 减少", "decreased decrease reduction reduced"],
  ["比例 占比 百分比", "percentage proportion rate"],
  ["年龄", "age years"],
] as const;

export function localResearchTerms(claim: string, academic = false): string[] {
  const input = claim.normalize("NFKC").toLowerCase();
  const words = new Set(input.match(/[a-z]+(?:-[a-z]+)*/g));
  const chinese: string[] = [], english: string[] = [];
  for (const [zh, en] of academic ? [...researchTerms, ...academicTerms] : researchTerms) {
    if (zh.split(" ").some(t => input.includes(t))) english.push(en);
    if (en.split(" ").some(t => words.has(t))) chinese.push(zh);
  }
  return [...(english.length >= 2 ? english : []), ...(chinese.length >= 2 ? chinese : [])];
}

/** 按加权查询词做 BM25，返回得分大于 0 的前 limit 段（同分按出现位置） */
export function rankEvidence(weights: Map<string, number>, chunks: EvidenceChunk[], limit: number): EvidenceChunk[] {
  if (!chunks.length) return [];
  const query = [...weights.keys()];
  if (!query.length) return [];
  const docs = chunks.map((chunk) => {
    const words = terms(chunk.text);
    const frequencies = new Map<string, number>();
    for (const term of words) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    return { chunk, length: words.length, frequencies };
  });
  const average = Math.max(1, docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length);
  const idfs = new Map(query.map((term) => {
    const found = docs.filter((doc) => doc.frequencies.has(term)).length;
    return [term, Math.log(1 + (docs.length - found + 0.5) / (found + 0.5))];
  }));
  return docs.map(({ chunk, length, frequencies }) => {
    let score = 0;
    for (const term of query) {
      const count = frequencies.get(term) ?? 0;
      if (count) score += (weights.get(term) ?? 1) * (idfs.get(term) ?? 0) * (count * 2.2) / (count + 1.2 * (0.25 + 0.75 * length / average));
    }
    return { ...chunk, score: Math.round(score * 1_000_000) / 1_000_000 };
  }).filter((chunk) => chunk.score > 0).sort((a, b) => b.score - a.score || a.start - b.start).slice(0, limit);
}
