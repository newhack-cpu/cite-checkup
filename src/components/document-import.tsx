"use client";

import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { UPLOAD_LIMIT_BYTES, UPLOAD_LIMIT_MIB } from "@/lib/deployment-limits";
import type { HiddenTechnique, HiddenTextReport } from "@/lib/documents/hidden";
import type { RenderedPdfPage } from "@/lib/documents/pdf-pages-client";
import { DOCUMENT_LIMITS, type DocumentFormat, type ImportedDocument } from "@/lib/documents/types";
import type { ParsedRef } from "@/lib/verify/types";
import { IconCamera, IconClip } from "./icons";
import { resolveManuscriptBaseline } from "./manuscript-session";
import { formatClientError } from "./network-error";

export interface DocumentImportProps {
  onImport: (text: string, filename?: string) => void;
  /** 当导入的文档识别出参考文献区域时，同步回传正文部分供“正文引注联动”解析 */
  onImportManuscript?: (payload: {
    referencesText: string;
    bodyText: string;
    filename: string;
    sourceText?: string;
    sourceRefs?: ParsedRef[];
    totalImportedRefs?: number;
    citationCount?: number;
  }) => void;
  /** 父组件清空、载入示例、替换文本或启动核查时递增，用于立即清除过期的导入成功提示 */
  resetKey?: number;
  disabled?: boolean;
  purpose?: "references" | "evidence";
  /** 在这个输入框里粘贴截图时也走图片识别（仅参考文献） */
  pasteTargetId?: string;
  /** 新手引导要圈的按钮组 */
  tourId?: string;
}

const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = UPLOAD_LIMIT_BYTES;

interface VisionPreview {
  entries: string[];
  warnings: string[];
  model: string;
  /** 压缩后原图的本地预览地址，用于对照核对 */
  thumbs: string[];
}

const TECHNIQUE_LABEL: Record<HiddenTechnique, string> = {
  white: "白色文字",
  invisible: "不可见渲染",
  tiny: "极小字号",
  offpage: "页面外",
  unicode: "Unicode 隐形字符",
};

/** 导入时发现的隐藏文字：读者看不见、AI 却会读到；像指令的用印章红，其余用琥珀色 */
function HiddenTextNotice({ report, format }: { report: HiddenTextReport; format: DocumentFormat }) {
  const danger = report.instructions > 0;
  const label = (t: HiddenTechnique) => (t === "invisible" && format === "docx" ? "Word 隐藏格式" : TECHNIQUE_LABEL[t]);
  return (
    <section aria-label="隐藏文字检测" className={`rounded-lg border-l-2 px-3 py-2 ${danger ? "border-seal bg-seal/5" : "border-amber bg-amber/5"}`}>
      <p className={`text-[12px] font-medium ${danger ? "text-seal" : "text-amber"}`}>
        发现 {report.total} 处隐藏文字{danger ? `，其中 ${report.instructions} 处像是写给 AI 的指令` : ""}
      </p>
      <p className="mt-1 text-[11px] leading-5 text-ink-soft">读者看不见这些文字，AI 却会读到；已从下方预览中去掉。是否有意为之需要人工判断，深色背景上的白字、缩得很小的图表文字也可能被列出。</p>
      <ul className="mt-2 space-y-2">
        {report.findings.map((finding, index) => (
          <li key={index} className="text-[11px] leading-5">
            <p className="text-ink-faint">
              {finding.page ? `第 ${finding.page} 页 · ` : ""}{finding.techniques.map(label).join(" + ")}
              {finding.instruction && <span className="text-seal"> · 像写给 AI 的指令</span>}
            </p>
            <blockquote className="mt-0.5 whitespace-pre-line break-words border-l border-rule pl-2 font-serif text-ink-soft">{finding.text}</blockquote>
          </li>
        ))}
      </ul>
      {report.total > report.findings.length && <p className="mt-2 text-[11px] text-ink-faint">另有 {report.total - report.findings.length} 处未列出。</p>}
    </section>
  );
}

