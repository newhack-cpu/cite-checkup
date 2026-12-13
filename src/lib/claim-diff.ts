type DiffPart = { text: string; changed: boolean };
type ClaimDiff = { before: DiffPart[]; after: DiffPart[] };

const MAX_GRAPHEMES = 2000;
const MAX_CODE_UNITS = 4000;

function whole(before: string, after: string): ClaimDiff {
  const changed = before !== after;
  return {
    before: before ? [{ text: before, changed }] : [],
    after: after ? [{ text: after, changed }] : [],
  };
}

function tokenize(text: string): string[] | null {
  // 先确定合法字素边界，词元只能在这些位置结束。
  const ends: number[] = [];
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const segmenter = new Intl.Segmenter("zh", { granularity: "grapheme" });
    for (const { index, segment } of segmenter.segment(text)) {
      ends.push(index + segment.length);
      if (ends.length > MAX_GRAPHEMES) return null;
    }
  } else {
    // 旧运行时只细分简单字符，复杂 Unicode 交给整段降级。
    if (/[^\t\r\n\x20-\x7e\u3400-\u9fff\uff01-\uff5e、。]/u.test(text)) {
      return null;
    }
    for (let i = 0; i < text.length; ) {
      i += text[i] === "\r" && text[i + 1] === "\n" ? 2 : 1;
      ends.push(i);
      if (ends.length > MAX_GRAPHEMES) return null;
    }
  }

  // 数字、正负号、小数、指数和紧邻的百分号作为同一个词元。
  // 百分号前允许水平空白，不能跨行吞并。
  const digit = "[0-9０-９]";
  const sign = "[+＋−－-]?";
  const integer = `(?:${digit}{1,3}(?:,${digit}{3})+(?!${digit})|${digit}+)`;
  const decimal = `(?:${integer}(?:[.．]${digit}+)?|[.．]${digit}+)`;
  const exponent = `(?:[eE]${sign}${digit}+)?`;
  const percent = "(?:[ \\t\\u00a0\\u202f]*[%％‰‱])?";
  const word = new RegExp(
    `${sign}${decimal}${exponent}${percent}|[A-Za-z]+|不超过|不少于|不低于|不高于|至少|至多|超过|低于|高于|等于|恰好|达到`,
    "y",
  );

  const tokens: string[] = [];
  let start = 0;
  for (let i = 0; i < ends.length; i++) {
    word.lastIndex = start;
    // 10-20% 里的连接号是区间分隔符，-10--5 中的两个负号仍与数值一起比较。
    const separator = start > 0 && /[-－−+＋]/u.test(text[start]) && /[0-9０-９%％‰‱]/u.test(text[start - 1]);
    if (!separator && word.test(text)) {
      // 正则若命中字素内部，扩展到完整字素末尾。
      while (ends[i] < word.lastIndex) i++;
    }
    const end = ends[i];
    tokens.push(text.slice(start, end));
    start = end;
  }
  return tokens;
}

function group(tokens: string[], flags: Uint8Array): DiffPart[] {
  const parts: DiffPart[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const changed = flags[i] === 1;
    const last = parts[parts.length - 1];
    if (last && last.changed === changed) {
      last.text += tokens[i];
    } else {
      parts.push({ text: tokens[i], changed });
    }
  }
  return parts;
}

export function claimDiff(before: string, after: string): ClaimDiff {
  if (
    before === after || !before || !after ||
    before.length > MAX_CODE_UNITS || after.length > MAX_CODE_UNITS
  ) {
    return whole(before, after);
  }

  const a = tokenize(before);
  const b = tokenize(after);
  if (a === null || b === null) return whole(before, after);

  // 去掉相同前后缀，仅为中间区域建立 LCS 表。
  let head = 0;
  let endA = a.length;
  let endB = b.length;
  while (head < endA && head < endB && a[head] === b[head]) head++;
  while (endA > head && endB > head && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const width = endB - head + 1;
  const lcs = new Uint16Array((endA - head + 1) * width);
  const index = (i: number, j: number) => (i - head) * width + j - head;
  for (let i = endA - 1; i >= head; i--) {
    for (let j = endB - 1; j >= head; j--) {
      const k = index(i, j);
      lcs[k] = a[i] === b[j]
        ? 1 + lcs[k + width + 1]
        : Math.max(lcs[k + width], lcs[k + 1]);
    }
  }

  const removed = new Uint8Array(a.length);
  const added = new Uint8Array(b.length);
  let i = head;
  let j = head;
  while (i < endA && j < endB) {
    const k = index(i, j);
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (lcs[k + width] >= lcs[k + 1]) {
      // 等长路径优先删除旧词元，保证重复文本的对齐结果稳定。
      removed[i++] = 1;
    } else {
      added[j++] = 1;
    }
  }
  removed.fill(1, i, endA);
  added.fill(1, j, endB);
  return { before: group(a, removed), after: group(b, added) };
}
