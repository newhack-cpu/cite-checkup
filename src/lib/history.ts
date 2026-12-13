// 浏览器端本地历史持久化（localStorage）：仅保存在用户本机浏览器，不上传任何服务器。
// 用于解决刷新页面丢失体检与论断结果的问题；对 SSR、隐私模式与存储配额超限均做安全降级。
import { countNote } from "./claims/count-proof";
import { validReviewedParts } from "./claims/parts";
import type { ClaimCitation, ClaimInput, ClaimResult, ClaimSource, EvidenceChunk } from "./claims/types";
import { VERDICTS, type AgentTrace, type Author, type CheckStep, type FieldCheck, type ParsedRef, type RefResult, type Verdict, type WorkRecord } from "./verify/types";

const REF_KEY = "cite-checkup:ref-history:v1";
const CLAIM_KEY = "cite-checkup:claim-history:v1";
const MAX_ENTRIES = 8;

export interface RefHistoryEntry {
  id: string;
  savedAt: string;
  label: string;
  inputText: string;
  manuscriptTitle?: string;
  manuscriptBody?: string;
  manuscriptTotalRefs?: number;
  refs: ParsedRef[];
  results: RefResult[];
  elapsedMs: number;
  counts: Partial<Record<Verdict, number>>;
}

export interface ClaimHistoryEntry {
  id: string;
  savedAt: string;
  claim: string;
  verdict: ClaimResult["verdict"];
  sourceLabel: string;
  input: ClaimInput;
  result: ClaimResult;
  revision?: ClaimResult;
}

function getStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

const REF_VERDICTS = new Set<string>(VERDICTS);
const REF_KINDS = new Set<string>([
  "journal", "conference", "book", "thesis", "standard", "patent", "report",
  "newspaper", "web", "legal", "software", "presentation", "archive", "preprint", "unknown",
]);
const FIELD_NAMES = new Set<string>(["title", "authors", "year", "venue", "doi"]);
const FIELD_STATUSES = new Set<string>(["match", "partial", "mismatch", "missing"]);
const STEP_ACTIONS = new Set<string>([
  "doi_lookup", "doi_registry", "doi_csl", "doi_chndoi", "crossref_search", "crossref_journal",
  "openalex_lookup", "openalex_search", "openalex_source", "cn_search", "cn_page", "cn_crossref",
  "agent_search", "agent_note",
]);
const WORK_SOURCES = new Set<string>(["crossref", "doi-csl", "openalex", "datacite", "web"]);
const RETRACTION_STATUSES = new Set<string>(["retracted", "withdrawn", "concern"]);

