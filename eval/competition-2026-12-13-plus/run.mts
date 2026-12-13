import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { checkClaim } from "../../src/lib/claims";
import { matchesEvidence } from "../../src/lib/claims/provenance";
import type { ClaimInput, ClaimVerdict } from "../../src/lib/claims/types";

type Question = { id: string; input: ClaimInput; expected: ClaimVerdict };
type Paper = { id: string; text: string; cases: { claim: string; expected: ClaimVerdict; anchor: string }[] };
type RealQuestion = { id: string; doi: string; claim: string; expected: ClaimVerdict };

const [folder, name = "heldout"] = process.argv.slice(2);
const files = {
  field: ["field.json", "65cbdbac26e17bce568d8f9c26093d58378dcb100c1cc1667f56bf65fcbb9529"],
  limits: ["limits.json", "f72c078a2331414c53f39ce6c44fe7c2f0aa65bb6b0c835561e0e16d221b6d5e"],
  heldout: ["heldout.json", "6e016196ef95bbde3200cd955bf81f7544400139f414b29bb01655f169a30e74"],
  newset: ["newset.json", "83738b4b2d377f73c19557b10b0656ca3510463bbb349f02176061c5c895368c"],
  fresh: ["fresh.json", "1527b4236091e8fd1f018c42b64ce109d76217589a924c37c983ddf668466e56"],
  transfer: ["../competition-2026-12-13/transfer.json", "c50d924737301f77525ffafef073b638b428bfa01c8557af96ee2e93b520df73"],
  regression: ["../competition-2026-12-13/regression.json", "b1eeab651c564f09c015c90185ec865c9fa602698ec1ba5816ba06c96a9b0302"],
} as const;
if (!folder || !Object.hasOwn(files, name)) throw new Error("Use a new output directory and an existing evaluation name");
const [path, hash] = files[name as keyof typeof files];
const source = readFileSync(join(import.meta.dirname, path), "utf8").replaceAll("\r\n", "\n");
if (createHash("sha256").update(source).digest("hex") !== hash) throw new Error("Fixture changed");
const rows: Question[] = name === "heldout" || name === "newset" || name === "limits"
  ? (JSON.parse(source) as Paper[]).flatMap(p => p.cases.map(({ claim, anchor, expected }, i) => {
    if (!p.text.includes(anchor)) throw new Error("Missing evidence anchor");
    return { id: p.id + "-" + (i + 1), input: { claim, evidenceText: p.text }, expected };
  }))
  : (JSON.parse(source) as RealQuestion[]).map(({ id, claim, doi, expected }) => ({ id, expected, input: { claim, doi } }));
if (rows.some(r => !/^[a-z0-9_-]+$/i.test(r.id)) || new Set(rows.map(r => r.id)).size !== rows.length) throw new Error("Invalid ids");

try { process.loadEnvFile(".env.local"); } catch { /* Credentials may be supplied through the process environment. */ }
mkdirSync(folder);
const data = [];
for (const { id, input, expected } of rows) {
  const started = Date.now();
  const result = await checkClaim(input);
  const located = result.citations.filter(c => result.chunks.some(k => k.id === c.chunkId && k.sourceId === c.sourceId &&
    c.start >= k.start && c.end <= k.end && k.text.slice(c.start - k.start, c.end - k.start) === c.quote)).length;
  const valid = matchesEvidence(input, result);
  const summary = { id, expected, actual: result.verdict, correct: valid && result.verdict === expected,
    complete: result.status === "complete", error: result.errorCode, source: result.source?.kind,
    scope: result.source?.scope, quotes: result.citations.length, located, valid, model: result.model,
    parts: result.parts?.length ?? 0, elapsedMs: Date.now() - started };
  data.push(summary);
  writeFileSync(join(folder, id + ".json"), JSON.stringify({ hash, summary, result }, null, 2), { flag: "wx" });
  console.log(JSON.stringify(summary));
}
writeFileSync(join(folder, "summary.json"), JSON.stringify({ hash, rows: data }, null, 2) + "\n", { flag: "wx" });
