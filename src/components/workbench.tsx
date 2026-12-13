"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { settleEntrances, useGlide } from "@/lib/motion";
import { TOUR_OPEN } from "@/lib/onboarding";
import { Checker } from "./checker";
import type { ClaimHandoff } from "./claim-checker";
import { SealLogo } from "./seal";
import { TourButton } from "./tour-button";

// 懒加载论断工作台与 MCP 实时实测抽屉：首屏不下载其代码，保持移动端低负载
// 显式 ssr: false 确保 Next.js 16 始终附带本地 Suspense 边界，点击打开时不会触发整页挂起
const ClaimChecker = dynamic(() => import("./claim-checker").then((mod) => mod.ClaimChecker), {
  ssr: false,
  loading: () => (
    <div className="card p-6 text-[14px] text-ink-faint">正在加载正文论断核查工作台…</div>
  ),
});
const McpPlayground = dynamic(() => import("./mcp-playground").then((mod) => mod.McpPlayground), {
  ssr: false,
  loading: () => (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="MCP 开放接口与在线协议实测"
      className="fixed inset-0 z-[95] flex justify-end bg-ink/40 backdrop-blur-[2px]"
    >
      <div className="flex h-full w-full max-w-xl items-center justify-center border-l border-rule bg-paper p-6 text-[13.5px] text-ink-faint shadow-2xl">
        正在加载 MCP 开放接口面板…
      </div>
    </div>
  ),
});

const TABS = [
  { id: "references", label: "参考文献体检" },
  { id: "claims", label: "正文论断核查" },
] as const;
type TabId = (typeof TABS)[number]["id"];

const delay = (ms: number) => ({ "--d": `${ms}ms` }) as CSSProperties;

