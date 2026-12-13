import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function privateIpv4(a: number, b: number, c: number): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 88 && c === 99)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113);
}

/** 将 IPv6 地址（含可选末尾点分十进制 IPv4）解析为 8 组 16 位无符号整数 */
function parseIpv6Groups(raw: string): number[] | undefined {
  const ip = raw.toLowerCase();
  const halves = ip.split("::");
  if (halves.length > 2) return undefined;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | undefined => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return undefined;
      if (allowIpv4Tail && i === tokens.length - 1 && tok.includes(".")) {
        if (isIP(tok) !== 4) return undefined;
        const octets = tok.split(".").map(Number);
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return undefined;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0], true);
    return groups && groups.length === 8 ? groups : undefined;
  }
  const left = parseSide(halves[0], false);
  const right = parseSide(halves[1], true);
  if (!left || !right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** 本机、内网、链路本地（含云服务器元数据 169.254.169.254）、组播和保留地址 */
export function privateAddress(address: string): boolean {
  const ip = address.trim().replace(/^\[|\]$/g, "").split("%")[0];
  const family = isIP(ip);
  if (family === 4) {
    const [a, b, c] = ip.split(".").map(Number);
    return privateIpv4(a, b, c);
  }
  if (family !== 6) return true;
  const g = parseIpv6Groups(ip);
  if (!g) return true;
  const zeros = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (g[i] !== 0) return false;
    return true;
  };
  const embeddedIpv4Private = (hi: number, lo: number) =>
    privateIpv4((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);

  // ::ffff:0:0/96（IPv4 映射地址，先于 0000::/8 检查以放行映射公网 IPv4 并拦截映射私有/保留 IPv4）
  if (zeros(0, 5) && g[5] === 0xffff) return embeddedIpv4Private(g[6], g[7]);
  // 0000::/8（非公网保留前缀：覆盖 ::/128、::1/128、::/96、::ffff:0:0:0/96、64:ff9b::/96、64:ff9b:1::/48 等）
  if ((g[0] & 0xff00) === 0x0000) return true;
  // 100::/64（丢弃专用，RFC 6666）
  if (g[0] === 0x0100 && zeros(1, 4)) return true;
  // 2001::/32（Teredo 隧道）、2001:2::/48（基准测试，RFC 5180）、2001:10::/28 与 2001:20::/28（ORCHID/ORCHIDv2）及 2001:db8::/32（文档保留，RFC 3849）
  if (
    g[0] === 0x2001
    && (
      g[1] === 0x0000
      || (g[1] === 0x0002 && g[2] === 0x0000)
      || (g[1] & 0xfff0) === 0x0010
      || (g[1] & 0xfff0) === 0x0020
      || g[1] === 0x0db8
    )
  ) return true;
  // 2002::/16（6to4，内嵌 IPv4 在 g1..g2）
  if (g[0] === 0x2002 && embeddedIpv4Private(g[1], g[2])) return true;
  // fc00::/7（唯一本地地址）
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10（链路本地）与 fec0::/10（旧站点本地）
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8（组播）
  if ((g[0] & 0xff00) === 0xff00) return true;
  return false;
}

function hasOutboundProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.HTTP_PROXY?.trim()
    || env.HTTPS_PROXY?.trim()
    || env.http_proxy?.trim()
    || env.https_proxy?.trim()
    || env.ALL_PROXY?.trim()
    || env.all_proxy?.trim(),
  );
}

/** Clash / Mihomo / sing-box TUN fake-IP 使用 RFC 2544 的 198.18.0.0/15 地址池 */
function isProxyFakeIpv4(address: string): boolean {
  const ip = address.trim();
  if (isIP(ip) !== 4) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 198 && (b === 18 || b === 19);
}

/** 不能请求时返回原因：只允许 http(s)、默认端口、不带账号，主机名解析出的每个地址都要是公网地址 */
export async function unsafeTarget(url: URL, resolve: typeof lookup = lookup): Promise<string | undefined> {
  if (url.protocol !== "http:" && url.protocol !== "https:") return "网址协议不支持";
  if (url.username || url.password) return "网址带账号信息";
  if (url.port && url.port !== "80" && url.port !== "443") return "网址端口不是常见的网页端口";
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return "网址无效";
  if (host.toLowerCase() === "localhost" || host.toLowerCase().endsWith(".localhost")) return "网址指向本机或内网地址";
  // 直接访问 IP 字面量（含 198.18.0.0/15）一律拦截，不因代理配置豁免
  if (isIP(host)) return privateAddress(host) ? "网址指向本机或内网地址" : undefined;
  try {
    const addresses = await resolve(host, { all: true, verbatim: true });
    const allowFakeIp = hasOutboundProxy();
    return addresses.length
      && addresses.every((a) => !privateAddress(a.address) || (allowFakeIp && isProxyFakeIpv4(a.address)))
      ? undefined
      : "网址指向本机或内网地址";
  } catch {
    return "网址的域名解析失败";
  }
}
