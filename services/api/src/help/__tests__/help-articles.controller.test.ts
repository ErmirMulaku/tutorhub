import { NotFoundException } from '@nestjs/common';
import { describe, expect, it } from '@jest/globals';
import { HelpArticlesController } from '../help-articles.controller.js';

describe('HelpArticlesController', () => {
  const controller = new HelpArticlesController();

  it('lists every help article as { id, title }, sorted by id, without bodies', async () => {
    const list = await controller.list();

    expect(list).toHaveLength(12);
    expect(list.map((a) => a.id)).toEqual([...list.map((a) => a.id)].sort());
    expect(list).toContainEqual({ id: 'refunds', title: expect.any(String) as unknown });
    expect(list.every((a) => Object.keys(a).join() === 'id,title')).toBe(true);
  });

  it('returns one article by id', async () => {
    const article = await controller.get('refunds');
    expect(article.id).toBe('refunds');
    expect(article.body).toContain('5–10 business days');
  });

  it('404s for an unknown id', async () => {
    await expect(controller.get('nope')).rejects.toThrow(NotFoundException);
  });
});
