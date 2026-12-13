import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ClaimCitation, EvidenceChunk } from "@/lib/claims/types";
import { ClaimEvidence } from "./claim-evidence";

it("highlights only the anchored occurrence, preserving overlapping UTF-16 spans and all original text", () => {
  const text = "📚A段 first；A段 second。";
  const start = text.lastIndexOf("A段");
  const chunk: EvidenceChunk = { id: "c2", sourceId: "s", text, start: 80, end: 80 + text.length, score: 1 };
  const cite = (from: number, to: number): ClaimCitation => ({
    sourceId: "s", chunkId: "c2", quote: text.slice(from, to), start: 80 + from, end: 80 + to,
  });
  const citations = [cite(start + 2, text.length - 1), cite(start, start + 4),
    { ...cite(0, start), sourceId: "other" }, { ...cite(0, 3), quote: "wrong" }];
  const html = renderToStaticMarkup(createElement(ClaimEvidence, { chunk, citations, idPrefix: "revision-evidence" }));
  expect(html).toContain('id="revision-evidence-c2"');
  const paragraph = html.split("<p ").at(-1)!.split("</p>")[0].replace(/^[^>]*>/, "");
  expect(paragraph.replace(/<[^>]*>/g, "")).toBe(text);
  expect(paragraph.split("<mark")[0]).toBe(text.slice(0, start));
  expect([...paragraph.matchAll(/<mark[^>]*>([^<]*)<\/mark>/g)].map(match => match[1]).join("")).toBe("A段 second");
});
