// MCP Server：把参考文献核验和论断核查开放给 Claude、Cursor 等 MCP 客户端。
// 只调用现有引擎：参考文献结论来自数据库逐字段比对，论断判断的引句经过原文校验；客户端传来的内容一律当作数据。
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { WindowLimit } from "../check-limits";
import { MAX_CHECK_CHARS, MAX_CHECK_REFS } from "../check-request";
import { checkClaim, getClaimStatus } from "../claims";
import { createClaimLimits } from "../claims/limits";
import { ClaimRequestError, MAX_CLAIM_CHARS, MAX_EVIDENCE_CHARS, validateClaimInput } from "../claims/request";
import type { ClaimInput, ClaimProgressEvent, ClaimResult } from "../claims/types";
import { countNote } from "../claims/count-proof";
import { ratioNote, ratioGap } from "../claims/ratio-note";
import { matchesEvidence } from "../claims/provenance";
import { VERDICT_META } from "../verdict-meta";
import { parseReferenceList } from "../verify/extract";
import { VERDICTS, type RefResult, type Verdict } from "../verify/types";
import { verifyAll } from "../verify/verify";

/** Optional arithmetic only. Do not treat matching numbers as a new verdict.
 * citationNumbers are one-based and match the numbered quotes in text output. */
function calculationFor(input: ClaimInput, result: ClaimResult) {
  if (!matchesEvidence(input, result)) return;
  const count = countNote(result);
  if (count) return {
    kind: "overlap" as const,
    formula: count.lower + "，" + count.upper + "。" + count.conclusion,
    citationNumbers: [...new Set(count.indexes.map(i => i + 1))], caveat: count.reminder,
  };
  const gap = ratioGap(result);
  if (gap) return {
    kind: "percentage_points" as const,
    formula: "论断 " + gap.claimPercent + "%，引句 " + gap.evidencePercent + "%。" + gap.label,
    citationNumbers: [gap.citationIndex + 1], caveat: gap.reminder,
  };
  const ratio = ratioNote(result.claim, result.citations);
  if (ratio && ratio.claimExpression !== ratio.evidenceExpression) return {
    kind: "equivalent_ratio" as const,
    formula: ratio.claimFraction + " = " + ratio.evidenceFraction + " = " + ratio.reducedFraction,
    citationNumbers: [ratio.citationIndex + 1], caveat: ratio.reminder,
  };
}

const referenceResult = z.object({
  index: z.number().int(),
  raw: z.string(),
  verdict: z.enum(VERDICTS),
  summary: z.string(),
  issues: z.array(z.string()),
  notes: z.array(z.string()),
  matchStatus: z.enum(["confirmed", "candidate"]).optional(),
  match: z.object({
    doi: z.string().optional(),
    title: z.string(),
    year: z.number().int().optional(),
    venue: z.string().optional(),
    source: z.string(),
  }).optional(),
  suggestion: z.string().optional(),
});

function compactResult(r: RefResult): z.infer<typeof referenceResult> {
  return {
    index: r.index, raw: r.raw, verdict: r.verdict, summary: r.summary, issues: r.issues, notes: r.notes,
    matchStatus: r.matchStatus,
    match: r.match ? { doi: r.match.doi, title: r.match.title, year: r.match.year, venue: r.match.venue, source: r.match.source } : undefined,
    suggestion: r.suggestion,
  };
}

const failure = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

/** 给调用方模型看的纯文本：每条一行结论，问题和规范写法附在下面 */
function referenceReport(results: RefResult[], counts: Record<Verdict, number>): string {
  const head = VERDICTS.filter((v) => counts[v]).map((v) => `${VERDICT_META[v].label} ${counts[v]}`).join("，");
  const lines = [`共 ${results.length} 条：${head}。结论来自 Crossref / doi.org / OpenAlex（中文期刊论文另查知网、维普、期刊官网的原文页）的逐字段比对；查不到不等于编造。`
    + (counts.near_match ? "相近候选只是找到了相近的记录、未能确认是同一篇，不算信息有误，需要人工核对。" : "")];
  for (const r of results) {
    const label = VERDICT_META[r.verdict].label;
    lines.push("", `[${r.index}] ${r.summary.startsWith(label) ? r.summary : `${label}：${r.summary}`}`);
    for (const issue of r.issues) lines.push(`  - 问题：${issue}`);
    if (r.match?.doi) lines.push(`  - 数据库 DOI：${r.match.doi}`);
    if (r.suggestion) lines.push(`  - ${r.matchStatus === "candidate" ? "相近候选（未确认同一篇）" : "按数据库记录生成的规范写法"}：${r.suggestion}`);
  }
  return lines.join("\n");
}

