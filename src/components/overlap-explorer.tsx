import { useState } from "react";
import { overlapExamples, type Comparison } from "@/lib/claims/overlap";
import type { countNote } from "@/lib/claims/count-proof";

type Count = NonNullable<ReturnType<typeof countNote>>;
const operations = { gte: "至少", gt: "多于", eq: "恰好", lt: "少于", lte: "至多" };
const fields = [
  ["both", "两组都有", "bg-jade"],
  ["leftOnly", "仅第一组", "bg-amber"],
  ["rightOnly", "仅第二组", "bg-slate"],
  ["neither", "两组都无", "bg-ink-faint/35"],
] as const;

export function OverlapExplorer({ count }: { count: Count }) {
  const [op, setOp] = useState(count.comparison);
  const [raw, setRaw] = useState(String(count.target));
  const { total, left, right } = count.witness;
  const examples = /^(?:0|[1-9]\d{0,9})$/.test(raw)
    ? overlapExamples(total.value, left.value, right.value, op, Number(raw)) : null;
  const changed = op !== count.comparison || raw !== String(count.target);
  const options = examples && [
    [examples.satisfying, "满足条件"],
    [examples.violating, "不满足条件"],
  ] as const;
  const verdict = !examples ? "请输入 0 到 10 亿之间的整数。" :
    !examples.satisfying ? "不可能成立，所有分布都不满足。" :
    !examples.violating ? "一定成立，所有分布都满足。" : "两种分布都可能，仅凭总数无法确定。";

  return (
    <details className="mt-3 border-t border-jade/20 pt-2">
      <summary className="cursor-pointer py-1 font-semibold text-jade underline-offset-4 hover:underline focus-visible:outline-2">
        看看数字怎么分，换个条件试算
      </summary>
      <p className="mt-1 text-[13px]">
        固定总体 {total.value}、第一组 {left.value}、第二组 {right.value}。下方按这三个数构造可能的分布，实际分布需对照原始记录。
      </p>
      <div className="my-2 flex flex-wrap items-center gap-2">
        <span>两组共有</span>
        <select aria-label="试算比较方式" value={op} onChange={e => setOp(e.target.value as Comparison)}
          className="h-10 rounded-lg border border-hair bg-paper px-2 text-ink focus-visible:outline-2 focus-visible:outline-jade">
          {Object.entries(operations).map(([value, name]) => <option value={value} key={value}>{name}</option>)}
        </select>
        <input aria-label="试算数量" type="text" inputMode="numeric" autoComplete="off" maxLength={11}
          className="h-10 w-32 rounded-lg border border-hair bg-paper px-2 font-mono text-base text-ink focus-visible:outline-2 focus-visible:outline-jade"
          value={raw} onChange={e => setRaw(e.target.value)} aria-invalid={!examples} />
        <button type="button" className="min-h-10 px-1 text-jade underline underline-offset-4 disabled:text-ink-faint disabled:no-underline"
          disabled={!changed} onClick={() => { setOp(count.comparison); setRaw(String(count.target)); }}>还原原论断</button>
      </div>
      <p role="status" aria-atomic="true" className="font-medium text-ink">{verdict}</p>
      {options?.map(([row, name]) => row && (
        <div key={name} className="mt-3 rounded-lg border border-hair bg-paper p-3">
          <p className="flex flex-wrap justify-between gap-1 text-[13px]">
            <strong className="text-ink">{name}的例子</strong>
            <span>两组共有 <b className="font-mono text-jade">{row.both}</b>，合计 {total.value}</span>
          </p>
          <div aria-hidden className="my-2 flex h-2 overflow-hidden rounded-full">
            {fields.map(([key, , color]) => <span key={key} className={color} style={{ width: (100 * row[key] / total.value) + "%" }} />)}
          </div>
          <dl className="grid grid-cols-2 gap-2 text-[13px] sm:grid-cols-4">
            {fields.map(([key, title, color]) => (
              <div key={key} className="flex flex-wrap items-center gap-x-1">
                <dt><span aria-hidden className={"mr-1 inline-block size-2 rounded-sm " + color} />{title}</dt>
                <dd className="break-all font-mono text-ink">{row[key]}</dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
      <p className="mt-2 text-[13px]">试算只在本页进行。核查结论和导出报告始终按原论断计算。</p>
    </details>
  );
}
