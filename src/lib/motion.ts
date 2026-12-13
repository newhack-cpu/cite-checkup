// 界面动效的小工具：按下时的朱砂涟漪、数字缓动、滑动高亮底。都尊重系统的“减少动画”设置。
import { useEffect, useRef, useState, type PointerEvent } from "react";

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** 脚本里的平滑滚动：减少动画时直接跳到位置 */
export const scrollBehavior = (): ScrollBehavior => (reducedMotion() ? "auto" : "smooth");

/**
 * 入场动画每个元素只播一次。切换任务时面板用 hidden 收起（display: none），再显示时浏览器会把里面的 CSS 动画
 * 全部从头重播：标题、输入卡、每张结果卡、每枚印章各来一遍，切换一次要 1.3 秒才稳定（11-10 实测）。
 * 所以切换前给已经在页面里的入场元素打上 data-played，样式里据此关掉动画；之后新出现的元素没有这个标记，照常入场。
 */
export function settleEntrances(root: HTMLElement | null) {
  root?.querySelectorAll<HTMLElement>(".reveal, .enter, .animate-stamp").forEach((el) => {
    el.dataset.played = "";
  });
}

/** 在 .ink 按钮里、指尖按下的位置放一滴“朱砂”，晕开后自己移除 */
export function inkDrop(event: PointerEvent<HTMLElement>, color?: string) {
  if (reducedMotion()) return;
  const host = event.currentTarget;
  const rect = host.getBoundingClientRect();
  const drop = document.createElement("span");
  drop.className = "ink-drop";
  drop.style.left = `${event.clientX - rect.left}px`;
  drop.style.top = `${event.clientY - rect.top}px`;
  if (color) drop.style.setProperty("--ink-color", color);
  drop.addEventListener("animationend", () => drop.remove(), { once: true });
  host.appendChild(drop);
}

/** 数字从当前显示值缓动到新值（指数缓出）；减少动画时直接跳到新值 */
export function useCountUp(value: number, duration = 650): number {
  const [shown, setShown] = useState(value);
  const current = useRef(value);
  useEffect(() => {
    const from = current.current;
    if (from === value) return;
    const instant = reducedMotion();
    const start = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      const t = instant ? 1 : Math.min(1, (now - start) / duration);
      const eased = t >= 1 ? 1 : 1 - Math.pow(2, -10 * t);
      current.current = Math.round(from + (value - from) * eased);
      setShown(current.current);
      if (t < 1) frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [value, duration]);
  return shown;
}

/**
 * 滑动高亮底：在容器里找 data-glide-active="true" 的那一项，把高亮块挪到它下面。
 * 仅在挂载后由 ResizeObserver（正常布局完成后、绘制前）和 MutationObserver（激活项或子项变化）驱动测量，
 * 不在每次渲染时无依赖重跑，也不调用 offsetWidth 触发同步强制回流（保持 CLS = 0 与低 LoAF）。
 * 第一次出现无过渡直接就位，下一帧再恢复弹簧过渡。容器要是 position: relative。
 * 返回 [容器 ref, 高亮块 ref]；高亮块的位置和尺寸由这里直接写样式，不经过 React 状态。
 */
export function useGlide<T extends HTMLElement, P extends HTMLElement = HTMLSpanElement>() {
  const hostRef = useRef<T>(null);
  const pillRef = useRef<P>(null);
  useEffect(() => {
    const host = hostRef.current;
    const pill = pillRef.current;
    if (!host || !pill) return;

    let placed = false;
    let moveFrame = 0;
    let restoreFrame = 0;
    let lastLeft = Number.NaN;
    let lastTop = Number.NaN;
    let lastWidth = Number.NaN;
    let lastHeight = Number.NaN;
    let lastVisible = false;

    const place = () => {
      const el = host.querySelector<HTMLElement>('[data-glide-active="true"]');
      if (!el) {
        if (lastVisible) {
          pill.style.opacity = "0";
          lastVisible = false;
        }
        return;
      }
      // 所在面板被收起（display: none）时量到的全是 0：保持原样，免得再显示时高亮块从一个点重新长出来
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      if (width === 0 && height === 0) return;
      const left = el.offsetLeft;
      const top = el.offsetTop;
      if (lastVisible && left === lastLeft && top === lastTop && width === lastWidth && height === lastHeight) {
        return;
      }
      lastLeft = left;
      lastTop = top;
      lastWidth = width;
      lastHeight = height;
      lastVisible = true;

      if (!placed) {
        placed = true;
        pill.style.transition = "none";
        pill.style.transform = `translate(${left}px, ${top}px)`;
        pill.style.width = `${width}px`;
        pill.style.height = `${height}px`;
        pill.style.opacity = "1";
        // 等首帧按无过渡绘制后再恢复 CSS 过渡，避免读 offsetWidth 造成同步强制回流
        cancelAnimationFrame(restoreFrame);
        restoreFrame = requestAnimationFrame(() => {
          restoreFrame = 0;
          pill.style.transition = "";
        });
        return;
      }

      if (restoreFrame) {
        cancelAnimationFrame(restoreFrame);
        restoreFrame = 0;
        pill.style.transition = "";
      }
      pill.style.transform = `translate(${left}px, ${top}px)`;
      pill.style.width = `${width}px`;
      pill.style.height = `${height}px`;
      pill.style.opacity = "1";
    };

    const schedulePlace = () => {
      if (typeof document !== "undefined" && document.hidden) {
        place();
        return;
      }
      if (moveFrame) return;
      moveFrame = requestAnimationFrame(() => {
        moveFrame = 0;
        place();
      });
    };

    const observed = new Set<Element>();
    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          // ResizeObserver 回调执行于浏览器正常布局之后、绘制之前，直接读取位置与尺寸不会触发强制同步回流
          place();
        })
      : null;

    const syncObserved = () => {
      if (!resizeObserver) return;
      const current = new Set<Element>([host]);
      for (const child of host.children) {
        if (child !== pill) current.add(child);
      }
      for (const el of observed) {
        if (!current.has(el)) {
          resizeObserver.unobserve(el);
          observed.delete(el);
        }
      }
      for (const el of current) {
        if (!observed.has(el)) {
          resizeObserver.observe(el);
          observed.add(el);
        }
      }
    };

    syncObserved();
    if (!resizeObserver) schedulePlace();

    const mutationObserver = typeof MutationObserver !== "undefined"
      ? new MutationObserver((records) => {
          let childrenChanged = false;
          for (const record of records) {
            if (record.type === "childList") {
              childrenChanged = true;
              break;
            }
          }
          if (childrenChanged) syncObserved();
          schedulePlace();
        })
      : null;

    mutationObserver?.observe(host, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-glide-active"],
    });

    return () => {
      cancelAnimationFrame(moveFrame);
      cancelAnimationFrame(restoreFrame);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, []);
  return [hostRef, pillRef] as const;
}
