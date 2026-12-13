"use client";

import { TOUR_START } from "@/lib/onboarding";

/** 页眉“怎么用”：随时重看新手引导（拆出轻组件，避免首屏提前打包整个 Tour 引擎） */
export function TourButton({ className = "" }: { className?: string }) {
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new Event(TOUR_START))}
      title="新手引导：30 秒看懂怎么用"
      className={`inline-flex min-h-9 items-center gap-2 rounded-full border border-rule bg-card/80 p-1.5 text-[13.5px] text-ink-soft transition duration-300 hover:border-seal/50 hover:text-seal focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seal sm:pr-3.5 ${className}`}
    >
      <span aria-hidden className="flex size-6 items-center justify-center rounded-full border border-seal/70 font-serif text-[12px] font-black text-seal">问</span>
      <span className="max-sm:sr-only">怎么用</span>
    </button>
  );
}
