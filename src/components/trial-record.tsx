import { useState } from "react";
import { saveFile } from "@/lib/report-html";
import { trialRecord, type TrialCounts } from "@/lib/trial-record";

const field = "block mt-1 min-w-0 w-full rounded-lg border border-rule bg-card px-3 py-2 text-sm text-ink focus-visible:outline-seal";

export function TrialRecord(counts: TrialCounts) {
  const [error, setError] = useState(false);
  const { total, flagged, elapsedMs } = counts;
  return (
    <details className="mt-4 border-t border-hair pt-3 text-[13px] leading-6 text-ink-soft print:hidden">
      <summary className="cursor-pointer font-medium text-seal">记录本次试用效果 · 仅保存到本机</summary>
      <form className="mt-3 space-y-3" onSubmit={event => {
        event.preventDefault();
        const csv = trialRecord(counts, new FormData(event.currentTarget));
        setError(!csv);
        if (csv) saveFile(csv, "text/csv;charset=utf-8", "引用体检-试用记录.csv");
      }}>
        <p>本批 {total} 条 · 标出 {flagged} 条需要处理 · 书目核验用时 {(elapsedMs / 1000).toFixed(1)} 秒。用时不含后续 AI 补查。请逐条核对后填写，无法确认的条目不计入真问题。</p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label>试用身份<select name="role" className={field} required defaultValue="">
            <option value="" disabled>请选择</option><option>教师</option><option>学生</option>
          </select></label>
          <label>确认有问题的条数<input name="confirmed" className={field} type="number" min={0} max={flagged} required placeholder={`0 至 ${flagged}`} /></label>
          {total >= 5 && <label>手工查五条用时（分钟，选填）<input name="manual" className={field} type="number" min="0.01" max="1440" step="0.01" placeholder="未计时请留空" /></label>}
          <label>以后还愿意使用吗<select className={field} name="again" required defaultValue="">
            <option value="" disabled>请选择</option>{["不愿意", "较不愿意", "不确定", "比较愿意", "很愿意"].map((label, i) =>
              <option key={label} value={i + 1}>{i + 1} · {label}</option>)}
          </select></label>
        </div>
        <label className="flex items-start gap-2"><input type="checkbox" name="original" value="yes" required className="mt-1.5" />我使用了自己的材料，已核对结果，本次未使用演示样本。</label>
        <div className="flex flex-wrap items-center gap-3">
          <button className="rounded-full border border-rule bg-card px-4 py-1.5 font-semibold text-seal hover:border-seal" type="submit">下载试用记录 CSV</button>
          <span>只保存上述统计和评价，不含姓名、原文或 DOI。由你决定是否分享。</span>
        </div>
        {error && <p role="alert" className="text-seal">请核对条数、用时和试用信息后重试。</p>}
      </form>
    </details>
  );
}
