import type { ReferenceSection } from "./types";

const HWS = String.raw`[ \t\u00a0\u3000]`;
const spacedZh = (phrase: string) => [...phrase].join(`${HWS}*`);

/** 折叠汉字之间的横向空白（如 "参 考 文 献" / "致　谢"），保留拉丁词间空格。 */
export function normalizeHeadingWhitespace(line: string): string {
  return line
    .replace(/[\u00a0\u3000\t ]+/g, " ")
    .replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, "")
    .trim();
}

const sectionNumber = String.raw`(?:(?:\d+(?:\.\d+)*[.、．]?|[一二三四五六七八九十]+[、．.]|第${HWS}*[一二三四五六七八九十\d]+${HWS}*章)${HWS}*)?`;

export const REFERENCE_HEADING = new RegExp(
  `^${HWS}*${sectionNumber}(${spacedZh("参考文献")}|${spacedZh("引用文献")}|${spacedZh("参考资料")}|references|bibliography|works cited)${HWS}*[:：]?${HWS}*$`,
  "i",
);

const THESIS_PUBLICATION_HEADING = String.raw`(?:(?:攻读(?:硕士|博士|研究生|专业)?学位|在学|在读)期间(?:发表|取得|完成|参与|获得)?的?(?:主要)?(?:学术)?(?:论文|科研成果|学术成果|研究成果)(?:(?:[及与和、]|以及)(?:主要)?(?:学术)?(?:论文|科研成果|学术成果|研究成果|获奖情况|专利))*(?:情况|目录|列表)?|发表的?学术论文(?:(?:[及与和、]|以及)(?:科研成果|研究成果|专利))?(?:目录|情况)?)`;

export const REFERENCE_END_HEADING = new RegExp(
  `^${HWS}*${sectionNumber}(?:(?:${spacedZh("附录")}(?:${HWS}*[A-Z一二三四五六七八九十\\d])?|appendix(?:${HWS}+[A-Z\\d])?)(?:[.:：、]${HWS}+.{1,100}|[：、].{1,100}|${HWS}+.{1,100})?|${spacedZh("致谢")}|${spacedZh("鸣谢")}|${spacedZh("谢辞")}|${spacedZh("作者简介")}|${spacedZh("个人简历")}|${spacedZh("注释")}|${spacedZh("脚注")}|${THESIS_PUBLICATION_HEADING}|appendices|acknowledg(?:e)?ments?|endnotes|footnotes|notes|supporting information|supplementary (?:materials?|information))${HWS}*[:：]?${HWS}*$`,
  "i",
);

export function isReferenceHeading(line: string): boolean {
  return REFERENCE_HEADING.test(normalizeHeadingWhitespace(line));
}

export function isReferenceEndHeading(line: string): boolean {
  return REFERENCE_END_HEADING.test(normalizeHeadingWhitespace(line));
}

export function extractReferenceSection(text: string): ReferenceSection | null {
  let headingMatch: { start: number; contentStart: number; heading: string } | null = null;
  const lines: { start: number; end: number; raw: string }[] = [];

  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? text.length : nl;
    const raw = text.slice(pos, lineEnd).replace(/\r$/, "");
    lines.push({ start: pos, end: lineEnd, raw });
    const normalized = normalizeHeadingWhitespace(raw);
    const m = REFERENCE_HEADING.exec(normalized);
    if (m) {
      headingMatch = {
        start: pos,
        contentStart: lineEnd,
        heading: normalizeHeadingWhitespace(m[1]),
      };
    }
    if (nl === -1) break;
    pos = nl + 1;
  }

  if (!headingMatch) return null;

  let end = text.length;
  for (const line of lines) {
    if (line.start < headingMatch.contentStart) continue;
    if (isReferenceEndHeading(line.raw)) {
      end = line.start;
      break;
    }
  }

  const selected = text.slice(headingMatch.contentStart, end).replace(/^\[第 \d+ 页\]\s*$/gm, "").trim();
  return selected
    ? { text: selected, heading: headingMatch.heading, start: headingMatch.start, end }
    : null;
}
