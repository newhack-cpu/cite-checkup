import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { extractInTextCitations } from "@/lib/documents/in-text";
import { parseReferenceList } from "@/lib/verify/extract";
import type { RefResult } from "@/lib/verify/types";
import { ManuscriptPanel } from "./manuscript-panel";
import { ResultCard } from "./result-card";

it("shows the printed number on each card and offers each grouped source without borrowing an unsafe DOI", () => {
  const refs = parseReferenceList("[8] Baker. First paper. 2021. doi:10.1000/safe\n[4] Jones. Second paper. 2020. doi:10.1000/wrong");
  const body = "A joint analysis showed a higher proportion in the second group [4,8].";
  const citations = extractInTextCitations(body, refs);
  const results = new Map<number, RefResult>(refs.map((ref, i) => [ref.index, {
    index: ref.index, raw: ref.raw, parsed: ref, verdict: i ? "not_found" : "verified", summary: "", confidence: 0,
    fields: [], issues: [], steps: [], notes: [],
  }]));
  const html = renderToStaticMarkup(createElement(ManuscriptPanel, {
    title: "Test manuscript", body, refs, results, citations, onFocusRef() {}, onCheckClaim() {}, onClear() {},
  }));
  expect(html).toMatch(/<option value="1" selected="">\[8\] 10\.1000\/safe<\/option>/);
  expect(html).toMatch(/<option value="2">\[4\].*?需提供原文<\/option>/);
  const card = renderToStaticMarkup(createElement(ResultCard, { refItem: refs[1], result: results.get(2), onCheckClaim() {} }));
  expect(card).toContain('id="ref-card-2"');
  expect(card).toContain(">[4]</span>");
  expect(card).not.toContain("核查论断");
});
