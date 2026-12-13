/** Shared wire types. This file contains no server configuration or credentials. */
export type ClaimVerdict = "supported" | "partially_supported" | "contradicted" | "insufficient_evidence";
export type ClaimErrorCode = "CONFIGURATION" | "NO_EVIDENCE" | "SOURCE_UNAVAILABLE" | "MODEL_UNAVAILABLE" | "INVALID_MODEL_RESPONSE" | "TIMEOUT" | "CANCELLED";

/** The citing manuscript supplies attribution only. It is never evidence for the judgment. */
export interface CitationContext {
  sentence: string;
  marker: string;
  reference: string;
}

export interface ClaimInput {
  claim: string;
  /** DOI and evidenceText are mutually exclusive. Only allowlisted databases are fetched. */
  doi?: string;
  evidenceText?: string;
  evidenceLabel?: string;
  citationContext?: CitationContext;
}

export interface ClaimSource {
  id: string;
  kind: "crossref_abstract" | "openalex_abstract" | "europepmc_fulltext" | "pmc_oa_fulltext" | "plos_fulltext" | "arxiv_fulltext" | "user_provided";
  label: string;
  title?: string;
  /** Contiguous prefix of an author byline from DOI-verified publication or database metadata. */
  authors?: string[];
  doi?: string;
  url?: string;
  retrievedAt: string;
  /** User material is not independently authenticated. Abstracts are never full text; full text comes only from open-access sources. */
  scope: "abstract" | "full_text" | "user_provided_text";
  totalChars: number;
}

export interface EvidenceChunk {
  id: string;
  sourceId: string;
  text: string;
  /** Zero-based UTF-16 offsets into the normalized source text, [start, end). */
  start: number;
  end: number;
  score: number;
}

export interface ClaimCitation {
  sourceId: string;
  chunkId: string;
  quote: string;
  /** Exact quote location in the normalized source, [start, end). */
  start: number;
  end: number;
}

/** Locations in the submitted claim and indexes into the final, deduplicated citation list. */
export interface ReviewedPart {
  start: number;
  end: number;
  verdict: Exclude<ClaimVerdict, "partially_supported">;
  reason: string;
  citationIndexes: number[];
}

/** Verbatim operand spans only. Bounds are always recomputed from these inputs. */
export interface OverlapWitness {
  total: { value: number; quote: string };
  left: { value: number; quote: string };
  right: { value: number; quote: string };
}

export interface ClaimResult {
  overlap?: OverlapWitness;
  parts?: ReviewedPart[];
  status: "complete" | "incomplete";
  claim: string;
  /** Null means the check did not finish; it is not an evidence judgment. */
  verdict: ClaimVerdict | null;
  explanation: string;
  citations: ClaimCitation[];
  chunks: EvidenceChunk[];
  source: ClaimSource | null;
  coverage: {
    scope: "abstract" | "full_text" | "user_provided_text" | "none";
    totalChunks: number;
    retrievedChunks: number;
    retrievedChars: number;
    /** all-chunks: short material sent whole; hybrid-v1: BM25 + model query expansion + model reranking; hybrid-v2: the same plus local embedding recall */
    method: "bm25-en-zh-v1" | "hybrid-v1" | "hybrid-v2" | "all-chunks";
    /** Local embedding model used for semantic recall; absent when that leg did not take part */
    embedding?: string;
    /** Model-generated search terms used for hybrid retrieval (cross-language synonyms) */
    expansion?: string[];
  };
  warnings: string[];
  model: string | null;
  errorCode?: ClaimErrorCode;
}

export type ClaimStage = "source" | "retrieve" | "rerank" | "judge" | "verify";

export interface ClaimProgressEvent {
  stage: ClaimStage;
  status: "running" | "done" | "skipped";
  label: string;
  detail?: string;
  ms?: number;
}

export type ClaimStreamEvent =
  | { type: "progress"; progress: ClaimProgressEvent }
  | { type: "result"; result: ClaimResult }
  | { type: "fatal"; message: string };

export interface VisualObservation {
  /** 对应的上传图片序号（1-based） */
  imageIndex: number;
  /** 图表/表格中的具体区域，如“柱状图右侧 GPT-4 组”“表 1 第 2 行” */
  location: string;
  /** 从图片中直接读取到的可见数值、标签或趋势描述 */
  detail: string;
}

export interface VisualClaimResult {
  status: "complete" | "incomplete";
  claim: string;
  verdict: ClaimVerdict | null;
  explanation: string;
  observations: VisualObservation[];
  imageCount: number;
  warnings: string[];
  model: string | null;
  errorCode?: ClaimErrorCode;
}

export interface ClaimServiceStatus {
  available: boolean;
  provider: "DeepSeek" | "Gemini";
  model: string;
  limits: { claimChars: number; evidenceChars: number; retrievedChunks: number };
  /** Local embedding recall: whether the model file is installed and whether it loaded */
  embedding: { model: string; state: "off" | "missing" | "idle" | "loading" | "ready" | "failed"; loadMs?: number; error?: string };
}
