// Client-side only. 按需动态加载 pdfjs-dist，将无文字层的扫描版 PDF 末尾若干页渲染为图片，
// 供用户勾选参考文献页后直接送入视觉识别接口（零首屏体积开销，不依赖外部 CDN）。

export interface RenderedPdfPage {
  pageNumber: number;
  width: number;
  height: number;
  file: File;
  previewUrl: string;
}

const MAX_PREVIEW_PAGES = 6;
const TARGET_MAX_EDGE = 1600;

/**
 * 渲染扫描版 PDF 的末尾最多 6 页（参考文献通常位于论文末尾）。
 * 若总页数超过 6 页，默认渲染最后 6 页并标明真实页码。
 */
export async function renderScannedPdfTailPages(pdfFile: File): Promise<{ totalPages: number; pages: RenderedPdfPage[] }> {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";

  const bytes = new Uint8Array(await pdfFile.arrayBuffer());
  const task = pdfjs.getDocument({ data: bytes, verbosity: 0 });
  const doc = await task.promise;
  const totalPages = doc.numPages;
  const startPage = Math.max(1, totalPages - MAX_PREVIEW_PAGES + 1);
  const pages: RenderedPdfPage[] = [];

  try {
    for (let pageNumber = startPage; pageNumber <= totalPages; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const baseViewport = page.getViewport({ scale: 1 });
      const scale = Math.min(2, TARGET_MAX_EDGE / Math.max(baseViewport.width, baseViewport.height, 1));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const context = canvas.getContext("2d");
      if (!context) continue;
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: context, viewport }).promise;

      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("页面渲染失败"))), "image/jpeg", 0.9),
      );
      const file = new File([blob], `${pdfFile.name.replace(/\.pdf$/i, "")}-p${pageNumber}.jpg`, { type: "image/jpeg" });
      pages.push({
        pageNumber,
        width: canvas.width,
        height: canvas.height,
        file,
        previewUrl: URL.createObjectURL(blob),
      });
    }
  } finally {
    await task.destroy().catch(() => {});
  }

  return { totalPages, pages };
}
