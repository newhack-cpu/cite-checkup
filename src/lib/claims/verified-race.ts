import type { FullText } from "./fulltext";

export type ArticleReader = (
  doi: string, signal: AbortSignal,
) => Promise<FullText | null>;

const HEAD_START_MS = 1_500;

/** Only pass readers that independently verify the requested article. */
export async function raceVerifiedArticles(
  doi: string,
  parent: AbortSignal | undefined,
  primary: ArticleReader,
  backup: ArticleReader,
  third?: ArticleReader,
): Promise<FullText | null> {
  parent?.throwIfAborted();
  const done = new AbortController();
  const signal = parent
    ? AbortSignal.any([parent, done.signal])
    : done.signal;
  const readers = third ? [primary, backup, third] : [primary, backup];
  const pending: Promise<FullText>[] = [];
  const missing = new Error("No matching article");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interrupt!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = () => reject(signal.reason);
    signal.addEventListener("abort", interrupt, { once: true });
  });

  async function checked(read: ArticleReader): Promise<FullText> {
    signal.throwIfAborted();
    const value = await read(doi, signal);
    if (value === null) throw missing;
    return value;
  }

  try {
    for (const read of readers) {
      signal.throwIfAborted();
      pending.push(checked(read));
      // Retain every attempt, including earlier transport failures.
      const hit = Promise.any(pending);
      const contenders: Promise<FullText | null>[] = [interrupted];
      if (pending.length < readers.length) {
        contenders.push(hit.catch(() => null));
        contenders.push(new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), HEAD_START_MS);
        }));
      } else {
        contenders.push(hit);
      }
      const value = await Promise.race(contenders);
      clearTimeout(timer);
      timer = undefined;
      signal.throwIfAborted();
      if (value) return value;
    }
    return null;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AggregateError &&
        error.errors.every(cause => cause === missing)) return null;
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
    done.abort();
  }
}
