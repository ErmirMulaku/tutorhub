/**
 * A small, hand-written BM25 (Okapi) keyword search over help-article chunks.
 * It complements the vector search: exact terms such as "5–10", "50%" or
 * "no-show" are matched literally, where an embedding may blur them.
 *
 *   score(D, Q) = Σ_{t ∈ Q} idf(t) · tf(t, D) · (k1 + 1) / (tf(t, D) + k1 · (1 − b + b · |D| / avgdl))
 *   idf(t)      = ln(1 + (N − n(t) + 0.5) / (n(t) + 0.5))   (never negative)
 */
const K1 = 1.2;
const B = 0.75;

/** Common words that carry no meaning for help search. Kept short on purpose. */
// prettier-ignore
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'do', 'does', 'for', 'from',
  'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'me', 'my', 'of', 'on', 'or', 'our', 's',
  'so', 'than', 'that', 'the', 'their', 'then', 'there', 'this', 'to', 'was', 'we', 'what',
  'when', 'where', 'which', 'who', 'why', 'will', 'with', 'you', 'your',
]);

export interface Bm25Document {
  id: string;
  text: string;
}

export interface Bm25Hit {
  id: string;
  score: number;
}

export interface Bm25Index {
  docs: { id: string; length: number; termFreq: Map<string, number> }[];
  docFreq: Map<string, number>;
  avgLength: number;
}

/**
 * Lowercase, split on anything that isn't a letter or a digit (so "5–10"
 * gives "5" and "10", and "no-show" gives "no" and "show"), drop stop words.
 */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token !== '' && !STOP_WORDS.has(token));
}

export function buildBm25Index(documents: Bm25Document[]): Bm25Index {
  const docFreq = new Map<string, number>();
  const docs = documents.map(({ id, text }) => {
    const tokens = tokenize(text);
    const termFreq = new Map<string, number>();
    for (const token of tokens) {
      termFreq.set(token, (termFreq.get(token) ?? 0) + 1);
    }
    for (const term of termFreq.keys()) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
    return { id, length: tokens.length, termFreq };
  });
  const avgLength =
    docs.length === 0 ? 0 : docs.reduce((sum, d) => sum + d.length, 0) / docs.length;
  return { docs, docFreq, avgLength };
}

/** The `k` best-scoring documents that match at least one query term; ties by id. */
export function searchBm25(index: Bm25Index, query: string, k: number): Bm25Hit[] {
  const terms = [...new Set(tokenize(query))];
  const n = index.docs.length;
  if (terms.length === 0 || n === 0) {
    return [];
  }

  const idf = new Map(
    terms.map((term) => {
      const df = index.docFreq.get(term) ?? 0;
      return [term, Math.log(1 + (n - df + 0.5) / (df + 0.5))] as const;
    }),
  );

  const hits: Bm25Hit[] = [];
  for (const doc of index.docs) {
    let score = 0;
    for (const term of terms) {
      const tf = doc.termFreq.get(term) ?? 0;
      if (tf === 0) {
        continue;
      }
      const norm = K1 * (1 - B + (B * doc.length) / index.avgLength);
      score += (idf.get(term) ?? 0) * ((tf * (K1 + 1)) / (tf + norm));
    }
    if (score > 0) {
      hits.push({ id: doc.id, score });
    }
  }

  return hits
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, k);
}
