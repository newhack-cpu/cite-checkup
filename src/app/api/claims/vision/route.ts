// 多模态图表/表格论断核查接口：接收正文论断与 1–2 张论文图表截图，返回基于图像可见内容的核查结论与观测依据。
// 图片只在请求内存中处理，不落盘、不持久化；所有图片按文件头校验真实格式。
import { checkClientIp, WindowLimit } from "@/lib/check-limits";
import { checkVisualClaim, getVisualClaimStatus, VISUAL_CLAIM_LIMITS } from "@/lib/claims/vision-claim";
import { UPLOAD_LIMIT_MIB } from "@/lib/deployment-limits";
import { readBoundedForm } from "@/lib/documents/request";
import { DocumentImportError } from "@/lib/documents/types";
import { createRequestDeadline } from "@/lib/request-deadline";
import { sniffImage, type ImageFormat } from "@/lib/vision";

export const maxDuration = 90;
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const fail = (status: number, error: string) => Response.json({ error }, { status, headers });

const perIp = new WindowLimit(60_000, 4);
const perHour = new WindowLimit(3_600_000, 30, 1);
let active = 0;

export async function GET() {
  return Response.json(getVisualClaimStatus(), { headers });
}

export async function POST(request: Request) {
  const work = createRequestDeadline(request);
  let reserved = false;
  try {
    const status = getVisualClaimStatus();
    if (!status.available) return fail(503, `${status.provider} 尚未配置，暂时不能核查图表截图`);

    // 先校验请求格式、论断与图片魔数，再扣每分钟/每小时配额，避免无效 400/415 请求耗尽共享额度
    const form = await work.run(() => readBoundedForm(work.request, "请使用表单上传论断文字与 PNG、JPG、WebP 或 GIF 图片。"));
    const claimField = form.get("claim");
    const claim = typeof claimField === "string" ? claimField.trim() : "";
    if (!claim || claim.length > VISUAL_CLAIM_LIMITS.claimChars) {
      return fail(400, `请输入 1 至 ${VISUAL_CLAIM_LIMITS.claimChars} 字的正文论断`);
    }

    const imageEntries = form.getAll("image");
    if (!imageEntries.length || imageEntries.length > VISUAL_CLAIM_LIMITS.images || imageEntries.some((item) => !(item instanceof File))) {
      return fail(400, `请上传 1 至 ${VISUAL_CLAIM_LIMITS.images} 张图表或表格截图`);
    }

    const images: { bytes: Uint8Array; format: ImageFormat }[] = [];
    let totalBytes = 0;
    for (const item of imageEntries) {
      const bytes = new Uint8Array(await work.run(() => (item as File).arrayBuffer()));
      const format = sniffImage(bytes);
      if (!format) return fail(415, "只支持 PNG、JPG、WebP 和 GIF 图片；iPhone 的 HEIC 照片请先截图或转成 JPG");
      totalBytes += bytes.byteLength;
      if (totalBytes > VISUAL_CLAIM_LIMITS.totalBytes) {
        return fail(413, `图片合计超过 ${UPLOAD_LIMIT_MIB} MiB，请压缩后重试`);
      }
      images.push({ bytes, format });
    }

    if (active >= 2) return fail(429, "正在处理其他图表核查任务，请稍后再试");
    if (!perIp.take(checkClientIp(request))) return fail(429, "图表核查过于频繁（每分钟最多 4 次），请稍后再试");
    if (!perHour.take("all")) return fail(429, "本进程每小时 30 次图表核查限额已用完，请稍后再试");
    active++;
    reserved = true;

    const result = await work.run(() => checkVisualClaim(claim, images, { signal: work.signal }));
    return Response.json(result, { headers });
  } catch (error) {
    if (work.timedOut) return fail(504, "图表核查超时，尚未完成，请稍后重试");
    if (work.signal.aborted || (error instanceof Error && error.name === "AbortError")) return fail(499, "图表核查已取消");
    if (error instanceof DocumentImportError) return fail(error.status, error.message);
    return fail(500, "图表核查未完成，请稍后重试");
  } finally {
    work.dispose();
    if (reserved) active--;
  }
}
