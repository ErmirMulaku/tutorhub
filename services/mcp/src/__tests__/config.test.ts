import { describe, expect, it } from '@jest/globals';
import { readConfig } from '../config.js';

describe('readConfig', () => {
  it('reads the API URL (without a trailing slash) and the token', () => {
    expect(
      readConfig({ TUTORHUB_API_URL: 'http://localhost:4000/', TUTORHUB_TOKEN: ' abc ' }),
    ).toEqual({ apiUrl: 'http://localhost:4000', token: 'abc' });
  });

  it('fails clearly, naming what is missing', () => {
    expect(() => readConfig({})).toThrow('Missing TUTORHUB_API_URL and TUTORHUB_TOKEN');
    expect(() => readConfig({ TUTORHUB_API_URL: 'http://localhost:4000' })).toThrow(
      'Missing TUTORHUB_TOKEN',
    );
  });

  it('rejects an invalid URL', () => {
    expect(() => readConfig({ TUTORHUB_API_URL: 'not a url', TUTORHUB_TOKEN: 'abc' })).toThrow(
      'TUTORHUB_API_URL is not a valid URL',
    );
  });

  it('never puts the token in an error message', () => {
    const secret = 'eyJsecret-token';
    let message = '';
    try {
      readConfig({ TUTORHUB_API_URL: 'nope', TUTORHUB_TOKEN: secret });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).not.toBe('');
    expect(message).not.toContain(secret);
  });
});
