// 把本项目生成的报告 Markdown 转成可以直接双击打开、打印成 PDF 的网页（可用性走查：老师多半不会打开 .md）。
// 只处理报告里用到的写法：#/##/### 标题、"- " 列表和普通段落；特殊字符在生成 Markdown 时已用反斜杠转义。

const unescapeMarkdown = (s: string) => s.replace(/\\([\\`*_{}[\]<>#|])/g, "$1");
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** 行内文字：先还原 Markdown 转义，再做 HTML 转义，最后把网址做成链接 */
function inline(text: string): string {
  // 报告生成器的字段标题使用加粗；用户提供的文字在生成 Markdown 时已转义。
  const label = /^\*\*([^*\n]+)\*\*/.exec(text);
  const rest = unescapeMarkdown(label ? text.slice(label[0].length) : text);
  const linked: string[] = [];
  let pos = 0;
  for (const m of rest.matchAll(/https?:\/\/[^\s<>"'，；。、）]+/g)) {
    let url = m[0];
    let opens = 0;
    for (let i = 0; i < url.length; i++) {
      const ch = url[i];
      if (ch === "(") opens++;
      if (ch === ")") {
        if (opens === 0) { url = url.slice(0, i); break; }
        opens--;
      }
    }
    const escaped = escapeHtml(url);
    linked.push(escapeHtml(rest.slice(pos, m.index)), `<a href="${escaped}">${escaped}</a>`);
    pos = m.index + url.length;
  }
  linked.push(escapeHtml(rest.slice(pos)));
  return (label ? `<strong>${escapeHtml(unescapeMarkdown(label[1]))}</strong>` : "") + linked.join("");
}

const STYLE = `
:root { color-scheme: light; }
body { margin: 0; background: #f2ecdf; color: #252822; font: 15px/1.75 "Songti SC", "Noto Serif SC", "Source Han Serif SC", SimSun, serif; }
main { max-width: 820px; margin: 24px auto; background: #fbf8f1; padding: 36px 48px; box-shadow: 0 2px 16px rgba(0,0,0,.06); overflow-wrap:anywhere; }
h1 { font-size: 26px; margin: 0 0 12px; color: #943e32; }
h2 { font-size: 18px; margin: 28px 0 8px; padding-top: 14px; border-top: 1px dashed #d8d3c4; }
h3 { font-size: 15px; margin: 18px 0 6px; }
p { margin: 6px 0; }
blockquote { margin: 8px 0; padding-left: 12px; border-left: 3px solid #b79482; }
ul { margin: 6px 0; padding-left: 1.4em; }
li { margin: 3px 0; }
a { color: #943e32; word-break: break-all; }
.tip { font-size: 13px; color: #6d6458; margin-bottom: 18px; }
nav { display:flex; gap:8px; flex-wrap:wrap; margin:16px 0; }
nav a { display:flex; align-items:center; background:#fffdf8; border:1px solid #d8d3c4; border-radius:6px; text-decoration:none; padding:6px 12px; min-height:28px; font-size:14px; }
nav a:focus-visible,nav a:hover { outline:2px solid #943e32; }
.calculation { padding:12px 16px; border-left:3px solid #28624d; color:#204f41; background:#edf2e9; margin:12px 0; }
.quote { background:#f5f0e6; padding:10px 14px; margin-block:8px; }
h2[id],h3[id] { scroll-margin-top:14px; }
:target { color:#943e32; text-decoration:underline; text-underline-offset:.35em; }
@media screen and (max-width:600px) {
  main { margin:0; padding:22px 18px; } h1 { font-size:23px; } h2 { margin-top:22px; }
  ul { padding-left:1em; } .tip { margin-bottom:12px; }
}
@media print {
  body { background: #fff; }
  main { margin: 0; max-width: none; box-shadow: none; padding: 0; }
  .tip,nav { display: none; }
  .calculation,.quote { break-inside:avoid; }
  h2, h3 { break-after: avoid; }
}
@page { margin: 16mm; }
`;

export function reportHtml(markdown: string, title: string): string {
  const out: string[] = [];
  const sections: string[] = [];
  const claim = /^# (?:正文论断(?:修订对照|核查)报告|双来源对读核查单)\r?\n/.test(markdown);
  let group = "";
  let inQuotes = false;
  let inList = false;
  const closeList = () => {
    if (inList) out.push("</ul>");
    inList = false;
  };
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.trim()) {
      closeList();
      continue;
    }
    const heading = line.match(/^(#{1,3}) (.*)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      let id = "";
      if (claim) {
        const name = heading[2];
        const source = /^(来源 [AB](?: 修订)?|初检|最新复核) · /u.exec(name);
        if (source && level === 2) group = source[1];
        inQuotes = name === "判断引用的原文";
        if (inQuotes || level === 2 && name !== "召回证据") {
          const label = inQuotes ? (group ? group + " · " : "") + "引句" : name;
          id = ` id="report-${sections.length + 1}"`;
          sections.push(`<a href="#report-${sections.length + 1}">${escapeHtml(unescapeMarkdown(label))}</a>`);
        }
      }
      out.push(`<h${level}${id}>${inline(heading[2])}</h${level}>`);
    } else if (line.startsWith("> ")) {
      closeList();
      out.push(`<blockquote>${inline(line.slice(2))}</blockquote>`);
    } else if (line.startsWith("- ")) {
      if (!inList) out.push("<ul>");
      inList = true;
      out.push(`<li${inQuotes ? ' class="quote"' : ""}>${inline(line.slice(2))}</li>`);
    } else {
      closeList();
      const math = claim && /^(?:交集|比例)复算 · /u.test(line);
      out.push(`<p${math ? ' class="calculation"' : ""}>${inline(line)}</p>`);
    }
  }
  closeList();
  if (sections.length > 1) out.splice(1, 0, `<nav aria-label="跳转至报告章节">${sections.join("")}</nav>`);
  return [
    "<!doctype html>",
    '<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>`,
    '<p class="tip">按 Ctrl+P（Mac 为 ⌘+P）可打印或另存为 PDF。</p>',
    ...out,
    "</main></body></html>",
  ].join("\n");
}

/** 本地时间“2026-10-19 20:55（UTC+8）”，用于报告里的生成时间；ISO 的 UTC 时间老师看不懂 */
export function localTime(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const offset = -d.getTimezoneOffset();
  const zone = `UTC${offset >= 0 ? "+" : "-"}${Math.floor(Math.abs(offset) / 60)}${Math.abs(offset) % 60 ? `:${pad(Math.abs(offset) % 60)}` : ""}`;
  return `${localDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}（${zone}）`;
}

/** 本地日期 YYYY-MM-DD，用于文件名；toISOString 是 UTC，北京时间 0–8 点会差一天 */
export function localDate(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 在浏览器里把文本存成文件 */
export function saveFile(content: string, type: string, filename: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
