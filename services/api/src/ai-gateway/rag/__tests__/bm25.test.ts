import { describe, expect, it } from '@jest/globals';
import { buildBm25Index, searchBm25, tokenize } from '../bm25.js';

describe('tokenize', () => {
  it('lowercases and splits on anything that is not a letter or digit', () => {
    expect(tokenize('Card refunds: 5–10 business-days!')).toEqual([
      'card',
      'refunds',
      '5',
      '10',
      'business',
      'days',
    ]);
  });

  it('keeps "50%" as 50 and splits "no-show"', () => {
    expect(tokenize('A 50% fee for a no-show')).toEqual(['50', 'fee', 'no', 'show']);
  });

  it('drops stop words', () => {
    expect(tokenize('How do I get the refund to my card?')).toEqual(['get', 'refund', 'card']);
  });

  it('keeps accented letters', () => {
    expect(tokenize('Café Zürich')).toEqual(['café', 'zürich']);
  });

  it('returns nothing for punctuation or stop words only', () => {
    expect(tokenize(' — ?! ')).toEqual([]);
    expect(tokenize('what is the')).toEqual([]);
  });
});

describe('searchBm25', () => {
  it('scores with k1 = 1.2 and b = 0.75 (checked by hand)', () => {
    // N = 2, "card" in 1 doc: idf = ln(1 + (2 - 1 + 0.5) / (1 + 0.5)) = ln 2.
    // tf = 1, dl = avgdl = 2: 1 * 2.2 / (1 + 1.2 * 1) = 1. Score = ln 2.
    const index = buildBm25Index([
      { id: 'a', text: 'refund card' },
      { id: 'b', text: 'refund wallet' },
    ]);

    const [hit] = searchBm25(index, 'card', 5);

    expect(hit?.id).toBe('a');
    expect(hit?.score).toBeCloseTo(Math.log(2), 6);
  });

  it('ranks a document with a rare query term above one with a common term', () => {
    const index = buildBm25Index([
      { id: 'common', text: 'lesson booking lesson' },
      { id: 'rare', text: 'lesson gift voucher' },
      { id: 'other1', text: 'lesson tutor' },
      { id: 'other2', text: 'lesson price' },
    ]);

    const hits = searchBm25(index, 'lesson voucher', 5);

    expect(hits[0]?.id).toBe('rare');
  });

  it('normalises by length: the same match in a shorter document scores higher', () => {
    const index = buildBm25Index([
      {
        id: 'long',
        text: 'refund policy explained with many many many other words around it here',
      },
      { id: 'short', text: 'refund policy' },
      { id: 'none', text: 'tutor payouts weekly' },
    ]);

    const hits = searchBm25(index, 'refund', 5);

    expect(hits.map((h) => h.id)).toEqual(['short', 'long']);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });

  it('breaks ties by id, so results are deterministic', () => {
    const index = buildBm25Index([
      { id: 'b', text: 'gift card' },
      { id: 'a', text: 'gift card' },
      { id: 'c', text: 'wallet' },
    ]);

    const hits = searchBm25(index, 'gift', 5);

    expect(hits.map((h) => h.id)).toEqual(['a', 'b']);
    expect(hits[0]!.score).toBe(hits[1]!.score);
  });

  it('counts a repeated query term once', () => {
    const index = buildBm25Index([
      { id: 'a', text: 'refund card' },
      { id: 'b', text: 'refund wallet' },
    ]);

    expect(searchBm25(index, 'card card card', 5)).toEqual(searchBm25(index, 'card', 5));
  });

  it('returns only documents that match, at most k', () => {
    const index = buildBm25Index([
      { id: 'a', text: 'refund card' },
      { id: 'b', text: 'refund wallet' },
      { id: 'c', text: 'tutor payouts' },
    ]);

    expect(searchBm25(index, 'refund', 1).map((h) => h.id)).toEqual(['a']);
    expect(searchBm25(index, 'refund', 5)).toHaveLength(2);
    expect(searchBm25(index, 'weather paris', 5)).toEqual([]);
  });

  it('returns nothing for an empty index or a stop-word query', () => {
    expect(searchBm25(buildBm25Index([]), 'refund', 5)).toEqual([]);
    expect(searchBm25(buildBm25Index([{ id: 'a', text: 'refund' }]), 'what is the', 5)).toEqual([]);
  });

  it('finds "5–10" written with a plain hyphen too', () => {
    const index = buildBm25Index([
      { id: 'refunds', text: 'Card refunds can take 5–10 business days to appear' },
      { id: 'payouts', text: 'Payouts are weekly' },
    ]);

    expect(searchBm25(index, 'refund in 5-10 business days?', 5)[0]?.id).toBe('refunds');
  });
});
