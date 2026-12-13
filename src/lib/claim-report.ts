import type { ClaimResult, ClaimVerdict } from "./claims/types";
import { localTime } from "./report-html";

export const CLAIM_LABELS: Record<ClaimVerdict, string> = {
  supported: "证据支持",
  partially_supported: "部分支持",
  contradicted: "与证据矛盾",
  insufficient_evidence: "证据不足",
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
  const method = { "hybrid-v2": "混合检索（词面 + 向量语义 + 模型扩展检索词 + 模型重排）", "hybrid-v1": "混合检索（词面 + 模型扩展检索词 + 模型重排）", "bm25-en-zh-v1": "词面检索", "all-chunks": "材料较短，全部片段参与判断" }[result.coverage.method];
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
