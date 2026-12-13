// No paper, name, DOI, timestamps or free-text input are accepted in a trial record.
export interface TrialCounts { total: number; flagged: number; elapsedMs: number }
export function trialRecord({ total, flagged, elapsedMs }: TrialCounts, form: FormData) {
  const role = form.get("role");
  const confirmed = form.get("confirmed");
  const again = form.get("again");
  const manual = form.get("manual");
  if (form.get("original") !== "yes" || (role !== "教师" && role !== "学生") ||
      !Number.isSafeInteger(total) || total < 1 || !Number.isSafeInteger(flagged) || flagged < 0 || flagged > total ||
      !Number.isFinite(elapsedMs) || elapsedMs <= 0 || typeof confirmed !== "string" || !/^\d+$/.test(confirmed) ||
      Number(confirmed) > flagged || typeof again !== "string" || !/^[1-5]$/.test(again)) return null;
  if (manual && (total < 5 || typeof manual !== "string" || !/^\d+(\.\d{1,2})?$/.test(manual) ||
      Number(manual) <= 0 || Number(manual) > 1440)) return null;
  const header = ["身份", "参考文献条数", "手工核对5条用时(分钟)", "工具本批用时(秒)", "工具标出的条数", "其中确实有问题的条数", "再用意愿(1-5)"];
  const values = [role, total, manual ? Number(manual) : "", (elapsedMs / 1000).toFixed(3), flagged, Number(confirmed), Number(again)];
  return "\uFEFF" + header.join(",") + "\r\n" + values.join(",") + "\r\n";
}