const CLAIM_VERDICTS = new Set<string>(["supported", "partially_supported", "contradicted", "insufficient_evidence"]);
const CLAIM_SOURCE_KINDS = new Set<string>([
  "crossref_abstract", "openalex_abstract", "europepmc_fulltext", "pmc_oa_fulltext", "plos_fulltext", "arxiv_fulltext", "user_provided",
]);
const CLAIM_SOURCE_SCOPES = new Set<string>(["abstract", "full_text", "user_provided_text"]);
const CLAIM_COVERAGE_SCOPES = new Set<string>(["abstract", "full_text", "user_provided_text", "none"]);
const CLAIM_COVERAGE_METHODS = new Set<string>(["bm25-en-zh-v1", "hybrid-v1", "hybrid-v2", "all-chunks"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isValidAuthor(value: unknown): value is Author {
  return isRecord(value) && typeof value.family === "string" && isOptionalString(value.given);
}

function isValidParsedRef(value: unknown): value is ParsedRef {
  if (!isRecord(value)) return false;
  if (!isFiniteNumber(value.index) || typeof value.raw !== "string") return false;
  if (typeof value.kind !== "string" || !REF_KINDS.has(value.kind)) return false;
  if (value.lang !== "zh" && value.lang !== "en") return false;
  if (!isOptionalFiniteNumber(value.printedNumber) || !isOptionalFiniteNumber(value.year)) return false;
  if (
    !isOptionalString(value.doi) ||
    !isOptionalString(value.arxivId) ||
    !isOptionalString(value.titleGuess) ||
    !isOptionalString(value.authorsGuess) ||
    !isOptionalString(value.venueGuess)
  ) {
    return false;
  }
  if (
    value.aiFields !== undefined &&
    (!Array.isArray(value.aiFields) || !value.aiFields.every((f) => typeof f === "string" && FIELD_NAMES.has(f)))
  ) {
    return false;
  }
  return true;
}

function isValidFieldCheck(value: unknown): value is FieldCheck {
  if (!isRecord(value)) return false;
  if (typeof value.field !== "string" || !FIELD_NAMES.has(value.field)) return false;
  if (typeof value.status !== "string" || !FIELD_STATUSES.has(value.status)) return false;
  return isOptionalString(value.cited) && isOptionalString(value.actual);
}

function isValidCheckStep(value: unknown): value is CheckStep {
  if (!isRecord(value)) return false;
  if (typeof value.action !== "string" || !STEP_ACTIONS.has(value.action)) return false;
  if (typeof value.detail !== "string" || typeof value.ok !== "boolean" || !isFiniteNumber(value.ms)) return false;
  return isOptionalString(value.reason);
}

function isValidWorkRecord(value: unknown): value is WorkRecord {
  if (!isRecord(value)) return false;
  if (typeof value.source !== "string" || !WORK_SOURCES.has(value.source)) return false;
  if (typeof value.title !== "string") return false;
  if (!Array.isArray(value.authors) || !value.authors.every(isValidAuthor)) return false;
  if (
    !isOptionalString(value.site) ||
    !isOptionalString(value.doi) ||
    !isOptionalString(value.subtitle) ||
    !isOptionalString(value.venue) ||
    !isOptionalString(value.venueShort) ||
    !isOptionalString(value.volume) ||
    !isOptionalString(value.issue) ||
    !isOptionalString(value.pages) ||
    !isOptionalString(value.type) ||
    !isOptionalString(value.url)
  ) {
    return false;
  }
  if (!isOptionalFiniteNumber(value.year)) return false;
  if (value.years !== undefined && (!Array.isArray(value.years) || !value.years.every(isFiniteNumber))) return false;
  if (value.issn !== undefined && !isStringArray(value.issn)) return false;
  if (value.retraction !== undefined) {
    if (!isRecord(value.retraction)) return false;
    if (typeof value.retraction.status !== "string" || !RETRACTION_STATUSES.has(value.retraction.status)) return false;
    if (
      !isOptionalString(value.retraction.noticeDoi) ||
      !isOptionalString(value.retraction.date) ||
      !isOptionalString(value.retraction.source)
    ) {
      return false;
    }
  }
  return true;
}

function isValidAgentTrace(value: unknown): value is AgentTrace {
  if (!isRecord(value)) return false;
  if (typeof value.model !== "string") return false;
  if (!isFiniteNumber(value.toolCalls) || !isFiniteNumber(value.rounds) || !isFiniteNumber(value.ms)) return false;
  if (value.outcome !== "confirmed" && value.outcome !== "unchanged") return false;
  if (!isRecord(value.before)) return false;
  if (typeof value.before.verdict !== "string" || !REF_VERDICTS.has(value.before.verdict)) return false;
  if (typeof value.before.summary !== "string") return false;
  return isOptionalString(value.note) && isOptionalFiniteNumber(value.tokens);
}

function isValidRefResult(value: unknown): value is RefResult {
  if (!isRecord(value)) return false;
  if (!isFiniteNumber(value.index) || typeof value.raw !== "string") return false;
  if (typeof value.verdict !== "string" || !REF_VERDICTS.has(value.verdict)) return false;
  if (!isFiniteNumber(value.confidence) || typeof value.summary !== "string") return false;
  if (!isStringArray(value.issues) || !isStringArray(value.notes)) return false;
  if (!Array.isArray(value.fields) || !value.fields.every(isValidFieldCheck)) return false;
  if (!Array.isArray(value.steps) || !value.steps.every(isValidCheckStep)) return false;
  if (!isValidParsedRef(value.parsed)) return false;
  if (value.matchStatus !== undefined && value.matchStatus !== "confirmed" && value.matchStatus !== "candidate") return false;
  if (!isOptionalString(value.suggestion)) return false;
  if (value.match !== undefined && !isValidWorkRecord(value.match)) return false;
  if (value.suggestionAuthors !== undefined && (!Array.isArray(value.suggestionAuthors) || !value.suggestionAuthors.every(isValidAuthor))) {
    return false;
  }
  if (value.agent !== undefined && !isValidAgentTrace(value.agent)) return false;
  return true;
}

function isValidVerdictCounts(value: unknown): value is Partial<Record<Verdict, number>> {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(
    ([key, count]) => REF_VERDICTS.has(key) && (count === undefined || (isFiniteNumber(count) && count >= 0)),
  );
}

function isValidClaimCitation(value: unknown): value is ClaimCitation {
  if (!isRecord(value)) return false;
  return (
    typeof value.sourceId === "string" &&
    typeof value.chunkId === "string" &&
    typeof value.quote === "string" &&
    isFiniteNumber(value.start) &&
    isFiniteNumber(value.end)
  );
}

function isValidEvidenceChunk(value: unknown): value is EvidenceChunk {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.sourceId === "string" &&
    typeof value.text === "string" &&
    isFiniteNumber(value.start) &&
    isFiniteNumber(value.end) &&
    isFiniteNumber(value.score)
  );
}

function isValidClaimSource(value: unknown): value is ClaimSource {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || typeof value.label !== "string" || typeof value.retrievedAt !== "string") return false;
  if (typeof value.kind !== "string" || !CLAIM_SOURCE_KINDS.has(value.kind)) return false;
  if (typeof value.scope !== "string" || !CLAIM_SOURCE_SCOPES.has(value.scope)) return false;
  if (!isFiniteNumber(value.totalChars)) return false;
  if (!isOptionalString(value.title) || !isOptionalString(value.doi) || !isOptionalString(value.url)) return false;
  if (value.authors !== undefined && !isStringArray(value.authors)) return false;
  return true;
}

