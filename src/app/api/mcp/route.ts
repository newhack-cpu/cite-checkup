// MCP 网络入口（Streamable HTTP，无状态、只回 JSON）：Claude、Cursor 等客户端填这个地址就能调用，不用装 Node 或拉代码。
// 工具与 stdio 版（scripts/mcp-server.mts）完全相同：结论来自数据库逐字段比对和原文引句校验，客户端传来的内容一律当作数据。
// 每个请求新建一个服务实例；限额是进程内的，按访客 IP 计，不是账户系统。
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { WindowLimit, checkClientIp } from "@/lib/check-limits";
import { CheckRequestError, readJsonBody } from "@/lib/check-request";
import { createClaimLimits } from "@/lib/claims/limits";
import { createCiteCheckupServer, createVerifyLimits } from "@/lib/mcp/server";
import { createRequestDeadline } from "@/lib/request-deadline";

export const maxDuration = 180;

/** 参考文献最多 60,000 字符，中文按 UTF-8 三字节再加 JSON 转义，512 KiB 足够 */
const MAX_BODY_BYTES = 512 * 1024;
const MESSAGES_PER_MINUTE = 30;
// 进程内共用：每个访客每分钟的消息数；参考文献核验并发与频率上限；论断核查的模型额度（并发、每小时字符预算、每人每分钟 6 次）
const perIp = new WindowLimit(60_000, MESSAGES_PER_MINUTE);
const verifyLimits = createVerifyLimits(3, 6);
const claimLimits = createClaimLimits();
const headers = { "Cache-Control": "no-store" };

function rpcError(status: number, message: string, code = -32000): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status, headers });
}

/** 浏览器直接打开时给一句说明；无状态 JSON 模式不提供 SSE 推送流，按规范回 405 */
export async function GET() {
  return Response.json(
    {
      name: "cite-checkup",
      transport: "Streamable HTTP（无状态，JSON 响应）",
      usage: "在支持 MCP 的客户端里把这个地址配置为 HTTP 类型的 MCP 服务器，即可使用 verify_references（核验参考文献）和 check_claim（核查论断证据）两个工具。",
      limits: `每个访客每分钟最多 ${MESSAGES_PER_MINUTE} 条消息；参考文献核验与论断核查每分钟各最多 6 次。`,
    },
    { status: 405, headers: { ...headers, Allow: "POST" } },
  );
}

export async function DELETE() {
  return rpcError(405, "无状态服务，没有会话可关闭");
}

export async function POST(request: Request) {
  const work = createRequestDeadline(request);
  const reject = (status: number, message: string, code = -32000) => {
    work.dispose();
    return rpcError(status, message, code);
  };
  const ip = checkClientIp(request);
  if (!perIp.take(ip)) return reject(429, `请求过于频繁（每分钟最多 ${MESSAGES_PER_MINUTE} 条消息），请稍后再试`);

  let body: unknown;
  try {
    body = await work.run(() => readJsonBody(work.request, MAX_BODY_BYTES));
  } catch (error) {
    if (work.timedOut) return reject(504, "请求超时，尚未完成，请稍后重试");
    if (work.signal.aborted) return reject(499, "请求已取消");
    if (error instanceof CheckRequestError) {
      if (error.status === 413) return reject(413, "请求体过大");
      if (error.status === 408) return reject(408, "读取请求超时，请稍后重试");
      if (error.status === 499) return reject(499, "请求已取消");
      return reject(400, "Parse error", -32700);
    }
    return reject(400, "Parse error", -32700);
  }
  if (Array.isArray(body)) return reject(400, "不支持 JSON-RPC 批量请求", -32600);
  if (!body || typeof body !== "object") return reject(400, "Invalid Request", -32600);

  const server = createCiteCheckupServer({
    openalexBudget: 20,
    claimLimits,
    verifyLimits,
    clientKey: ip,
    signal: work.signal,
    deadline: work.deadline,
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const onAbort = () => {
    void transport.close().catch(() => {});
    void server.close().catch(() => {});
  };
  work.signal.addEventListener("abort", onAbort, { once: true });
  await server.connect(transport);
  try {
    const response = await work.run(() => transport.handleRequest(work.request, { parsedBody: body }));
    // JSON 模式下响应体已经完整生成，可以先把内容读出来再关闭实例
    const text = await work.run(() => response.text());
    const out = new Headers(response.headers);
    out.set("Cache-Control", "no-store");
    return new Response(text, { status: response.status, headers: out });
  } catch (error) {
    if (work.timedOut) return rpcError(504, "请求超时，尚未完成，请稍后重试");
    if (work.signal.aborted || (error instanceof Error && error.name === "AbortError")) return rpcError(499, "请求已取消");
    return rpcError(500, "服务处理失败，请稍后重试");
  } finally {
    work.signal.removeEventListener("abort", onAbort);
    work.dispose();
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
