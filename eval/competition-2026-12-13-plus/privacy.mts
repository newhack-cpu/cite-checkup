/** Same full text, two local previews. This never calls an LLM. A hit
 * requires one complete annotated sentence, ignoring whitespace only. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runClientPrivacyPrefilter } from "../../src/lib/claims/client-retrieval";
import { fetchDoiEvidence } from "../../src/lib/claims/sources";

const output = process.argv[2];
if (!output) throw new Error("Pass a new output file");
const input = readFileSync(join(import.meta.dirname, "../claims-retrieval/cases.json"), "utf8").replaceAll("\r\n", "\n");
const dataset: {
  documents: { id: string; doi: string }[];
  cases: { doc: string; lang: string; id: string; gold: string[]; claim: string }[];
} = JSON.parse(input);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const flat = (text: string) => text.replace(/\s+/gu, "");
const rows = [];
for (const doc of dataset.documents) {
  const article = await fetchDoiEvidence(doc.doi, AbortSignal.timeout(60_000));
  if (article.source.scope !== "full_text") throw new Error("Open full text required for " + doc.id);
  const text = article.text, articleHash = digest(text);
  for (const item of dataset.cases.filter(c => c.doc === doc.id)) {
    const hit = (excerpt: string) => item.gold.some(g => g.trim() && flat(excerpt).includes(flat(g)));
    const check = (lexicon: boolean) => {
      const preview = runClientPrivacyPrefilter(item.claim, text, lexicon);
      return { hit: hit(preview.selectedText), fallback: !!preview.zeroMatchFallback,
        supplemented: !!preview.localTranslation, selected: preview.selectedChunks, sent: preview.sentChars };
    };
    rows.push({ id: item.id, doc: item.doc, lang: item.lang, source: article.source.kind, articleHash,
      chars: text.length, foundInArticle: hit(text), original: check(false), current: check(true) });
  }
  console.log(doc.id, article.source.kind, text.length, "chars");
}
const summary = { cases: rows.length, located: rows.filter(r => r.foundInArticle).length,
  original: rows.filter(r => r.original.hit).length, current: rows.filter(r => r.current.hit).length,
  improved: rows.filter(r => !r.original.hit && r.current.hit).map(r => r.id),
  lost: rows.filter(r => r.original.hit && !r.current.hit).map(r => r.id) };
console.log(JSON.stringify(summary));
writeFileSync(output, JSON.stringify({ hash: digest(input), summary, rows }, null, 2) + "\n", { flag: "wx" });