function isValidClaimCoverage(value: unknown): value is ClaimResult["coverage"] {
  if (!isRecord(value)) return false;
  if (typeof value.scope !== "string" || !CLAIM_COVERAGE_SCOPES.has(value.scope)) return false;
  if (!isFiniteNumber(value.totalChunks) || !isFiniteNumber(value.retrievedChunks) || !isFiniteNumber(value.retrievedChars)) {
    return false;
  }
  if (typeof value.method !== "string" || !CLAIM_COVERAGE_METHODS.has(value.method)) return false;
  if (!isOptionalString(value.embedding)) return false;
  if (value.expansion !== undefined && !isStringArray(value.expansion)) return false;
  return true;
}

function isValidClaimInput(value: unknown): value is ClaimInput {
  if (!isRecord(value)) return false;
  if (typeof value.claim !== "string") return false;
  if (!isOptionalString(value.doi) || !isOptionalString(value.evidenceText) || !isOptionalString(value.evidenceLabel)) {
    return false;
  }
  if (value.citationContext !== undefined) {
    if (!isRecord(value.citationContext)) return false;
    if (
      typeof value.citationContext.sentence !== "string" ||
      typeof value.citationContext.marker !== "string" ||
      typeof value.citationContext.reference !== "string"
    ) {
      return false;
    }
  }
  return true;
}

export function isValidClaimResultShape(value: unknown): value is ClaimResult {
  if (!isRecord(value)) return false;
  if (typeof value.claim !== "string") return false;
  if (value.status !== "complete" && value.status !== "incomplete") return false;
  if (typeof value.explanation !== "string") return false;
  if (value.status === "complete") {
    if (typeof value.verdict !== "string" || !CLAIM_VERDICTS.has(value.verdict)) return false;
  } else if (value.verdict !== null) {
    return false;
  }
  if (!Array.isArray(value.citations) || !value.citations.every(isValidClaimCitation)) return false;
  if (value.overlap !== undefined && !countNote(value as unknown as ClaimResult)) return false;
  if (!validReviewedParts(value as unknown as ClaimResult)) return false;
  if (!Array.isArray(value.chunks) || !value.chunks.every(isValidEvidenceChunk)) return false;
  if (!isStringArray(value.warnings)) return false;
  if (!isValidClaimCoverage(value.coverage)) return false;
  if (value.source !== null && !isValidClaimSource(value.source)) return false;
  if (value.model !== null && typeof value.model !== "string") return false;
  if (!isOptionalString(value.errorCode)) return false;
  return true;
}

