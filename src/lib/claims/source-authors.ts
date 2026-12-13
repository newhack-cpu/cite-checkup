import { record } from "./request";

export const MAX_AUTHORS = 24;
export const MAX_AUTHOR_CHARS = 120;

/** Preserve author positions. Missing or oversized rows end the known prefix. */
export function orderedAuthors(rows: unknown, getName: (row: Record<string, unknown>) => unknown): string[] | undefined {
  if (!Array.isArray(rows)) return;
  const authors: string[] = [];
  for (const row of rows.slice(0, MAX_AUTHORS)) {
    const raw = record(row) ? getName(row) : undefined;
    if (typeof raw !== "string") break;
    const name = raw.replace(/\s+/g, " ").trim();
    if (name.length > MAX_AUTHOR_CHARS || !/\p{L}/u.test(name)) break;
    authors.push(name);
  }
  return authors.length ? authors : undefined;
}

export function personalName(given: unknown, family: unknown): string | undefined {
  if (typeof family !== "string" || !family.trim()) return;
  return typeof given === "string" && given.trim() ? `${given.trim()} ${family.trim()}` : family.trim();
}
