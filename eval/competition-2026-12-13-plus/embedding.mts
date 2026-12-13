/** Optional offline smoke test for scheduling and warm reuse. Uses the original
 * synthetic papers as workloads, never as labels or model answers. */
import { monitorEventLoopDelay } from "node:perf_hooks";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { embeddingStatus, rankByEmbedding, windowOrder } from "../../src/lib/claims/embedding";

const papers: { text: string }[] = JSON.parse(readFileSync(join(import.meta.dirname, "heldout.json"), "utf8"));
const chunks = Array.from({ length: 48 }, (_, i) => {
  const text = ("Document " + (i + 1) + " · " + papers[i % papers.length].text.repeat(8)).slice(0, 940);
  const start = i * 940;
  return { id: "c" + i, sourceId: "synthetic", text, start, end: start + text.length, score: 0 };
});
const delay = monitorEventLoopDelay({ resolution: 20 });
const totalWindows = windowOrder(chunks).length;
async function measure(budgeted: boolean) {
  const start = performance.now(), cpu = process.cpuUsage();
  delay.reset();
  let coverage = { seen: chunks.length, windows: totalWindows, totalWindows };
  const signal = AbortSignal.timeout(budgeted ? 25_000 : 180_000);
  const result = await rankByEmbedding("报名和实际参与人数", chunks, 6, signal, budgeted ? {
    budgetMs: 16_000,
    partial(seen, windows, total) {
      coverage = { seen, windows, totalWindows: total };
    },
  } : undefined);
  signal.throwIfAborted();
  const elapsedMs = Math.round(performance.now() - start);
  if (result?.length !== 6 || result.some(c => !Number.isFinite(c.score))) {
    throw new Error("本机向量召回不可用，请先安装并核验模型。");
  }
  const usage = process.cpuUsage(cpu);
  await new Promise<void>(resolve => setImmediate(resolve));
  return { ...coverage, elapsedMs, cpuMs: Math.round((usage.user + usage.system) / 1000),
    maxEventLoopDelayMs: Math.round(delay.max / 1e6), ids: result.map(c => c.id) };
}
delay.enable();
await new Promise(resolve => setTimeout(resolve, 30));
// In a fresh process --full measures an unrestricted diagnostic run. In the
// default mode, show the production cutoff separately from full cache reuse.
const onlineBudget = !process.argv.includes("--full");
const cold = await measure(onlineBudget);
const complete = cold.windows === totalWindows ? cold : await measure(false);
const warm = await measure(false);
delay.disable();
if (complete.ids.join() !== warm.ids.join()) throw new Error("完整计算与缓存复用的排序不同");
console.log(JSON.stringify({ chunks: chunks.length, onlineBudget, cold, complete, warm, model: embeddingStatus() }));