function isValidRefHistoryEntry(value: unknown): value is RefHistoryEntry {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || !value.id) return false;
  if (typeof value.savedAt !== "string") return false;
  if (typeof value.label !== "string") return false;
  if (typeof value.inputText !== "string") return false;
  if (!Array.isArray(value.refs) || !value.refs.every(isValidParsedRef)) return false;
  if (!Array.isArray(value.results) || !value.results.every(isValidRefResult)) return false;
  if (!isFiniteNumber(value.elapsedMs) || value.elapsedMs < 0) return false;
  if (!isValidVerdictCounts(value.counts)) return false;
  if (!isOptionalString(value.manuscriptTitle) || !isOptionalString(value.manuscriptBody)) return false;
  if (value.manuscriptTotalRefs !== undefined && (!isFiniteNumber(value.manuscriptTotalRefs) || value.manuscriptTotalRefs < 0)) {
    return false;
  }
  return true;
}

function isValidClaimHistoryEntry(value: unknown): value is ClaimHistoryEntry {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || !value.id) return false;
  if (typeof value.savedAt !== "string") return false;
  if (typeof value.claim !== "string") return false;
  if (typeof value.sourceLabel !== "string") return false;
  if (value.verdict !== undefined && value.verdict !== null && (typeof value.verdict !== "string" || !CLAIM_VERDICTS.has(value.verdict))) return false;
  if (!isValidClaimInput(value.input)) return false;
  if (!isValidClaimResultShape(value.result)) return false;
  if (value.revision !== undefined && !isValidClaimResultShape(value.revision)) return false;
  return true;
}

function parseHistory<T>(raw: string, guard: (item: unknown) => item is T, empty: T[]): T[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return empty;
  const valid = parsed.filter(guard);
  return valid.length > 0 ? valid : empty;
}

function safeRead<T>(key: string, guard: (item: unknown) => item is T): T[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    return parseHistory(raw, guard, []);
  } catch {
    return [];
  }
}

function safeWrite<T>(key: string, items: T[]): void {
  const storage = getStorage();
  if (!storage) return;
  const list = items.slice(0, MAX_ENTRIES);
  while (list.length > 0) {
    try {
      storage.setItem(key, JSON.stringify(list));
      return;
    } catch {
      // 超出配额时丢弃最旧记录重试
      list.pop();
    }
  }
  try {
    storage.removeItem(key);
  } catch {
    // ignore
  }
}

const EMPTY_REF: RefHistoryEntry[] = [];
const EMPTY_CLAIM: ClaimHistoryEntry[] = [];
const refListeners = new Set<() => void>();
const claimListeners = new Set<() => void>();
let refCacheRaw: string | null | undefined;
let refCacheValue: RefHistoryEntry[] = EMPTY_REF;
let claimCacheRaw: string | null | undefined;
let claimCacheValue: ClaimHistoryEntry[] = EMPTY_CLAIM;

function notifyRef() {
  refCacheRaw = undefined;
  refListeners.forEach((fn) => fn());
}

function notifyClaim() {
  claimCacheRaw = undefined;
  claimListeners.forEach((fn) => fn());
}

export function subscribeRefHistory(listener: () => void): () => void {
  refListeners.add(listener);
  return () => { refListeners.delete(listener); };
}

export function getRefHistorySnapshot(): RefHistoryEntry[] {
  const storage = getStorage();
  if (!storage) return EMPTY_REF;
  try {
    const raw = storage.getItem(REF_KEY);
    if (raw === refCacheRaw) return refCacheValue;
    if (!raw) {
      refCacheRaw = raw;
      refCacheValue = EMPTY_REF;
      return EMPTY_REF;
    }
    const next = parseHistory(raw, isValidRefHistoryEntry, EMPTY_REF);
    refCacheRaw = raw;
    refCacheValue = next;
    return refCacheValue;
  } catch {
    refCacheRaw = undefined;
    refCacheValue = EMPTY_REF;
    return EMPTY_REF;
  }
}

