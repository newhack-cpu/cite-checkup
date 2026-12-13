import type { Verdict } from "@/lib/verify/types";

export type Filter = "all" | "attention" | Verdict;

/** 需要处理：确认有问题的条目。相近候选没有确认哪里写错，不算在内，单独提示人工核对 */
export const ATTENTION_VERDICTS: Verdict[] = ["not_found", "retracted", "concern", "mismatch"];

/** 每次批量追查最多几条：接口限制每个访客每分钟 6 次 AI 检索 */
export const AGENT_BATCH_SIZE = 6;