/** 参考文献核验的进程内限流与并发上限（网络入口跨请求共用，防止批量并发耗尽上游额度） */
export function createVerifyLimits(maxConcurrent = 3, perMinutePerIp = 6) {
  const perIp = new WindowLimit(60_000, perMinutePerIp);
  let active = 0;
  return {
    allowRequest(ip: string): boolean {
      return perIp.take(ip);
    },
    reserve(): { error?: string; release?: () => void } {
      if (active >= maxConcurrent) return { error: `同时进行的参考文献核验已达上限（${maxConcurrent} 项），请稍后再试。` };
      active++;
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          active--;
        },
      };
    },
  };
}

export interface ServerOptions {
  /** 单次核验最多发起几次 OpenAlex 题名检索（无 key 时每天额度有限） */
  openalexBudget?: number;
  /** 论断核查的模型额度。网络入口每个请求新建一个服务实例，要传进程内共用的一份，否则每次都重新计数 */
  claimLimits?: ReturnType<typeof createClaimLimits>;
  /** 参考文献核验的并发与频率限制。网络入口跨请求共用 */
  verifyLimits?: ReturnType<typeof createVerifyLimits>;
  /** 调用方标识（网络入口传访客 IP）：有它时按每个调用方每分钟 6 次限次 */
  clientKey?: string;
  /** 外部请求的取消/超时信号（如 HTTP 断连或 hosted deadline），与 MCP 自身的 extra.signal 合并 */
  signal?: AbortSignal;
  /** 整个请求的时限（毫秒时间戳），传递给中文期刊联网核查收尾用 */
  deadline?: number;
}

