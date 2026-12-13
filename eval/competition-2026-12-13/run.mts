// Run from the project root with node --import tsx eval/competition-2026-12-13/run.mts <fresh-output-dir>
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { checkClaim } from "../../src/lib/claims";
import type { ClaimInput } from "../../src/lib/claims/types";

const folder = import.meta.dirname;
const output = process.argv[2];
if (!output) throw new Error("Choose a new output folder for each run");
try { process.loadEnvFile(".env.local"); } catch { /* may be supplied through environment */ }
const fixture = readFileSync(join(folder, "cases.json"), "utf8").replaceAll("\r\n", "\n");
const hash = createHash("sha256").update(fixture).digest("hex");
if (hash !== "703664671f37633cc0c9d19798a0cf7ce461c5bdd647baa38c539d998a368c26") throw new Error("Fixture changed");
type Row = { id: string; expected: string; input: ClaimInput };
type Paper = { id: string; text: string; cases: { claim: string; expected: string; anchor: string }[] };
const synthetic: Row[] = (JSON.parse(fixture) as Paper[]).flatMap(p => p.cases.map((c, i) => {
  if (!p.text.includes(c.anchor)) throw new Error("Anchor mismatch");
  return { id: p.id + "-" + (i + 1), expected: c.expected, input: { claim: c.claim, evidenceText: p.text } };
}));
const transfer = process.argv[3] === "--transfer";
const doiFixture = readFileSync(join(folder, transfer ? "transfer.json" : "regression.json"), "utf8").replaceAll("\r\n", "\n");
const doiHash = createHash("sha256").update(doiFixture).digest("hex");
if (transfer && doiHash !== "c50d924737301f77525ffafef073b638b428bfa01c8557af96ee2e93b520df73") throw new Error("Transfer set changed");
const regression: Row[] = JSON.parse(doiFixture)
  .map(({ id, expected, doi, claim }: {id: string; expected: string; doi: string; claim: string}) =>
    ({ id, expected, input: { claim, doi } }));
mkdirSync(output);
async function run(rows: Row[]) {
  for (const { input, id, expected } of rows) {
    const start = Date.now();
    const r = await checkClaim(input);
    const located = r.citations.filter(c => r.chunks.some(k => k.id === c.chunkId && k.sourceId === c.sourceId &&
      c.start >= k.start && c.end <= k.end && k.text.slice(c.start - k.start, c.end - k.start) === c.quote)).length;
    const summary = { id, expected, actual: r.verdict, complete: r.status === "complete", error: r.errorCode,
      correct: r.status === "complete" && r.verdict === expected, elapsedMs: Date.now() - start, model: r.model,
      source: r.source?.kind, quotes: r.citations.length, located, parts: r.parts?.length ?? 0 };
    writeFileSync(join(output, id + ".json"), JSON.stringify({ hash: input.doi ? doiHash : hash, summary, result: r }, null, 2), { flag: "wx" });
    console.log(JSON.stringify(summary));
  }
}
if (transfer) await run(regression);
else await Promise.all([run(regression), run(synthetic)]);
