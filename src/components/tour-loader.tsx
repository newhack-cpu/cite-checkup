"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { INTRO_DONE, RUN_STARTED, TOUR_FLAG, TOUR_START, readFlag } from "@/lib/onboarding";

const LazyTour = dynamic(() => import("./tour").then((mod) => mod.Tour), { ssr: false });

/**
 * 延迟加载新手引导主组件：
 * - 回访用户首屏完全不下载 tour.tsx / tour-layout.ts，点击页眉“怎么用”时按需加载并立即开启；
 * - 首次来访用户在开场动画结束后或空闲时加载，不影响移动端首屏 LCP 与 TBT。
 */
export function TourLoader() {
  const [mountMode, setMountMode] = useState<"off" | "passive" | "start">("off");

  useEffect(() => {
    let timer: number | undefined;
    let runStarted = false;

    const onStart = () => setMountMode("start");
    const onRun = () => {
      runStarted = true;
      window.clearTimeout(timer);
    };
    const schedulePassive = () => {
      if (runStarted || readFlag(TOUR_FLAG)) return;
      timer = window.setTimeout(() => {
        if (!runStarted && !readFlag(TOUR_FLAG)) {
          setMountMode((prev) => (prev === "off" ? "passive" : prev));
        }
      }, 800);
    };

    window.addEventListener(TOUR_START, onStart);
    window.addEventListener(RUN_STARTED, onRun);

    if (!readFlag(TOUR_FLAG)) {
      if (document.documentElement.dataset.intro === "play") {
        window.addEventListener(INTRO_DONE, schedulePassive, { once: true });
      } else {
        schedulePassive();
      }
    }

    return () => {
      window.removeEventListener(TOUR_START, onStart);
      window.removeEventListener(RUN_STARTED, onRun);
      window.removeEventListener(INTRO_DONE, schedulePassive);
      window.clearTimeout(timer);
    };
  }, []);

  if (mountMode === "off") return null;
  return <LazyTour autoStart={mountMode === "start"} inviteDelay={250} />;
}
