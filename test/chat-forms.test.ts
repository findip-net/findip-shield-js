import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { init } from '../src/api/init';
import { resetReportedMessages } from '../src/collectors/forms';
import type { EnforcementConfig } from '../src/core/enforcement';
import { resetState, state } from '../src/core/state';

const CHAT = '<form><input type="text" placeholder="Type a message..." /><input type="file" /></form>';

const fetchMock = vi.fn();

async function submit(form = document.querySelector('form')!): Promise<void> {
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 5));
}

function submits(name = 'form_submitted'): number {
  return fetchMock.mock.calls.filter(([, request]) => {
    const body = (request as RequestInit | undefined)?.body;
    return typeof body === 'string' && JSON.parse(body).event?.name === name;
  }).length;
}

// init() listens on the document; drop its listeners so tests do not add up.
const listeners: Array<Parameters<typeof document.addEventListener>> = [];
const addEventListener = document.addEventListener.bind(document);

const protection = {
  scope: ['other'],
  actions: { block: 'none', challenge: 'none', monitor: 'none' },
} as unknown as EnforcementConfig;

describe('chat boxes', () => {
  beforeEach(() => {
    resetState();
    resetReportedMessages();
    window.history.replaceState(null, '', '/room');
    fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    Object.defineProperty(navigator, 'sendBeacon', { value: undefined, configurable: true });
    vi.spyOn(document, 'addEventListener').mockImplementation(((...args: Parameters<typeof addEventListener>) => {
      listeners.push(args);
      addEventListener(...args);
    }) as typeof document.addEventListener);
    init({ siteKey: 'pub_test', autoTrack: false });
  });

  afterEach(() => {
    listeners.splice(0).forEach((args) => document.removeEventListener(...args));
    vi.restoreAllMocks();
  });

  it('reports one message per page, even when the chat redraws its form', async () => {
    document.body.innerHTML = CHAT;
    await submit();
    await submit();
    document.body.innerHTML = CHAT;
    await submit();
    expect(submits()).toBe(1);

    window.history.replaceState(null, '', '/other-room');
    await submit();
    expect(submits()).toBe(2);
  });

  it('keeps reporting every submit of a form the site protects', async () => {
    document.body.innerHTML = CHAT;
    state.enforcement = protection;
    await submit();
    await submit();
    expect(submits()).toBe(2);
  });

  it('keeps reporting every submit of a form whose type the site set, but not of an ignored one', async () => {
    document.body.innerHTML = CHAT;
    const typed = (type: string) =>
      ({ ...protection, scope: [], form_overrides: [{ path: '/room', type }] }) as unknown as EnforcementConfig;
    state.enforcement = typed('other');
    await submit();
    await submit();
    expect(submits()).toBe(2);

    resetReportedMessages();
    state.enforcement = typed('ignore');
    await submit();
    await submit();
    expect(submits()).toBe(3);
  });

  it.each([
    ['a coupon code', '<form><input type="text" name="coupon" /></form>', 'form_submitted'],
    ['a contact form', '<form><input type="email" name="email" /><textarea name="message"></textarea><button>Send</button></form>', 'lead_submitted'],
    ['a login', '<form><input type="email" name="email" /><input type="password" name="password" /><button>Log in</button></form>', 'login_attempt'],
  ])('keeps reporting every submit of %s', async (_label, html, event) => {
    document.body.innerHTML = html;
    await submit();
    await submit();
    expect(submits(event)).toBe(2);
  });
});
