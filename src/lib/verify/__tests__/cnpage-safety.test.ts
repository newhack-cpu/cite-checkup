import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPageCache, fetchJournalArticle, parseArticleMeta, parseCnkiArticle, privateAddress, unsafeTarget } from "../sources/cnpage";

// internal.example 解析到内网地址，其余域名解析到公网地址；测试不联网
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => [{ address: host.startsWith("internal.") ? "10.0.0.5" : "93.184.216.34", family: 4 }]),
}));

const ARTICLE = `<html><head>
<meta name="citation_title" content="城市绿地降温效应的多尺度研究">
<meta name="citation_author" content="张三"><meta name="citation_author" content="李四">
<meta name="citation_journal_title" content="测试地理学报"><meta name="citation_date" content="2021-03-15">
<meta name="citation_volume" content="41"><meta name="citation_issue" content="3">
</head><body></body></html>`;

beforeEach(() => clearPageCache());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("pages are only requested from public addresses", () => {
  it.each([
    ["127.0.0.1", true], ["10.1.2.3", true], ["172.20.0.1", true], ["192.168.1.1", true], ["169.254.169.254", true],
    ["100.64.0.1", true], ["0.0.0.0", true], ["224.0.0.1", true], ["::", true], ["::1", true], ["fd00::1", true], ["fc00::1", true],
    ["fe80::1", true], ["febf::1", true], ["ff02::1", true],
    ["::ffff:127.0.0.1", true], ["::ffff:7f00:1", true], ["::ffff:a9fe:a9fe", true], ["::ffff:a00:1", true], ["::ffff:c0a8:101", true],
    ["::ffff:0:127.0.0.1", true], ["::ffff:0:7f00:1", true], ["::127.0.0.1", true], ["::7f00:1", true],
    ["64:ff9b::127.0.0.1", true], ["64:ff9b::7f00:1", true], ["2002:7f00:1::1", true],
    ["198.18.0.1", true], ["198.19.255.254", true], ["192.0.2.1", true], ["198.51.100.1", true], ["203.0.113.10", true], ["192.88.99.1", true],
    ["2001::1", true], ["2001::7f00:1", true], ["2001:2::1", true], ["2001:2:0:ffff::1", true],
    ["2001:10::1", true], ["2001:1f:ffff::1", true], ["2001:20::1", true], ["2001:2f::1", true],
    ["2001:db8::1", true], ["::ffff:0:0:127.0.0.1", true], ["::ffff:203.0.113.10", true],
    ["93.184.216.34", false], ["121.194.4.151", false], ["2606:2800:220:1:248:1893:25c8:1946", false],
    ["2001:4860:4860::8888", false], ["2001:2:1::1", false], ["2001:30::1", false], ["::ffff:93.184.216.34", false],
  ])("treats %s as private: %s", (ip, expected) => {
    expect(privateAddress(ip)).toBe(expected);
  });

  it("rejects non-web schemes, credentials, unusual ports and internal hosts", async () => {
    expect(await unsafeTarget(new URL("ftp://journal.example/a"))).toContain("协议");
    expect(await unsafeTarget(new URL("https://user:pw@journal.example/a"))).toContain("账号");
    expect(await unsafeTarget(new URL("https://journal.example:8443/a"))).toContain("端口");
    expect(await unsafeTarget(new URL("http://169.254.169.254/latest/meta-data"))).toContain("内网");
    expect(await unsafeTarget(new URL("https://internal.example/a"))).toContain("内网");
    expect(await unsafeTarget(new URL("https://journal.example/CN/abc"))).toBeUndefined();
  });

  it.each([
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[::ffff:10.0.0.1]/",
    "http://[::ffff:192.168.1.1]/",
    "http://[::ffff:0:127.0.0.1]/",
    "http://[64:ff9b::127.0.0.1]/",
    "http://[ff02::1]/",
    "http://[::127.0.0.1]/",
    "http://[::]/",
    "http://[::1]/",
    "http://localhost/admin",
    "http://localhost../admin",
    "http://sub.localhost.../admin",
    "http://[2001::7f00:1]/",
    "http://[2001:2::1]/",
    "http://[2001:10::1]/",
    "http://[2001:20::1]/",
    "http://[2001:db8::1]/",
    "http://[::ffff:0:0:127.0.0.1]/",
    "http://198.18.0.1/",
    "http://192.0.2.1/",
    "http://198.51.100.1/",
    "http://203.0.113.1/",
    "http://192.88.99.1/",
  ])("blocks IPv6 and mapped-IPv4 SSRF URL: %s", async (rawUrl) => {
    expect(await unsafeTarget(new URL(rawUrl))).toContain("内网");
  });

  it("P0 #1: blocks DNS 198.18.0.0/15 when no outbound proxy is set, allows public domain fake-IP when proxy is set, and always blocks literal 198.18.x.x & private IPs", async () => {
    const clearProxy = () => {
      for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
        vi.stubEnv(key, "");
      }
    };
    const resolveFakeIp = (async () => [{ address: "198.18.0.46", family: 4 }]) as unknown as Parameters<typeof unsafeTarget>[1];
    const resolveMixed = (async () => [
      { address: "198.18.0.46", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]) as unknown as Parameters<typeof unsafeTarget>[1];

    // Proxy unset: DNS resolving to 198.18.0.46 must be blocked (preventing non-proxy DNS rebinding)
    clearProxy();
    expect(await unsafeTarget(new URL("https://data.crosscite.org/10.48550%2Farxiv.1706.03762"), resolveFakeIp)).toContain("内网");
    expect(await unsafeTarget(new URL("http://198.18.0.1/"), resolveFakeIp)).toContain("内网");

    // Proxy set (Clash/Mihomo/sing-box TUN fake-IP): public domain resolving to 198.18.x.x is allowed
    vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:7890");
    expect(await unsafeTarget(new URL("https://data.crosscite.org/10.48550%2Farxiv.1706.03762"), resolveFakeIp)).toBeUndefined();

    // Even with proxy set: literal 198.18.0.1, localhost, and private/metadata DNS targets stay strictly blocked
    expect(await unsafeTarget(new URL("http://198.18.0.1/"), resolveFakeIp)).toContain("内网");
    expect(await unsafeTarget(new URL("http://198.19.255.254/"), resolveFakeIp)).toContain("内网");
    expect(await unsafeTarget(new URL("http://localhost/admin"), resolveFakeIp)).toContain("内网");
    expect(await unsafeTarget(new URL("https://rebind.example/"), resolveMixed)).toContain("内网");
    for (const addr of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "::1"]) {
      const resolvePrivate = (async () => [{ address: addr, family: addr.includes(":") ? 6 : 4 }]) as unknown as Parameters<typeof unsafeTarget>[1];
      expect(await unsafeTarget(new URL("https://evil.example/"), resolvePrivate), addr).toContain("内网");
    }
  });

  it("does not follow a redirect from a journal page to an internal address", async () => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      requested.push(input);
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    });
    const result = await fetchJournalArticle("https://journal.example/CN/abc", true);
    expect(result.value).toBeUndefined();
    expect(result.reason).toContain("内网");
    expect(requested).toEqual(["https://journal.example/CN/abc"]);
  });

  it("does not follow a redirect to IPv4-mapped IPv6 loopback/metadata", async () => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      requested.push(input);
      return new Response(null, { status: 302, headers: { location: "http://[::ffff:169.254.169.254]/latest/meta-data/" } });
    });
    const result = await fetchJournalArticle("https://journal.example/CN/mapped6", true);
    expect(result.value).toBeUndefined();
    expect(result.reason).toContain("内网");
    expect(requested).toEqual(["https://journal.example/CN/mapped6"]);
  });

  it("follows an ordinary redirect between public pages and reads the article", async () => {
    vi.stubGlobal("fetch", async (input: string) => input.endsWith("/old")
      ? new Response(null, { status: 301, headers: { location: "/CN/abc" } })
      : new Response(ARTICLE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
    const result = await fetchJournalArticle("https://journal.example/old", true);
    expect(result.value?.title).toBe("城市绿地降温效应的多尺度研究");
    expect(result.value?.url).toBe("https://journal.example/CN/abc");
  });

  it("safely parses hostile meta regex metacharacters and malformed URI encoding without crashing", () => {
    const hostileMeta = `<html><head>
      <meta name="citation_title" content="测试题名">
      <meta name="citation_author" content="张三">
      <meta name="citation_journal_title" content="测试学报">
      <meta name="citation_date" content="2023">
      <meta name="citation_volume" content="46(增刊">
      <meta name="citation_issue" content="[invalid(unclosed">
      <meta name="citation_firstpage" content="12">
    </head><body>测试学报, 2023, 46(增刊): 12-20</body></html>`;
    const meta = parseArticleMeta(hostileMeta);
    expect(meta).toBeDefined();
    expect(meta?.volume).toBe("46(增刊");
    expect(meta?.issue).toBe("[invalid(unclosed");

    const malformedCnki = `<html><head><title>测试题名-测试学报2023年01期-手机知网</title></head><body>
      <a href="/Scholar/Index/?code=1&name=%E0%A4%A">坏编码</a>
      <a href="/Scholar/Index/?code=2&name=%E5%BC%A0%E4%B8%89">张三</a>
    </body></html>`;
    const cnki = parseCnkiArticle(malformedCnki, "CSXB202301001", "https://wap.cnki.net/touch/web/Journal/Article/CSXB202301001.html");
    expect(cnki.value?.authors).toEqual([{ family: "张三" }]);
  });
});