export function getRefHistoryServerSnapshot(): RefHistoryEntry[] {
  return EMPTY_REF;
}

export function subscribeClaimHistory(listener: () => void): () => void {
  claimListeners.add(listener);
  return () => { claimListeners.delete(listener); };
}

export function getClaimHistorySnapshot(): ClaimHistoryEntry[] {
  const storage = getStorage();
  if (!storage) return EMPTY_CLAIM;
  try {
    const raw = storage.getItem(CLAIM_KEY);
    if (raw === claimCacheRaw) return claimCacheValue;
    if (!raw) {
      claimCacheRaw = raw;
      claimCacheValue = EMPTY_CLAIM;
      return EMPTY_CLAIM;
    }
    const next = parseHistory(raw, isValidClaimHistoryEntry, EMPTY_CLAIM);
    claimCacheRaw = raw;
    claimCacheValue = next;
    return claimCacheValue;
  } catch {
    claimCacheRaw = undefined;
    claimCacheValue = EMPTY_CLAIM;
    return EMPTY_CLAIM;
  }
}

export function getClaimHistoryServerSnapshot(): ClaimHistoryEntry[] {
  return EMPTY_CLAIM;
}

export function loadRefHistory(): RefHistoryEntry[] {
  return safeRead(REF_KEY, isValidRefHistoryEntry);
}

export function saveRefHistory(entry: Omit<RefHistoryEntry, "id" | "savedAt">): RefHistoryEntry[] {
  const saved: RefHistoryEntry = {
    ...entry,
    // 控制单条正文快照大小，避免挤占本地存储
    manuscriptBody: entry.manuscriptBody ? entry.manuscriptBody.slice(0, 24_000) : undefined,
    id: `ref-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    savedAt: new Date().toISOString(),
  };
  const existing = loadRefHistory().filter((item) => item.inputText.trim() !== entry.inputText.trim());
  const next = [saved, ...existing].slice(0, MAX_ENTRIES);
  safeWrite(REF_KEY, next);
  notifyRef();
  return next;
}

export function removeRefHistory(id: string): RefHistoryEntry[] {
  const next = loadRefHistory().filter((item) => item.id !== id);
  safeWrite(REF_KEY, next);
  notifyRef();
  return next;
}

export function clearRefHistory(): RefHistoryEntry[] {
  const storage = getStorage();
  try { storage?.removeItem(REF_KEY); } catch { /* ignore */ }
  notifyRef();
  return [];
}

export function loadClaimHistory(): ClaimHistoryEntry[] {
  return safeRead(CLAIM_KEY, isValidClaimHistoryEntry);
}

export function saveClaimHistory(entry: Omit<ClaimHistoryEntry, "id" | "savedAt">): ClaimHistoryEntry[] {
  // 对用户粘贴的超长文本做截断保护（仅影响本地历史回看，不影响当次完整运行）
  const boundedInput: ClaimInput = entry.input.evidenceText && entry.input.evidenceText.length > 30_000
    ? { ...entry.input, evidenceText: entry.input.evidenceText.slice(0, 30_000) }
    : entry.input;
  const saved: ClaimHistoryEntry = {
    ...entry,
    input: boundedInput,
    id: `claim-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    savedAt: new Date().toISOString(),
  };
  const keyOf = (item: Pick<ClaimHistoryEntry, "claim" | "sourceLabel">) => `${item.claim.trim()}|${item.sourceLabel}`;
  const existing = loadClaimHistory().filter((item) => keyOf(item) !== keyOf(entry));
  const next = [saved, ...existing].slice(0, MAX_ENTRIES);
  safeWrite(CLAIM_KEY, next);
  notifyClaim();
  return next;
}

export function removeClaimHistory(id: string): ClaimHistoryEntry[] {
  const next = loadClaimHistory().filter((item) => item.id !== id);
  safeWrite(CLAIM_KEY, next);
  notifyClaim();
  return next;
}

export function clearClaimHistory(): ClaimHistoryEntry[] {
  const storage = getStorage();
  try { storage?.removeItem(CLAIM_KEY); } catch { /* ignore */ }
  notifyClaim();
  return [];
}
