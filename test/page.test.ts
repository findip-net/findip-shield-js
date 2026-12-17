import { afterEach, describe, expect, it } from 'vitest';
import { collectPageContext, pageUrlWithoutQuery } from '../src/collectors/page';

describe('page URL', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  it.each([
    ['https://example.com/friends?token=SECRET', 'https://example.com/friends'],
    ['https://example.com/cb#access_token=SECRET', 'https://example.com/cb'],
    ['https://example.com/?user_email=a%40b.com', 'https://example.com/'],
    ['https://user:pw@example.com/login?pass=SECRET', 'https://example.com/login'],
    ['not a url?pass=SECRET', 'not a url'],
  ])('reports %s as %s', (href, expected) => {
    expect(pageUrlWithoutQuery(href)).toBe(expected);
  });

  it('keeps UTM values while dropping the rest of the query', () => {
    window.history.replaceState(null, '', '/signup?utm_source=news&token=SECRET#frag');
    const page = collectPageContext();
    expect(page.url).not.toContain('SECRET');
    expect(page.url.endsWith('/signup')).toBe(true);
    expect(page.utm.utm_source).toBe('news');
  });
});
