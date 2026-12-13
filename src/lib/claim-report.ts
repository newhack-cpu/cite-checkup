import type { ClaimResult, ClaimVerdict } from "./claims/types";
import { localTime } from "./report-html";
import { revisionMatches, type PairRevision } from "./comparison-revision";
import { comparisonSummary, type ComparedSource } from "./claims/comparison";
import { ratioGap, ratioNote } from "./claims/ratio-note";
import { countNote } from "./claims/count-proof";
import { overlapExamples } from "./claims/overlap";

export const CLAIM_LABELS: Record<ClaimVerdict, string> = {
  supported: "证据支持",
  partially_supported: "部分支持",
  contradicted: "与证据矛盾",
  insufficient_evidence: "证据不足",
};

export const METHOD_LABEL: Record<ClaimResult["coverage"]["method"], string> = {
  "hybrid-v2": "混合检索（含本地向量语义检索）",
  "hybrid-v1": "混合检索（词面检索与模型辅助）",
  "bm25-en-zh-v1": "词面检索",
  "all-chunks": "材料较短，全部片段参与判断",
};

const safe = (value: string) => value.replace(/\r?\n/g, " ").replace(/[\\`*_{}[\]<>#|]/g, "\\$&");

function judgmentLabel(result: ClaimResult): string {
  return result.status === "complete" && result.verdict ? CLAIM_LABELS[result.verdict] : "本次未形成判断";
}

export function claimScopeLabel(result: ClaimResult): string {
  if (result.source?.scope === "full_text") return "开放获取全文，只核查召回的片段";
  if (result.source?.scope === "abstract") return "数据库摘要，未核查全文";
  return result.source ? "用户提供的文本，未独立认证来源" : "尚未取得可用证据";
}

function assessmentLines(result: ClaimResult, section: string): string[] {
  const lines = [
    `核查状态：${result.status === "complete" ? "已完成" : "未完成"}`,
    `论断：${safe(result.claim)}`,
    `判断：${judgmentLabel(result)}`,
    `说明：${safe(result.explanation)}`, "",
    `来源：${safe(result.source?.label ?? "未取得证据")}`,
    `证据范围：${claimScopeLabel(result)}`,
  ];
  if (result.source?.doi) lines.push(`DOI：${safe(result.source.doi)}`);
  if (result.source?.scope === "abstract") lines.push("仅依据摘要。请对照原文中的方法、样本和分组数据复核。");
  if (result.source?.title) lines.push(`文献题名：${safe(result.source.title)}`);
  if (result.source?.authors?.length) lines.push(`来源署名（按原文顺序摘录）：${result.source.authors.map(safe).join("、")}`);
  if (result.source?.scope === "full_text" && result.source.url) lines.push(`全文地址：${safe(result.source.url)}`);
  const count = countNote(result);
  if (count) {
    lines.push("交集复算 · " + count.min + " – " + count.max);
    [count.witness.total, count.witness.left, count.witness.right].forEach((term, i) => {
      lines.push(["总体", "第一组", "第二组"][i] + " " + term.value + " · 引句 " + (count.indexes[i] + 1) + "「" + safe(term.quote) + "」");
    });
    lines.push("下界 " + count.lower, "上界 " + count.upper, count.conclusion + count.reminder);
    const { total, left, right } = count.witness;
    const examples = overlapExamples(total.value, left.value, right.value, count.comparison, count.target);
    if (examples) {
      lines.push("下列分布由汇总数构造，用于检验原论断。实际分布需对照原始记录。");
      for (const [label, row] of [["满足条件", examples.satisfying], ["不满足条件", examples.violating]] as const) {
        if (row) lines.push(label + "的例子 · 两组都有 " + row.both + "，仅第一组 " + row.leftOnly +
          "，仅第二组 " + row.rightOnly + "，两组都无 " + row.neither + "。");
      }
    }
  }
  const ratio = result.status === "complete" ? ratioNote(result.claim, result.citations) : undefined;
  const gap = ratioGap(result);
  if (gap) {
    lines.push("比例复算 · 论断 " + gap.claimPercent + "%，引句 " + (gap.citationIndex + 1) + "「" +
      safe(gap.evidenceExpression) + "」为 " + gap.evidencePercent + "%。" + gap.label + "。" + gap.reminder);
  }
  if (ratio && ratio.claimExpression !== ratio.evidenceExpression) {
    lines.push(`比例复算 · 论断「${safe(ratio.claimExpression)}」与引句 ${ratio.citationIndex + 1}「${safe(ratio.evidenceExpression)}」均可化为 ${ratio.reducedFraction}。${ratio.reminder}`);
  }
  const method = METHOD_LABEL[result.coverage.method];
  lines.push(`检索覆盖：${result.coverage.retrievedChunks} / ${result.coverage.totalChunks} 个片段，${result.coverage.retrievedChars} 字符${method ? `；${method}` : ""}`);
  if (result.coverage.embedding) lines.push(`向量召回：本机运行 ${safe(result.coverage.embedding)}，不调用外部接口`);
  if (result.coverage.expansion?.length) lines.push(`扩展检索词：${result.coverage.expansion.map(safe).join("、")}`);
  lines.push("");
  if (result.parts) {
    lines.push(`${section} 逐句证据对照`, "");
    for (const part of result.parts) {
      const refs = part.citationIndexes.map(i => `引句 ${i + 1}`).join("、");
      lines.push(`- ${CLAIM_LABELS[part.verdict]} · ${safe(result.claim.slice(part.start, part.end))}`,
        `  ${safe(part.reason)}（${refs || "暂无直接引句"}）`, "");
    }
  }
  for (const warning of result.warnings) lines.push(`- 边界提示：${safe(warning)}`);
  lines.push("", `${section} 判断引用的原文`, "");
  if (!result.citations.length) lines.push("无有效原文引句。证据不足或未完成均不代表论断错误。");
  for (const [i, citation] of result.citations.entries()) lines.push(`- 引句 ${i + 1} [${safe(citation.chunkId)}] ${safe(citation.quote)}（文本位置 ${citation.start + 1}–${citation.end}）`);
  lines.push("", `${section} 召回证据`, "");
  for (const chunk of result.chunks) lines.push(`### ${safe(chunk.id)} · 文本位置 ${chunk.start + 1}–${chunk.end}`, "", safe(chunk.text), "");
  return lines;
}

export function buildClaimReport(result: ClaimResult, revision?: ClaimResult): string {
  const lines = [revision ? "# 正文论断修订对照报告" : "# 正文论断核查报告", "", `生成时间：${localTime()}`, ""];
  if (revision) {
    lines.push(`初检（${judgmentLabel(result)}）：${safe(result.claim)}`,
      `最新复核（${judgmentLabel(revision)}）：${safe(revision.claim)}`, "",
      "## 初检 · 原论断", "", ...assessmentLines(result, "###"),
      "", "## 最新复核 · 修订论断", "", ...assessmentLines(revision, "###"));
  } else {
    lines.push(...assessmentLines(result, "##"));
  }
  lines.push("模型判断只针对本次提供和召回的证据，不替代对原始全文、研究方法与撤稿状态的人工复核。", "");
  return lines.join("\n");
}

export function buildComparisonReport(a: ComparedSource, b: ComparedSource, note: string, revision?: PairRevision): string {
  const summary = comparisonSummary(a, b);
  if (!summary) throw new Error("两份来源需对同一论断分别完成核查。");
  if (revision && !revisionMatches(a, b, revision)) throw new Error("修订结果与选定来源不一致，无法生成核查单。");
  const lines = ["# 双来源对读核查单", "", `生成时间：${localTime()}`, `论断：${safe(a.result.claim)}`,
    "", "## 两份来源如何回应这句话", "", summary.heading, summary.tip];
  for (const [i, side] of [a, b].entries()) {
    lines.push(`- 来源 ${i ? "B" : "A"} · ${judgmentLabel(side.result)} · ${claimScopeLabel(side.result)} · ${safe(side.result.source?.title || side.result.source?.label || "")}`);
  }
  for (const warning of summary.notes) lines.push(`- ${warning}`);
  if (revision) {
    const original = revision.side === "A" ? a : b;
    const revised = revision.source.result;
    lines.push("", "## 修订前后对照", "", `选定来源 ${revision.side}，修订句只按该份材料复核，另一份来源仍对应原句。`,
      `原句（${judgmentLabel(original.result)}） · ${safe(original.result.claim)}`,
      `修订句（${judgmentLabel(revised)}） · ${safe(revised.claim)}`,
      `初检范围 · ${claimScopeLabel(original.result)}`, `复核范围 · ${claimScopeLabel(revised)}`);
    if (original.input.doi) lines.push("同一 DOI 的可用版本或召回片段可能不同，请核对两次的证据范围。");
    if (original.prefiltered) lines.push("复核沿用初检时已提交的预筛文本。未重新从完整原文选段。");
  }
  if (note.trim()) lines.push("", "## 人工复核记录", "", `撰写者备注 · ${safe(note.trim())}`);
  for (const [i, side] of [a, b].entries()) {
    lines.push("", `## 来源 ${i ? "B" : "A"} · ${judgmentLabel(side.result)}`, "",
      ...assessmentLines(side.result, "###"));
  }
  if (revision) {
    lines.push("", `## 来源 ${revision.side} 修订 · ${judgmentLabel(revision.source.result)}`, "",
      ...assessmentLines(revision.source.result, "###"));
  }
  lines.push("", "两份材料分别核查，未合并为统一结论。请人工核实来源独立性、数据口径与版本。");
  return lines.join("\n");
}
