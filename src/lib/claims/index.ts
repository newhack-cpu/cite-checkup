// Server only. Client components import wire types from ./types instead.
import { checkContradictionScope, hybridRetrieve } from "./assist";
import { ClaimError } from "./errors";
import { withDeadline } from "./io";
import { missingPartReview } from "./judge";
import { getClaimStatus, judgeRetrievedEvidence } from "./model";
import { validateClaimInput } from "./request";
import { incompleteClaim } from "./result";
import { chunkEvidence, citedContext, MAX_RETRIEVED_CHUNKS, normalizeEvidence, retrieveEvidence, type SectionRange } from "./retrieval";
import { fetchDoiEvidence } from "./sources";
import type { ClaimInput, ClaimProgressEvent, ClaimResult, ClaimSource, EvidenceChunk } from "./types";

export { getClaimStatus } from "./model";

const COMMON_WARNINGS = [
  "本结果为 AI 对论断与召回文本关系的辅助判断；引句可定位不代表科学结论已获证实，需人工复核。",
  "仅检查本次指定来源，不覆盖跨文献系统检索；检索可能漏召回同义表达、跨语言内容和其他段落中的限制条件。",
];

export async function checkClaim(
  raw: ClaimInput,
  options: { signal?: AbortSignal; onProgress?: (event: ClaimProgressEvent) => void } = {},
): Promise<ClaimResult> {
  options.signal?.throwIfAborted();
  const emit = (event: ClaimProgressEvent) => options.onProgress?.(event);
  const input = validateClaimInput(raw);
  const result = incompleteClaim(input.claim);
  result.warnings.push(...COMMON_WARNINGS);
  try {
    const status = getClaimStatus();
    if (!status.available) throw new ClaimError("CONFIGURATION", `${status.provider} 尚未配置可用的密钥或地址，论断证据核查未完成`);
    return await withDeadline(async (signal) => {
      let source: ClaimSource;
      let sections: SectionRange[] | undefined;
      let text: string;
      const sourceStart = Date.now();
      if (input.doi) {
        emit({ stage: "source", status: "running", label: "获取文献原文", detail: `查询可用的开放全文（DOI: ${input.doi}）` });
        const evidence = await fetchDoiEvidence(input.doi, signal);
        source = evidence.source;
        text = evidence.text;
        sections = evidence.sections;
        result.warnings.push(...evidence.warnings, source.scope === "full_text"
          ? "DOI 模式读取了该文的开放获取全文，但只核查本次召回的片段；DOI 收录不等于同行评审或质量背书。"
          : "DOI 模式未找到开放获取全文，仅核查 Crossref / OpenAlex 提供的该篇文献摘要；摘要通常缺少完整方法、数据与限制。DOI 收录不等于同行评审或质量背书。",
        "本功能未独立完成撤稿状态核验；请配合参考文献体检与人工审阅使用。");
      } else {
        emit({ stage: "source", status: "running", label: "切分证据文本", detail: "规范化用户提供的原文并划分检索片段" });
        text = normalizeEvidence(input.evidenceText ?? "");
        source = { id: "source-1", kind: "user_provided", label: input.evidenceLabel || "用户提供的证据正文", retrievedAt: new Date().toISOString(), scope: "user_provided_text", totalChars: text.length };
        result.warnings.push("证据正文由用户提供，来源、真实性与完整性未经数据库核验；判断只对本次提供并召回的文字负责。");
      }
      signal.throwIfAborted();
      result.source = source;
      result.coverage.scope = source.scope;
      const allChunks = chunkEvidence(text, source.id);
      result.coverage.totalChunks = allChunks.length;
      if (!allChunks.length) throw new ClaimError("NO_EVIDENCE", "没有可用的证据正文，本次核查未完成");
      emit({
        stage: "source",
        status: "done",
        label: source.scope === "full_text" ? "已读取开放获取全文" : source.scope === "abstract" ? "已获取数据库摘要" : "证据分段完成",
        detail: `${source.label} · ${text.length.toLocaleString()} 字，切分为 ${allChunks.length} 个片段`,
        ms: Date.now() - sourceStart,
      });

      let chunks: EvidenceChunk[];
      const retrieveStart = Date.now();
      if (allChunks.length > MAX_RETRIEVED_CHUNKS) {
        // 长材料：BM25 + 跨语言查询扩展 + 本机向量召回，排名融合后由模型重排，取前 6 段
        emit({ stage: "retrieve", status: "running", label: "多路混合召回", detail: `并行执行 BM25 词面、本机向量语义与中英文扩展词召回（共 ${allChunks.length} 段）` });
        let rerankStart = 0;
        const hybrid = await hybridRetrieve(input.claim, allChunks, signal, {
          onRerankStart: (candidates) => {
            rerankStart = Date.now();
            emit({ stage: "retrieve", status: "done", label: "多路召回融合完成", detail: `RRF 融合筛出 ${candidates} 个候选片段`, ms: rerankStart - retrieveStart });
            emit({ stage: "rerank", status: "running", label: "模型相关性重排", detail: `对 ${candidates} 个候选片段逐段打分，精选前 ${MAX_RETRIEVED_CHUNKS} 段` });
          },
        });
        chunks = hybrid.chunks;
        result.coverage.method = hybrid.method;
        if (hybrid.expansion?.length) result.coverage.expansion = hybrid.expansion;
        if (hybrid.embedding) result.coverage.embedding = hybrid.embedding;
        result.warnings.push(...hybrid.warnings);
        const legs = ["BM25", ...(hybrid.embedding ? [`本机向量 ${hybrid.embedding}`] : []), ...(hybrid.expansion?.length ? [`扩展词 ${hybrid.expansion.length} 个`] : [])].join(" + ");
        const rerankFailed = hybrid.warnings.some((w) => w.includes("模型重排未完成"));
        if (rerankStart) {
          emit({
            stage: "rerank",
            status: "done",
            label: rerankFailed ? "重排未完成，沿用融合排序" : "重排完成",
            detail: `${legs} → 保留前 ${chunks.length} 段`,
            ms: Date.now() - rerankStart,
          });
        } else {
          emit({ stage: "retrieve", status: "done", label: "混合召回完成", detail: `${legs} → 保留 ${chunks.length} 段`, ms: Date.now() - retrieveStart });
        }
      } else {
        emit({ stage: "retrieve", status: "running", label: "定位相关片段", detail: `材料较短（${allChunks.length} 段），直接匹配或整段参与核查` });
        chunks = retrieveEvidence(input.claim, allChunks);
        // A bounded short document can be fully recalled without lexical matches.
        // This supports translated claims and avoids treating English/Chinese mismatch as a finding.
        if (!chunks.length) {
          chunks = allChunks;
          result.coverage.method = "all-chunks";
          result.warnings.push("未找到词面匹配；所给材料较短，已将全部片段召回交由模型判断，可能包含跨语言或无关内容。");
        }
        emit({ stage: "retrieve", status: "done", label: "片段准备完成", detail: `召回 ${chunks.length} / ${allChunks.length} 段`, ms: Date.now() - retrieveStart });
      }
      result.chunks = chunks;
      result.coverage.retrievedChunks = chunks.length;
      result.coverage.retrievedChars = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
      if (!chunks.length) {
        return { ...result, status: "complete", verdict: "insufficient_evidence", explanation: "本次本地检索未召回与论断词面匹配的片段，无法建立支持或矛盾关系。此结果仅说明检索证据不足；可使用与原文相同语言或补充关键词后重试。未调用模型。" };
      }

      const judgeStart = Date.now();
      emit({ stage: "judge", status: "running", label: "论断核查与引句校验", detail: "模型输出结构化判断，服务端逐字核验原文引句位置" });
      let countAudited = false;
      let judgment = await judgeRetrievedEvidence(input.claim, source, chunks, signal, "initial", input.citationContext,
        () => { countAudited = true; });
      signal.throwIfAborted();
      emit({ stage: "judge", status: "done", label: "初判与引句定位完成", detail: `已核验 ${judgment.citations.length} 条逐字原文引句`, ms: Date.now() - judgeStart });

      const missing = missingPartReview(input.claim, judgment);
      if (judgment.verdict === "partially_supported" || missing) {
        const verifyStart = Date.now();
        emit({ stage: "verify", status: "running", label: "分句逐项复核", detail: "拆解论断中的独立陈述，逐项核对原文是否有据" });
        result.warnings.push(missing ? "初判为“证据不足”，已逐项核对论断中分别陈述的事实、结果或研究步骤。" : "初判为“部分支持”，已触发逐项复核。");
        judgment = await judgeRetrievedEvidence(input.claim, source, chunks, signal, missing ?? "review_partial", input.citationContext);
        signal.throwIfAborted();
        emit({ stage: "verify", status: "done", label: "逐项复核完成", ms: Date.now() - verifyStart });
      }
      if (countAudited) {
        emit({ stage: "verify", status: "done", label: "计数条件与范围复核完成", detail: "两次提取的计数口径和数字一致，程序已复算" });
        result.warnings.push("分组、时段和数字经两次模型提取核对，程序根据引句复算。仍需确认总体、统计单位与适用条件。");
      } else if (judgment.verdict === "contradicted") {
        // 总体或其他范围的结果不能否定限定范围的论断（摘要里 GPT-4 总体 18% 不能否定“书籍章节七成”）：引句没覆盖论断的限定词时改判证据不足
        const scopeStart = Date.now();
        emit({ stage: "verify", status: "running", label: "矛盾范围复核", detail: "核对引句与论断是否指向同一研究对象、样本范围与条件" });
        const cited = chunks.filter((chunk) => judgment.citations.some((citation) => citation.chunkId === chunk.id)).map((chunk) => citedContext(chunk, judgment.citations, sections));
        const sameDoiSource = input.doi && source.doi === input.doi ? source : undefined;
        const scope = await checkContradictionScope(input.claim, judgment.citations.map((citation) => citation.quote), cited, signal, sameDoiSource);
        signal.throwIfAborted();
        emit({
          stage: "verify",
          status: "done",
          label: scope ? "范围复核完成" : "范围复核未完成",
          detail: scope ? (scope.sameScope ? "确认同范围冲突" : "范围不一致，谨慎改判证据不足") : "复核未完成，保留初判并提示复核",
          ms: Date.now() - scopeStart,
        });
        if (!scope) {
          result.warnings.push("“与证据矛盾”的范围复核未完成：请人工确认引句和论断说的是同一对象、同一条件和时间。");
        } else if (!scope.sameScope) {
          const named = scope.missing.map((qualifier) => `“${qualifier}”`).join("、");
          const initial = judgment.explanation.length > 300 ? `${judgment.explanation.slice(0, 300)}…` : judgment.explanation;
          if (scope.reason === "no_counterexample") {
            return { ...result, ...judgment, overlap: undefined, status: "complete", verdict: "insufficient_evidence",
              explanation: `对于论断中的${named}，引句没有给出既满足论断条件又与该说法相反的具体情形。现有证据不足以据此否定该说法。`,
              warnings: [...result.warnings, `模型初判为“与证据矛盾”，范围复核未找到符合条件的反例，已改判为“证据不足”。初判理由：${initial}`] };
          }
          return { ...result, ...judgment, overlap: undefined, status: "complete", verdict: "insufficient_evidence",
            explanation: `引句给出的是更大范围或其他条件下的结果，没有单独报告论断限定的${named}；这样的数据不能直接否定论断，现有证据不足以判断。要下结论，需要原文中关于${named}的数据。`,
            warnings: [...result.warnings, `模型初判为“与证据矛盾”，范围复核发现引句没有单独报告${named}，已改判为“证据不足”。初判理由：${initial}`] };
        }
      }
      return { ...result, ...judgment, status: "complete" };
    }, options.signal, 85_000);
  } catch (error) {
    if (options.signal?.aborted) throw new DOMException("证据核查已取消", "AbortError");
    const safe = error instanceof ClaimError ? error : new ClaimError("MODEL_UNAVAILABLE", "证据核查发生错误，本次核查未完成，请稍后重试");
    return { ...result, status: "incomplete", verdict: null, citations: [], explanation: safe.message, errorCode: safe.code, model: null };
  }
}
