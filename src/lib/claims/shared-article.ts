import type { FullText } from "./fulltext";
import type { ArticleReader } from "./verified-race";

type Outcome =
  | { ok: true; value: FullText | null }
  | { ok: false; error: unknown };
type Subscriber = (outcome: Outcome) => void;
interface Flight {
  startedAt: number;
  controller: AbortController;
  subscribers: Set<Subscriber>;
}

// Coalesce bursts only. A late caller must get a fresh network budget, not
// inherit a near-expired deadline from an unrelated earlier visitor.
const JOIN_WINDOW_MS = 1_000;

export function shareArticle(read: ArticleReader) {
  const active = new Map<string, Flight>();
  return function shared(
    doi: string, parent?: AbortSignal,
  ): Promise<FullText | null> {
    return new Promise<FullText | null>((resolve, reject) => {
      parent?.throwIfAborted();
      const now = Date.now();
      const prior = active.get(doi);
      const existing = prior && now >= prior.startedAt && now - prior.startedAt < JOIN_WINDOW_MS ? prior : undefined;
      const flight: Flight = existing ?? {
        startedAt: now,
        controller: new AbortController(),
        subscribers: new Set<Subscriber>(),
      };

      function deliver(outcome: Outcome) {
        if (!flight.subscribers.delete(deliver)) return;
        parent?.removeEventListener("abort", leave);
        if (!outcome.ok) {
          reject(outcome.error);
          return;
        }
        try {
          resolve(outcome.value === null
            ? null : structuredClone(outcome.value));
        } catch (error) {
          reject(error);
        }
      }

      function leave() {
        deliver({ ok: false, error: parent?.reason });
        if (flight.subscribers.size === 0) {
          if (active.get(doi) === flight) active.delete(doi);
          flight.controller.abort();
        }
      }

      flight.subscribers.add(deliver);
      parent?.addEventListener("abort", leave, { once: true });
      if (existing) return;
      active.set(doi, flight);

      function finish(outcome: Outcome) {
        if (active.get(doi) === flight) active.delete(doi);
        for (const notify of flight.subscribers) notify(outcome);
      }

      const start = async () => read(doi, flight.controller.signal);
      void start().then(
        value => finish({ ok: true, value }),
        error => finish({ ok: false, error }),
      );
    });
  };
}
