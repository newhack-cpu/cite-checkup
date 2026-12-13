/** 将浏览器底层网络中断（如 Chrome "Failed to fetch" / Firefox "NetworkError" / Safari "Load failed"）统一映射为清晰的中文提示。 */
export const NETWORK_ERROR_MESSAGE = "网络连接中断或服务暂时不可达，请检查网络后重试";

const RAW_NETWORK_ERROR_RE =
  /^(?:failed to fetch|load failed|fetch failed|network\s*error(?:\s+when\s+attempting\s+to\s+fetch\s+resource\.?)?|the internet connection appears to be offline|network request failed)$/i;

export function formatClientError(err: unknown, fallback = NETWORK_ERROR_MESSAGE): string {
  if (err instanceof Error) {
    const message = err.message.trim();
    if (!message) return err instanceof TypeError ? NETWORK_ERROR_MESSAGE : fallback;
    if (RAW_NETWORK_ERROR_RE.test(message)) return NETWORK_ERROR_MESSAGE;
    // 部分浏览器在离线 / CORS / 连接重置时抛出无固定文案的 TypeError
    if (err instanceof TypeError && /(?:fetch|network|connection|offline)/i.test(message)) {
      return NETWORK_ERROR_MESSAGE;
    }
    return message;
  }
  if (typeof err === "string" && err.trim()) {
    const message = err.trim();
    return RAW_NETWORK_ERROR_RE.test(message) ? NETWORK_ERROR_MESSAGE : message;
  }
  return fallback;
}
