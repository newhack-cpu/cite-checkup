"use client";

import { useEffect, useRef, useState } from "react";
import { IconCheck, IconCopy, IconSpark } from "./icons";
import { formatClientError } from "./network-error";

const PUBLIC_MCP_URL = "https://kgkvybu111111-cite-checkup.ms.show/api/mcp";
const DEFAULT_TEST_REF = "Hochreiter, S., & Schmidhuber, J. (1997). Long short-term memory. Neural Networks, 9(8), 1735–1780.";

interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
}

interface ProbeState {
  busy: "list" | "call" | null;
  ms?: number;
  requestJson?: string;
  responseJson?: string;
  tools?: McpToolInfo[];
  summaryText?: string;
  error?: string;
}

/**
 * 网页内置 MCP 开放接口 & 在线 JSON-RPC 实测抽屉：
 * 评审无需安装 Claude / Cursor 或打开终端，在浏览器中即可向本站 /api/mcp 发起真实的 MCP 协议调用。
 */
export function McpPlayground({ onClose }: { onClose: () => void }) {
  const [configTab, setConfigTab] = useState<"claude" | "cursor" | "stdio">("claude");
  const [copied, setCopied] = useState(false);
  const [testRef, setTestRef] = useState(DEFAULT_TEST_REF);
  const [probe, setProbe] = useState<ProbeState>({ busy: null });
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeButtonRef.current?.focus({ preventScroll: true });
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const originEndpoint = typeof window !== "undefined" ? `${window.location.origin}/api/mcp` : PUBLIC_MCP_URL;
  const snippet = configTab === "claude"
    ? `claude mcp add --transport http cite-checkup ${PUBLIC_MCP_URL}`
    : configTab === "cursor"
      ? JSON.stringify({ mcpServers: { "cite-checkup": { url: PUBLIC_MCP_URL } } }, null, 2)
      : JSON.stringify({ mcpServers: { "cite-checkup": { command: "pnpm", args: ["--silent", "--dir", "<项目绝对路径>", "mcp"] } } }, null, 2);

  async function copySnippet() {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* ignore */
    }
  }

  async function sendRpc(kind: "list" | "call", payload: Record<string, unknown>) {
    setProbe({ busy: kind, requestJson: JSON.stringify(payload, null, 2) });
    const started = Date.now();
    try {
      const res = await fetch("/api/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      const ms = Date.now() - started;
      let parsed: Record<string, unknown> | null = null;
      try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* non-json */ }

      if (!res.ok) {
        const errMsg = (parsed?.error as { message?: string } | undefined)?.message || `HTTP ${res.status}`;
        setProbe({ busy: null, ms, requestJson: JSON.stringify(payload, null, 2), responseJson: text, error: errMsg });
        return;
      }

      const result = parsed?.result as { tools?: McpToolInfo[]; content?: { text?: string }[] } | undefined;
      setProbe({
        busy: null,
        ms,
        requestJson: JSON.stringify(payload, null, 2),
        responseJson: parsed ? JSON.stringify(parsed, null, 2) : text,
        tools: Array.isArray(result?.tools) ? result.tools : undefined,
        summaryText: result?.content?.[0]?.text,
      });
    } catch (err) {
      setProbe({
        busy: null,
        ms: Date.now() - started,
        requestJson: JSON.stringify(payload, null, 2),
        error: formatClientError(err, "请求失败"),
      });
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="MCP 开放接口与在线协议实测"
      className="fixed inset-0 z-[95] flex justify-end bg-ink/40 backdrop-blur-[2px]"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="flex h-full w-full max-w-xl flex-col overflow-y-auto border-l border-rule bg-paper p-5 shadow-2xl sm:p-6">
        <div className="flex items-start justify-between gap-3 border-b border-rule pb-4">
          <div>
            <p className="font-mono text-[11.5px] uppercase tracking-wider text-seal">Model Context Protocol · Streamable HTTP</p>
            <h2 className="mt-1 font-serif text-[22px] font-bold text-ink">MCP 开放接口与在线实测</h2>
            <p className="mt-1 text-[13px] leading-6 text-ink-soft">
              把“引用体检”作为其他 AI 写作工具与 Agent 的确定性事实校验外脑。无需安装客户端，可直接在下方发一条真实的 MCP JSON-RPC 请求。
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="关闭 MCP 面板"
            className="shrink-0 rounded-full border border-rule bg-card px-3 py-1 text-[13px] text-ink-soft transition hover:border-seal/50 hover:text-seal focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal"
          >
            关闭
          </button>
        </div>

        {/* 在线协议实测区 */}
        <section className="mt-5 space-y-3 rounded-2xl border border-rule bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 font-serif text-[16px] font-bold text-ink">
              <IconSpark className="text-[15px] text-seal" />
              在线发送真实 MCP 请求
            </h3>
            <span className="max-w-full truncate font-mono text-[11px] text-ink-faint">{originEndpoint}</span>
          </div>

          <div>
            <label htmlFor="mcp-test-ref" className="mb-1 block text-[12px] font-medium text-ink-soft">
              测试引文（默认示例将期刊名 Neural Computation 故意改错为 Neural Networks）
            </label>
            <textarea
              id="mcp-test-ref"
              value={testRef}
              onChange={(e) => setTestRef(e.target.value)}
              rows={2}
              className="w-full resize-y rounded-xl border border-rule bg-paper/50 px-3 py-2 font-serif text-[13px] leading-6 text-ink outline-none focus:border-seal/50 focus-visible:ring-2 focus-visible:ring-seal/15"
            />
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!!probe.busy}
              onClick={() => void sendRpc("list", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })}
              className="inline-flex h-9 items-center gap-1.5 rounded-full border border-rule bg-paper px-3.5 text-[13px] font-medium text-ink transition hover:border-seal/50 hover:text-seal focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal disabled:opacity-50"
            >
              {probe.busy === "list" ? "查询中…" : "1. 列出工具（tools/list）"}
            </button>
            <button
              type="button"
              disabled={!!probe.busy || !testRef.trim()}
              onClick={() =>
                void sendRpc("call", {
                  jsonrpc: "2.0",
                  id: 2,
                  method: "tools/call",
                  params: { name: "verify_references", arguments: { references: testRef.trim() } },
                })
              }
              className="inline-flex h-9 items-center gap-1.5 rounded-full bg-seal px-4 text-[13px] font-semibold text-card transition hover:bg-seal-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal disabled:opacity-50"
            >
              {probe.busy === "call" ? "调用核验中…" : "2. 实测调用 verify_references"}
            </button>
          </div>

          {probe.error && (
            <p role="alert" className="rounded-xl border border-seal/30 bg-seal/5 px-3 py-2 text-[12.5px] text-seal">
              调用失败：{probe.error}
            </p>
          )}

          {probe.tools && (
            <div role="status" aria-live="polite" className="space-y-2 rounded-xl border border-jade/25 bg-jade/[0.04] p-3">
              <p className="text-[12px] font-semibold text-jade">
                协议握手成功 · 发现 {probe.tools.length} 个只读结构化工具（耗时 {probe.ms}ms）
              </p>
              <ul className="space-y-1.5">
                {probe.tools.map((t) => (
                  <li key={t.name} className="rounded-lg bg-card px-3 py-2 text-[12.5px]">
                    <span className="font-mono font-semibold text-seal">{t.name}</span>
                    {t.title && <span className="ml-2 font-medium text-ink">{t.title}</span>}
                    {t.description && <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-5 text-ink-faint">{t.description}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {probe.summaryText && (
            <div role="status" aria-live="polite" className="rounded-xl border border-jade/25 bg-jade/[0.04] p-3 text-[12.5px]">
              <p className="mb-1.5 font-semibold text-jade">MCP 返回结果（耗时 {probe.ms}ms，含 structuredContent）</p>
              <pre tabIndex={0} className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-card p-2.5 font-sans text-[12.5px] leading-6 text-ink focus-visible:outline-2 focus-visible:outline-seal">
                {probe.summaryText}
              </pre>
            </div>
          )}

          {probe.responseJson && (
            <details className="text-[12px] text-ink-faint">
              <summary className="cursor-pointer rounded-sm py-1 hover:text-ink-soft focus-visible:outline-2 focus-visible:outline-seal">查看原始 JSON-RPC 2.0 请求与响应报文</summary>
              <div className="mt-2 space-y-2">
                <pre className="max-h-36 overflow-auto rounded-lg border border-hair bg-paper p-2.5 font-mono text-[11px] leading-5 text-ink-soft">
                  {probe.requestJson}
                </pre>
                <pre className="max-h-56 overflow-auto rounded-lg border border-hair bg-paper p-2.5 font-mono text-[11px] leading-5 text-ink-soft">
                  {probe.responseJson}
                </pre>
              </div>
            </details>
          )}
        </section>

        {/* 客户端一键接入配置 */}
        <section className="mt-4 space-y-3 rounded-2xl border border-rule bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-serif text-[15px] font-bold text-ink">接入外部 AI 客户端</h3>
            <div className="inline-grid max-w-full grid-cols-3 rounded-full border border-rule bg-paper-deep/70 p-0.5 text-[11px] sm:text-[11.5px]">
              {([["claude", "Claude Code"], ["cursor", "Cursor"], ["stdio", "本地 stdio"]] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setConfigTab(id)}
                  className={`min-w-0 whitespace-nowrap rounded-full px-2 py-1 transition focus-visible:outline-2 focus-visible:outline-seal sm:px-2.5 ${configTab === id ? "bg-card font-semibold text-ink shadow-xs" : "text-ink-soft hover:text-ink"}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="overflow-hidden rounded-xl border border-hair bg-paper/70">
            <div className="flex items-center justify-between gap-2 border-b border-hair bg-paper/90 px-3 py-1.5">
              <span className="font-mono text-[11px] text-ink-faint">
                {configTab === "claude" ? "CLI 命令" : configTab === "cursor" ? "mcp.json" : "stdio 配置"}
              </span>
              <button
                type="button"
                onClick={() => void copySnippet()}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-rule bg-card px-2.5 py-0.5 text-[11.5px] text-ink-soft transition hover:border-seal/50 hover:text-seal focus-visible:outline-2 focus-visible:outline-seal"
              >
                {copied ? <IconCheck className="text-jade" /> : <IconCopy />}
                {copied ? "已复制" : "复制"}
              </button>
            </div>
            <pre tabIndex={0} className="overflow-x-auto p-3 font-mono text-[11.5px] leading-5 text-ink-soft focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-seal">
              {snippet}
            </pre>
          </div>
          <p className="text-[11.5px] leading-5 text-ink-faint">
            公网地址采用无状态 Streamable HTTP（<code className="rounded bg-paper-deep/80 px-1 py-px font-mono text-[11px] text-ink-soft">@modelcontextprotocol/sdk</code> 1.32.0），启用{" "}
            <code className="rounded bg-paper-deep/80 px-1 py-px font-mono text-[11px] text-ink-soft">maxToolInputElements: 16</code> 安全限额与按 IP 限频。
          </p>
        </section>
      </div>
    </div>
  );
}