/** 页眉（印章、两个任务的分段切换、怎么用）和两个任务面板。页眉在宽屏吸顶，滚动后出现毛玻璃 */
export function Workbench() {
  const [active, setActive] = useState<TabId>("references");
  const [claimsMounted, setClaimsMounted] = useState(false);
  const [claimHandoff, setClaimHandoff] = useState<ClaimHandoff | null>(null);
  const [pairRequest, setPairRequest] = useState(0);
  const [mcpOpen, setMcpOpen] = useState(false);
  // 切换过任务之后，新面板淡入；首次加载交给各块自己的入场动画
  const [switched, setSwitched] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const handoffSeq = useRef(0);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const mcpTriggerRef = useRef<HTMLButtonElement>(null);
  const [glideRef, pillRef] = useGlide<HTMLDivElement>();
  const mainRef = useRef<HTMLElement>(null);

  const select = (id: TabId) => {
    if (id === "claims") setClaimsMounted(true);
    if (id === active) return;
    // 两个面板里已有的内容不再重播入场，切过去只有整块面板一次很短的淡入
    settleEntrances(mainRef.current);
    setActive(id);
    setSwitched(true);
  };

  /** 从参考文献工作台或正文引注面板一键带入论断和 DOI 到“正文论断核查” */
  const handleCheckClaim = (payload: Omit<ClaimHandoff, "nonce">) => {
    setClaimsMounted(true);
    setClaimHandoff({ ...payload, nonce: ++handoffSeq.current });
    settleEntrances(mainRef.current);
    setActive("claims");
    setSwitched(true);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  // 新手引导讲的都是“参考文献体检”页，打开引导时切回这一页
  useEffect(() => {
    const show = () => {
      settleEntrances(mainRef.current);
      setActive("references");
    };
    window.addEventListener(TOUR_OPEN, show);
    return () => window.removeEventListener(TOUR_OPEN, show);
  }, []);

  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setScrolled(window.scrollY > 8));
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
    };
  }, []);

  return (
    <>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-[120] focus:rounded-full focus:bg-seal focus:px-4 focus:py-2 focus:text-[13.5px] focus:font-semibold focus:text-card focus:shadow-lg focus:outline-none"
      >
        跳到主内容
      </a>
      <header className="app-header" data-scrolled={scrolled}>
        <div className="mx-auto grid max-w-5xl grid-cols-[1fr_auto] items-center gap-x-4 gap-y-3 px-5 py-3 sm:px-8 md:h-16 md:grid-cols-[1fr_auto_1fr] md:py-0">
          <div className="reveal flex min-w-0 items-center gap-3" style={delay(0)}>
            <SealLogo className="size-9 shrink-0" />
            <div className="min-w-0 leading-tight">
              <h1 className="font-serif text-[19px] font-bold tracking-[0.06em]">引用体检</h1>
              <p className="hidden text-[12px] text-ink-faint lg:block">让每一条引用有据可查</p>
            </div>
          </div>
          <div
            ref={glideRef}
            role="tablist"
            aria-label="选择核查任务"
            data-tour="tabs"
            className="reveal relative col-span-2 row-start-2 grid grid-cols-2 rounded-full border border-rule bg-paper-deep/70 p-1 md:col-span-1 md:col-start-2 md:row-start-1"
            style={delay(80)}
          >
            <span ref={pillRef} aria-hidden className="glide bg-card shadow-[0_1px_2px_rgb(40_28_14/0.12),0_8px_18px_-12px_rgb(40_28_14/0.45)]" />
            {TABS.map((tab, index) => (
              <button
                key={tab.id}
                ref={(el) => {
                  buttons.current[index] = el;
                }}
                type="button"
                role="tab"
                id={`tab-${tab.id}`}
                aria-controls={`panel-${tab.id}`}
                aria-selected={active === tab.id}
                data-glide-active={active === tab.id}
                tabIndex={active === tab.id ? 0 : -1}
                onClick={() => select(tab.id)}
                onKeyDown={(event) => {
                  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                  event.preventDefault();
                  const next = event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - index;
                  select(TABS[next].id);
                  buttons.current[next]?.focus();
                }}
                className={`relative z-[1] whitespace-nowrap rounded-full px-4 py-1.5 text-[14px] transition-colors duration-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal sm:px-5 ${active === tab.id ? "font-semibold text-ink" : "text-ink-soft hover:text-ink"}`}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <div className="reveal flex items-center gap-1.5 justify-self-end md:col-start-3" style={delay(140)}>
            <button
              ref={mcpTriggerRef}
              type="button"
              onClick={() => setMcpOpen(true)}
              title="查看远程 MCP 接入配置，并直接在网页内发送真实 JSON-RPC 实测请求"
              className="inline-flex min-h-9 items-center whitespace-nowrap rounded-full border border-rule bg-card px-3 font-mono text-[12px] text-ink-soft transition hover:border-seal/50 hover:text-seal focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal"
            >
              MCP 接口
            </button>
            <TourButton />
          </div>
        </div>
      </header>

      <main id="main-content" ref={mainRef} data-switched={switched ? "" : undefined} className="mx-auto max-w-5xl px-5 pb-20 pt-8 sm:px-8 md:pt-12">
        <div role="tabpanel" id="panel-references" aria-labelledby="tab-references" hidden={active !== "references"}>
          <Checker active={active === "references"} onCheckClaim={handleCheckClaim} onOpenComparison={() => {
            setPairRequest(++handoffSeq.current);
            select("claims");
          }} />
        </div>
        <div role="tabpanel" id="panel-claims" aria-labelledby="tab-claims" hidden={active !== "claims"}>
          {claimsMounted && <ClaimChecker handoff={claimHandoff} pairRequest={pairRequest} />}
        </div>
      </main>
      {mcpOpen && (
        <McpPlayground
          onClose={() => {
            setMcpOpen(false);
            requestAnimationFrame(() => mcpTriggerRef.current?.focus({ preventScroll: true }));
          }}
        />
      )}
    </>
  );
}