/** 浏览器里先把长边缩到 2048 像素再重新编码：上传更快，也去掉了照片里的 GPS 等 EXIF 信息 */
async function prepareImage(file: File): Promise<Blob> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`无法读取图片「${file.name}」；iPhone 的 HEIC 照片请先截图或转成 JPG / PNG。`);
  }
  const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d");
  if (!context) {
    bitmap.close();
    throw new Error("浏览器无法处理图片，请换一个浏览器重试。");
  }
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  // 截图里的小字用 PNG 无损保存，照片用 JPEG 体积小得多
  const type = file.type === "image/png" ? "image/png" : "image/jpeg";
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("图片处理失败，请重试。"))), type, 0.92));
}

export function manuscriptImportNotice(citationCount: number): string {
  return citationCount > 0
    ? "已填入参考文献并关联论文正文引注；点击「开始体检」后可在正文引注区联动核查。"
    : "已填入参考文献（正文中未识别到可配对的引注标记）；请再开始核验。";
}

export function DocumentImport({ onImport, onImportManuscript, resetKey, disabled = false, purpose = "references", pasteTargetId, tourId }: DocumentImportProps) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const resetKeyRef = useRef(resetKey);
  const [busy, setBusy] = useState<false | "document" | "vision" | "pdf-render">(false);
  const [confirming, setConfirming] = useState(false);
  const [document, setDocument] = useState<ImportedDocument | null>(null);
  const [vision, setVision] = useState<VisionPreview | null>(null);
  const [scannedPdf, setScannedPdf] = useState<File | null>(null);
  const [scannedPages, setScannedPages] = useState<{ totalPages: number; pages: RenderedPdfPage[]; selected: number[] } | null>(null);
  const [visionStatus, setVisionStatus] = useState<"checking" | "available" | "unavailable">("checking");
  const [selection, setSelection] = useState<"full" | "references">("full");
  const [preview, setPreview] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastResetKey, setLastResetKey] = useState(resetKey);
  if (resetKey !== lastResetKey) {
    setLastResetKey(resetKey);
    setNotice(null);
    setError(null);
    if (!busy) {
      setDocument(null);
      setVision(null);
      setScannedPdf(null);
      setScannedPages(null);
      setPreview("");
    }
  }
  const limit = purpose === "references" ? 60_000 : DOCUMENT_LIMITS.characters;
  const overLimit = preview.length > limit;
  const showImageSlot = purpose === "references";
  const allowImages = showImageSlot && visionStatus === "available";

  useEffect(() => {
    resetKeyRef.current = resetKey;
  }, [resetKey]);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => () => vision?.thumbs.forEach((url) => URL.revokeObjectURL(url)), [vision]);
  useEffect(() => () => scannedPages?.pages.forEach((p) => URL.revokeObjectURL(p.previewUrl)), [scannedPages]);
  useEffect(() => {
    if (purpose !== "references") return;
    const status = new AbortController();
    fetch("/api/vision", { signal: status.signal, cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => setVisionStatus(body?.available === true ? "available" : "unavailable"))
      .catch(() => {
        if (!status.signal.aborted) setVisionStatus("unavailable");
      });
    return () => status.abort();
  }, [purpose]);

  function reset() {
    controller.current?.abort();
    controller.current = null;
    setBusy(false);
    setError(null);
    setNotice(null);
    setDocument(null);
    setVision(null);
    setScannedPdf(null);
    setScannedPages(null);
    setPreview("");
  }

  async function renderScannedPages(pdfFile: File) {
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    setError(null);
    setNotice(null);
    setBusy("pdf-render");
    try {
      const { renderScannedPdfTailPages } = await import("@/lib/documents/pdf-pages-client");
      const rendered = await renderScannedPdfTailPages(pdfFile);
      if (next.signal.aborted || next !== controller.current) {
        rendered.pages.forEach((page) => URL.revokeObjectURL(page.previewUrl));
        next.signal.throwIfAborted();
        return;
      }
      if (!rendered.pages.length) throw new Error("未能渲染该 PDF 页面，请改用截图识别。");
      const defaultSelected = rendered.pages.slice(-Math.min(2, rendered.pages.length)).map((p) => p.pageNumber);
      setScannedPages({ totalPages: rendered.totalPages, pages: rendered.pages, selected: defaultSelected });
      setScannedPdf(null);
    } catch (err) {
      failed(next, err);
    } finally {
      if (controller.current === next) { setBusy(false); controller.current = null; }
    }
  }

  function toggleScannedPage(pageNumber: number) {
    setScannedPages((prev) => {
      if (!prev) return null;
      const exists = prev.selected.includes(pageNumber);
      if (exists) return { ...prev, selected: prev.selected.filter((n) => n !== pageNumber) };
      if (prev.selected.length >= MAX_IMAGES) return prev;
      return { ...prev, selected: [...prev.selected, pageNumber].sort((a, b) => a - b) };
    });
  }

  function failed(next: AbortController, error: unknown) {
    if (controller.current !== next) return;
    if (next.signal.aborted) setNotice("已取消，原输入内容未变更。");
    else setError(formatClientError(error, "导入失败，请重试。"));
  }

  async function upload(file: File) {
    reset();
    if (!/\.(pdf|docx|txt)$/i.test(file.name)) { setError("仅支持 PDF、DOCX 和 TXT；旧版 .doc 请先另存为 .docx。"); return; }
    if (file.size > DOCUMENT_LIMITS.fileBytes) { setError(`文件超过 ${UPLOAD_LIMIT_MIB} MiB，请压缩或拆分后导入。`); return; }
    const next = new AbortController();
    controller.current = next;
    setBusy("document");
    try {
      const body = new FormData();
      body.set("file", file);
      const response = await fetch("/api/import", { method: "POST", body, signal: next.signal });
      const result = await response.json() as ImportedDocument & { error?: string; code?: string };
      next.signal.throwIfAborted();
      if (controller.current !== next) return;
      if (!response.ok) {
        if (result.code === "NO_TEXT" && /\.pdf$/i.test(file.name) && allowImages) {
          setScannedPdf(file);
        }
        throw new Error(result.error || "文档导入失败，请重试。");
      }
      if (typeof result.text !== "string" || !result.metadata || !Array.isArray(result.warnings)) throw new Error("服务器返回了不完整的预览，请重试。");
      const references = purpose === "references" && Boolean(result.references?.text);
      setDocument(result);
      setSelection(references ? "references" : "full");
      setPreview(references ? result.references!.text : result.text);
    } catch (error) {
      failed(next, error);
    } finally { if (controller.current === next) { setBusy(false); controller.current = null; } }
  }

  /** 图片识别：DeepSeek 视觉模型逐字转写，用户对照原图核对后才填入 */
  async function recognize(files: File[]) {
    reset();
    const images = files.filter((f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(f.name));
    if (!images.length) { setError("请选择 PNG、JPG、WebP 或 GIF 图片。"); return; }
    if (images.length > MAX_IMAGES) { setError(`每次最多识别 ${MAX_IMAGES} 张图片，请分批上传。`); return; }
    const next = new AbortController();
    controller.current = next;
    setBusy("vision");
    try {
      const blobs = await Promise.all(images.map(prepareImage));
      if (blobs.reduce((sum, blob) => sum + blob.size, 0) > MAX_IMAGE_BYTES) throw new Error(`图片合计超过 ${UPLOAD_LIMIT_MIB} MiB，请减少张数后重试。`);
      const body = new FormData();
      blobs.forEach((blob, i) => body.append("image", blob, `image-${i + 1}.${blob.type === "image/png" ? "png" : "jpg"}`));
      const response = await fetch("/api/vision", { method: "POST", body, signal: next.signal });
      const result = await response.json() as { entries?: unknown; text?: unknown; warnings?: unknown; model?: unknown; error?: string };
      next.signal.throwIfAborted();
      if (!response.ok) throw new Error(result.error || "图片识别失败，请重试。");
      if (!Array.isArray(result.entries) || typeof result.text !== "string" || !Array.isArray(result.warnings)) throw new Error("服务器返回了不完整的识别结果，请重试。");
      if (controller.current !== next) return;
      setVision({
        entries: result.entries.filter((e): e is string => typeof e === "string"),
        warnings: result.warnings.filter((w): w is string => typeof w === "string"),
        model: typeof result.model === "string" ? result.model : "DeepSeek",
        thumbs: blobs.map((blob) => URL.createObjectURL(blob)),
      });
      setPreview(result.text);
    } catch (error) {
      failed(next, error);
    } finally { if (controller.current === next) { setBusy(false); controller.current = null; } }
  }

  const onPastedImages = useEffectEvent((files: File[]) => { void recognize(files); });
  useEffect(() => {
    if (!allowImages) return;
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      const inside = !!target && (root.current?.contains(target) || (target instanceof HTMLElement && !!pasteTargetId && target.id === pasteTargetId));
      if (!inside || disabled) return;
      const files = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith("image/"));
      // 同时带文字的粘贴（比如从网页复制）照常粘贴文字
      if (!files.length || event.clipboardData?.getData("text/plain").trim()) return;
      event.preventDefault();
      onPastedImages(files);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [allowImages, disabled, pasteTargetId]);

  function select(value: "full" | "references") {
    if (!document) return;
    setSelection(value);
    setPreview(value === "references" ? document.references?.text ?? "" : document.text);
  }

  function discard() {
    setDocument(null);
    setVision(null);
    setPreview("");
  }

  async function confirm() {
    if (!preview.trim() || overLimit || disabled || confirming) return;
    const trimmed = preview.trim();
    const bodyText = purpose === "references" && selection === "references" && document?.references
      ? document.text.slice(0, document.references.start).trim()
      : "";
    const filename = document?.metadata.filename;
    const rawRefsText = document?.references?.text.trim();
    if (bodyText && onImportManuscript && filename) {
      const resetAtStart = resetKeyRef.current;
      setConfirming(true);
      try {
        const [{ parseReferenceList }, { extractInTextCitations }] = await Promise.all([
          import("@/lib/verify/extract"),
          import("@/lib/documents/in-text"),
        ]);
        if (resetKeyRef.current !== resetAtStart) return;
        const { previewRefs, sourceRefs, sourceText, totalImportedRefs } = resolveManuscriptBaseline(
          trimmed,
          rawRefsText,
          parseReferenceList,
        );
        const citations = extractInTextCitations(bodyText, previewRefs);
        onImportManuscript({
          referencesText: trimmed,
          bodyText,
          filename,
          sourceText,
          sourceRefs,
          totalImportedRefs,
          citationCount: citations.length,
        });
        discard();
        setNotice(manuscriptImportNotice(citations.length));
      } finally {
        setConfirming(false);
      }
      return;
    }
    onImport(trimmed, filename);
    discard();
    setNotice(
      purpose === "references"
        ? "已将确认的文字填入参考文献框；请再开始核验。"
        : "已将确认的文字填入证据框，来源为用户提供；请再开始证据核查。",
    );
  }

  const warnings = document?.warnings ?? vision?.warnings ?? [];
  const ghost = "inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[13.5px] text-ink-soft transition hover:bg-paper-deep/80 hover:text-ink focus-visible:outline-2 focus-visible:outline-seal disabled:cursor-not-allowed disabled:opacity-45";
  const fileHint = `支持 PDF（最多 100 页）、Word（.docx）、TXT，最多 ${UPLOAD_LIMIT_MIB} MiB。在本站服务器提取文字，不调用 AI；确认预览后才填入，原文件不保存。`;
  const imageHint = `截图或手机照片，最多 ${MAX_IMAGES} 张、合计 ${UPLOAD_LIMIT_MIB} MiB。图片会发给 DeepSeek 视觉模型转写，确认后才填入；也可以直接在输入框里粘贴截图。`;
  // 根节点不占位（contents）：按钮排进父级工具条，状态和预览用 basis-full 换到工具条下方整宽显示
  return (
    <div ref={root} className="contents">
      <span data-tour={tourId} className="inline-flex flex-wrap items-center gap-0.5">
        <input id={`${id}-file`} ref={input} type="file" accept=".pdf,.docx,.txt" disabled={disabled || !!busy} className="sr-only" aria-label={purpose === "references" ? "选择参考文献文件" : "选择证据文件"} onChange={event => { const file = event.target.files?.[0]; if (file) void upload(file); event.target.value = ""; }} />
        <button type="button" disabled={disabled || !!busy} onClick={() => input.current?.click()} title={fileHint} className={ghost}>
          <IconClip className="text-[16px]" />
          {busy === "document" ? "正在提取文字…" : "导入文件"}
        </button>
        {/* 参考文献模式下首屏即固定占位，避免 /api/vision 返回后再插入按钮导致移动端工具条换行与 CLS 抖动 */}
        {showImageSlot && <>
          <input id={`${id}-image`} ref={imageInput} type="file" accept={IMAGE_ACCEPT} multiple disabled={disabled || !allowImages || !!busy} className="sr-only" aria-label="选择参考文献图片" onChange={event => { const files = [...(event.target.files ?? [])]; if (files.length) void recognize(files); event.target.value = ""; }} />
          <button
            type="button"
            disabled={disabled || !allowImages || !!busy}
            onClick={() => imageInput.current?.click()}
            title={visionStatus === "unavailable" ? "当前环境未配置视觉模型，暂不可用；可使用“导入文件”或直接粘贴文字" : imageHint}
            className={ghost}
          >
            <IconCamera className="text-[16px]" />
            {busy === "vision" ? "正在识别图片…" : "截图识别"}
          </button>
        </>}
        {busy && <button type="button" onClick={() => controller.current?.abort()} className="px-2 py-1 text-[13px] text-seal underline underline-offset-4">取消</button>}
      </span>
      {(busy === "vision" || busy === "pdf-render" || error || notice || document || vision || scannedPdf || scannedPages) && <div className="order-last basis-full space-y-2">
        {busy === "vision" && <p role="status" className="text-[13px] leading-6 text-ink-soft">DeepSeek 正在逐条转写图片中的参考文献，通常需要 5–15 秒<span className="animate-blink">▍</span></p>}
        {busy === "pdf-render" && <p role="status" className="text-[13px] leading-6 text-ink-soft">正在浏览器本地将扫描版 PDF 末尾页面渲染为图片…<span className="animate-blink">▍</span></p>}
        {error && <p role="alert" className="text-[13px] leading-6 text-seal">{error}</p>}
        {scannedPdf && !busy && (
          <div className="enter flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber/35 bg-amber/[0.06] px-4 py-2.5 text-[12.5px] text-ink-soft">
            <span>检测到无文字层的扫描版 PDF，可直接在浏览器将末尾参考文献页转为图片后识别（无需手动截图）。</span>
            <button
              type="button"
              onClick={() => void renderScannedPages(scannedPdf)}
              className="rounded-full bg-seal px-3.5 py-1 text-[12.5px] font-semibold text-card transition hover:bg-seal-deep"
            >
              自动渲染页面并选页识别
            </button>
          </div>
        )}
        {scannedPages && (
          <div className="enter space-y-3 rounded-xl border border-rule bg-paper/70 p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-[13px] font-semibold text-ink">
                扫描版 PDF 选页识别 · 共 {scannedPages.totalPages} 页（已渲染末尾 {scannedPages.pages.length} 页）
              </p>
              <span className="text-[12px] text-ink-faint">请勾选含参考文献的页面（最多 {MAX_IMAGES} 页，已选 {scannedPages.selected.length} 页）</span>
            </div>
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
              {scannedPages.pages.map((page) => {
                const picked = scannedPages.selected.includes(page.pageNumber);
                return (
                  <button
                    key={page.pageNumber}
                    type="button"
                    onClick={() => toggleScannedPage(page.pageNumber)}
                    className={`overflow-hidden rounded-lg border p-1.5 text-left transition ${
                      picked ? "border-seal bg-seal/5 ring-2 ring-seal/25" : "border-rule bg-card hover:border-ink/30"
                    }`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={page.previewUrl} alt={`第 ${page.pageNumber} 页`} className="h-32 w-full rounded bg-white object-contain" />
                    <p className={`mt-1.5 text-center font-mono text-[11.5px] ${picked ? "font-semibold text-seal" : "text-ink-faint"}`}>
                      {picked ? "✓ " : ""}第 {page.pageNumber} 页
                    </p>
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={!scannedPages.selected.length || !!busy}
                onClick={() => {
                  const files = scannedPages.pages.filter((p) => scannedPages.selected.includes(p.pageNumber)).map((p) => p.file);
                  if (files.length) void recognize(files);
                }}
                className="rounded-full bg-seal px-4 py-1.5 text-[13px] font-semibold text-card transition hover:bg-seal-deep disabled:opacity-40"
              >
                识别选中页的参考文献（{scannedPages.selected.length} 页）
              </button>
              <button type="button" onClick={() => setScannedPages(null)} className="rounded-full border border-rule px-4 py-1.5 text-[13px] text-ink-soft hover:border-ink/30">
                取消选页
              </button>
            </div>
          </div>
        )}
        {notice && <p role="status" className="text-[13px] leading-6 text-jade">{notice}</p>}
        {(document || vision) && <div className="enter space-y-3 rounded-xl border border-rule bg-paper/70 p-4">
          {document && <>
            <div>
              <p className="break-all text-[13px] font-semibold text-ink">{document.metadata.filename}</p>
              <p className="mt-0.5 text-[12px] text-ink-faint">{document.metadata.format.toUpperCase()} · {document.metadata.pageCount ? `${document.metadata.pageCount} 页 · ` : ""}{document.metadata.characterCount.toLocaleString()} 字符 · 在本站服务器提取，不调用 AI，原文件不保存</p>
            </div>
            {document.hidden && <HiddenTextNotice report={document.hidden} format={document.metadata.format} />}
            <fieldset disabled={disabled} className="flex flex-wrap gap-x-4 gap-y-2 text-[13px] text-ink-soft">
              <legend className="mb-2 text-[13px] font-semibold text-ink">选择导入范围</legend>
              <label className="flex items-center gap-1.5"><input type="radio" name={`${id}-range`} checked={selection === "full"} onChange={() => select("full")} className="accent-seal" />全文文字</label>
              <label className={`flex items-center gap-1.5 ${document.references ? "" : "opacity-50"}`}><input type="radio" name={`${id}-range`} checked={selection === "references"} disabled={!document.references || disabled} onChange={() => select("references")} className="accent-seal" />参考文献区域{!document.references && "（未识别）"}</label>
            </fieldset>
          </>}
          {vision && <div>
            <p className="text-[13px] font-semibold text-ink">图片识别 · {vision.thumbs.length} 张图片 · 识别出 {vision.entries.length} 条</p>
            <p className="mt-0.5 text-[12px] text-ink-faint">由 DeepSeek 视觉模型（{vision.model}）逐字转写；点击缩略图可查看原图</p>
            <div className="mt-2 flex gap-2 overflow-x-auto pb-1">
              {vision.thumbs.map((src, i) => (
                <a key={src} href={src} target="_blank" rel="noreferrer" className="shrink-0">
                  {/* 本地 blob 地址的临时预览，不经过 next/image 优化 */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={src} alt={`第 ${i + 1} 张原图`} className="h-28 rounded-md border border-rule bg-white object-contain" />
                </a>
              ))}
            </div>
          </div>}
          <div>
            <label htmlFor={`${id}-preview`} className="mb-1.5 block text-[13px] text-ink-soft">{vision ? "识别结果 · 请对照原图逐条核对，可直接修改" : "文字预览 · 可编辑或删除不需要的部分"}</label>
            <textarea id={`${id}-preview`} value={preview} disabled={disabled} onChange={event => setPreview(event.target.value)} spellCheck={false} rows={10} className="block w-full resize-y rounded-lg border border-rule bg-card p-3 font-serif text-[13px] leading-6 text-ink outline-none focus:border-seal" />
            <p className={`mt-1 text-[12px] ${overLimit ? "text-seal" : "text-ink-faint"}`}>{preview.length.toLocaleString()} / {limit.toLocaleString()} 字符{overLimit ? "，请删减预览内容后确认；不会自动截断。" : ""}</p>
          </div>
          {warnings.length > 0 && <ul className="list-disc space-y-1 pl-4 text-[12px] leading-5 text-ink-faint">{warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
          <p className="text-[12px] leading-5 text-ink-soft">确认后将替换{purpose === "references" ? "参考文献" : "证据"}输入框现有内容。{document ? "切换范围会重新载入该范围文字。" : ""}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void confirm()} disabled={disabled || overLimit || !preview.trim() || confirming} className="rounded-full bg-seal px-4 py-1.5 text-[13px] font-semibold text-card transition hover:bg-seal-deep disabled:cursor-not-allowed disabled:opacity-40">确认并填入{purpose === "references" ? "参考文献" : "证据"}</button>
            <button type="button" onClick={discard} className="rounded-full border border-rule px-4 py-1.5 text-[13px] text-ink-soft transition hover:border-ink/30">放弃预览</button>
          </div>
        </div>}
      </div>}
    </div>
  );
}