export function createCiteCheckupServer(options: ServerOptions = {}): McpServer {
  // 0.2.0：结论新增 near_match（只找到相近候选，不算信息有误）
  // 两个工具最多接收 4 个字符串字段；先限制整个 arguments 的键/数组元素数量，再进入 Zod 校验。
  // SDK 1.32.0 默认不启用此保护，必须显式设置；HTTP 与 stdio 共用，长引文仍按字符串长度单独限额。
  const server = new McpServer({ name: "cite-checkup", version: "0.2.0" }, { maxToolInputElements: 16 });
  // 论断核查要调用模型，和网页接口一样限次，防止客户端模型反复调用
  const claimLimits = options.claimLimits ?? createClaimLimits();
  const verifyLimits = options.verifyLimits;
  const combineSignal = (extraSignal: AbortSignal) =>
    options.signal ? AbortSignal.any([extraSignal, options.signal]) : extraSignal;

  server.registerTool("verify_references", {
    title: "核验参考文献",
    description:
      "Check a bibliographic reference list against Crossref, doi.org and OpenAlex. For each entry it returns a rule-based verdict " +
      "(verified, mismatch, near_match, not_found, retracted, concern, unverifiable, error), the problems found, the matched database record " +
      "and a citation generated only from that record. Verdicts come from database lookups and field-by-field comparison, never from " +
      "a language model. 'mismatch' means the same work was confirmed but some fields are wrong, or the cited DOI is unregistered or points " +
      "to another work. 'near_match' means only a similar record was found and it could not be confirmed as the same work: it is not a " +
      "confirmed error, and its citation must not replace the original until a person has checked it. 'not_found' or 'unverifiable' is " +
      "not proof of fabrication (books, theses, web pages and Chinese journals are poorly covered). When a DeepSeek key is configured, Chinese " +
      "journal articles that Crossref does not confirm are also looked up with the DeepSeek search API (a search engine, not a language model) " +
      "on CNKI, Wanfang, CQVIP and the journal's own site; authors and volume/issue are read from those pages and judged by the same rules. " +
      `Accepts GB/T 7714, APA, IEEE and similar styles, at most ${MAX_CHECK_REFS} entries. Summaries are in Simplified Chinese.`,
    inputSchema: {
      references: z.string().min(1).max(MAX_CHECK_CHARS)
        .describe("The reference list: one entry per line, or numbered like [1] ... [2] ... or 1. ... 2. ..."),
    },
    outputSchema: {
      total: z.number().int(),
      counts: z.record(z.string(), z.number().int()),
      results: z.array(referenceResult),
    },
    annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  }, async ({ references }, extra) => {
    const refs = parseReferenceList(references);
    if (!refs.length) return failure("没有识别到参考文献条目，请每条一行，或用 [1]、1. 这类序号分隔。");
    if (refs.length > MAX_CHECK_REFS) return failure(`单次最多核验 ${MAX_CHECK_REFS} 条，当前识别到 ${refs.length} 条。`);
    if (verifyLimits && options.clientKey !== undefined && !verifyLimits.allowRequest(options.clientKey)) {
      return failure("参考文献核验请求过于频繁（每分钟最多 6 次），请稍后再试。");
    }
    const verifySlot = verifyLimits?.reserve();
    if (verifySlot?.error) return failure(verifySlot.error);
    const signal = combineSignal(extra.signal);
    const results: RefResult[] = [];
    const progressToken = extra._meta?.progressToken;
    try {
      await verifyAll(refs, (result) => {
        results.push(result);
        if (progressToken !== undefined) {
          void extra.sendNotification({
            method: "notifications/progress",
            params: { progressToken, progress: results.length, total: refs.length, message: `[${result.index}] ${result.summary}` },
          }).catch(() => {});
        }
      }, { concurrency: 3, openalexBudget: options.openalexBudget ?? 20, signal, deadline: options.deadline });
      signal.throwIfAborted();
      results.sort((a, b) => a.index - b.index);
      const counts = Object.fromEntries(VERDICTS.map((v) => [v, results.filter((r) => r.verdict === v).length])) as Record<Verdict, number>;
      return {
        content: [{ type: "text", text: referenceReport(results, counts) }],
        structuredContent: { total: results.length, counts, results: results.map(compactResult) },
      };
    } finally {
      verifySlot?.release?.();
    }
  });

  server.registerTool("check_claim", {
    title: "核查论断证据",
    description:
      "Assess whether ONE claim from a manuscript is supported by ONE specific source: a DOI, or source text you provide. For a DOI " +
      "it reads the open-access full text from Europe PMC, PMC Open Access, PLOS (JATS), or arXiv when available, otherwise the Crossref/OpenAlex abstract; " +
      "source.scope in the result says which was used. Short material is searched with BM25; long material with BM25 plus " +
      "model-expanded Chinese/English query terms plus local multilingual embedding recall (when the embedding model is installed), " +
      "merged by reciprocal rank fusion and reranked by the model to 6 passages. " +
      "The configured language model then returns supported, partially_supported, contradicted or insufficient_evidence, and every quotation is verified " +
      "verbatim against the retrieved passages. Only the retrieved passages are judged, not the whole paper; it does not establish " +
      "scientific truth. Optional calculation.citationNumbers refer to one-based positions in citations. " +
      "Arithmetic does not establish common scope. Provide exactly one of doi or evidence_text. The explanation is in Simplified Chinese.",
    inputSchema: {
      claim: z.string().min(1).max(MAX_CLAIM_CHARS).describe("One claim sentence from the manuscript."),
      doi: z.string().max(2_048).optional().describe("DOI or doi.org link of the cited work; its open-access full text is used when available, otherwise its abstract."),
      evidence_text: z.string().max(MAX_EVIDENCE_CHARS).optional().describe("Source text to check against, instead of a DOI."),
      evidence_label: z.string().max(200).optional().describe("Optional short name of the provided source text."),
    },
    outputSchema: {
      status: z.enum(["complete", "incomplete"]),
      verdict: z.enum(["supported", "partially_supported", "contradicted", "insufficient_evidence"]).nullable(),
      explanation: z.string(),
      citations: z.array(z.object({ quote: z.string(), start: z.number().int(), end: z.number().int() })),
      calculation: z.object({
        kind: z.enum(["equivalent_ratio", "percentage_points", "overlap"]),
        formula: z.string(), citationNumbers: z.array(z.number().int().positive()), caveat: z.string(),
      }).optional(),
      coverage: z.object({ retrievedChunks: z.number().int(), totalChunks: z.number().int() }),
      source: z.object({ kind: z.string(), label: z.string(), title: z.string().optional(), doi: z.string().optional(), scope: z.string() }).nullable(),
      warnings: z.array(z.string()),
      model: z.string().nullable(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ claim, doi, evidence_text, evidence_label }, extra) => {
    // 先校验参数再扣限额，防止无效输入或未配置 AI 消耗进程每小时配额
    let input: ClaimInput;
    try {
      input = validateClaimInput({
        claim,
        ...(doi !== undefined ? { doi } : {}),
        ...(evidence_text !== undefined ? { evidenceText: evidence_text } : {}),
        ...(evidence_label ? { evidenceLabel: evidence_label } : {}),
      });
    } catch (error) {
      if (error instanceof ClaimRequestError) return failure(error.message);
      throw error;
    }
    if (options.clientKey !== undefined && !claimLimits.allowRequest(options.clientKey)) return failure("论断核查请求过于频繁（每分钟最多 6 次），请稍后再试。");
    let release: (() => void) | undefined;
    if (getClaimStatus().available) {
      const slot = claimLimits.reserve(input.claim.length + 7_200);
      if (slot.error) return failure(slot.error);
      release = slot.release;
    }
    const signal = combineSignal(extra.signal);
    const progressToken = extra._meta?.progressToken;
    let progressStep = 0;
    const onProgress = progressToken === undefined
      ? undefined
      : (event: ClaimProgressEvent) => {
          progressStep++;
          const message = event.detail ? `${event.label}：${event.detail}` : event.label;
          void extra.sendNotification({
            method: "notifications/progress",
            params: { progressToken, progress: progressStep, message },
          }).catch(() => {});
        };
    try {
      const result = await checkClaim(input, { signal, onProgress });
      const calculation = calculationFor(input, result);
      const structured = {
        status: result.status, verdict: result.verdict, explanation: result.explanation,
        coverage: { retrievedChunks: result.coverage.retrievedChunks, totalChunks: result.coverage.totalChunks },
        ...(calculation && { calculation }),
        citations: result.citations.map(({ quote, start, end }) => ({ quote, start, end })),
        source: result.source ? { kind: result.source.kind, label: result.source.label, title: result.source.title, doi: result.source.doi, scope: result.source.scope } : null,
        warnings: result.warnings, model: result.model,
      };
      if (result.status !== "complete") {
        return { isError: true, content: [{ type: "text", text: result.explanation || "论断证据核查未完成。" }], structuredContent: structured };
      }
      const quotes = result.citations.map((c, i) => `  ${i + 1}. “${c.quote}”`);
      const math = calculation ? ["复算 · " + calculation.formula + "（引句 " + calculation.citationNumbers.join("、") + "）", calculation.caveat] : [];
      const text = [`判断：${result.verdict}`, result.explanation, ...(quotes.length ? ["原文引句：", ...quotes] : []), ...math,
        `范围：${result.source?.label ?? ""}，已核查 ${result.coverage.retrievedChunks}/${result.coverage.totalChunks} 个片段`,
        ...result.warnings.map((w) => `注意：${w}`)].join("\n");
      return { content: [{ type: "text", text }], structuredContent: structured };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ClaimRequestError) return failure(error.message);
      throw error;
    } finally {
      release?.();
    }
  });

  return server;
}
