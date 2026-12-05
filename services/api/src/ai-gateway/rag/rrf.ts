/**
 * Reciprocal Rank Fusion: merges ranked lists from different indexes using
 * ranks only, so a vector distance and a BM25 score never have to be put on
 * the same scale.
 *
 *   score(d) = Σ_{lists containing d} 1 / (k + rank(d))      (rank starts at 1)
 *
 * k = 60 is the usual default: it keeps one list's top hit from drowning
 * everything a second list agrees on.
 */
export interface RankedList {
  name: string;
  ids: string[];
}

export interface FusedResult {
  id: string;
  score: number;
  /** 1-based rank of this id in each list that contains it. */
  ranks: Record<string, number>;
}

/** Highest score first; ties by the best (lowest) rank in any list, then by id. */
export function reciprocalRankFusion(lists: RankedList[], k = 60): FusedResult[] {
  const fused = new Map<string, FusedResult>();
  for (const list of lists) {
    list.ids.forEach((id, index) => {
      const entry = fused.get(id) ?? { id, score: 0, ranks: {} };
      if (entry.ranks[list.name] !== undefined) {
        return; // a duplicate in the same list counts once, at its first (best) rank
      }
      entry.ranks[list.name] = index + 1;
      entry.score += 1 / (k + index + 1);
      fused.set(id, entry);
    });
  }

  const bestRank = (r: FusedResult): number => Math.min(...Object.values(r.ranks));
  return [...fused.values()].sort(
    (a, b) =>
      b.score - a.score || bestRank(a) - bestRank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}
