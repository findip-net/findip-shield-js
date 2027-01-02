import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { init } from '../src/api/init';
import { trackEvent } from '../src/api/track';
import {
  checkSubmitFor,
  detachEnforcement,
  SUBMIT_CHECK_TIMEOUT_MS,
  type EnforcementConfig,
} from '../src/core/enforcement';
import { resetState, state } from '../src/core/state';

const CONFIG: EnforcementConfig = {
  actions: { block: 'stop', challenge: 'challenge', monitor: 'none' },
  scope: ['checkout'],
  message: 'Blocked by test.',
  redirect_url: null,
  slow_down_seconds: 2,
  turnstile_site_key: '1x00000000000000000000AA',
};

type Body = { event: { name: string }; enforcement?: { action: string; outcome: string } };
type Verdict = string | 'never';

/** `verdicts[event]` answers that event; `page_view` is what the page loads with. */
function stubFetch(verdicts: Record<string, Verdict>, enforcement: EnforcementConfig | null) {
  const mock = vi.fn().mockImplementation((url: string, req?: RequestInit) => {
    if (String(url).includes('/challenge')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ passed: true }) });
    }
    if (!String(url).includes('/track')) return Promise.resolve({ ok: false, status: 404 });
    const name = (JSON.parse(req!.body as string) as Body).event.name;
    const recommendation = verdicts[name] ?? verdicts.default ?? 'allow';
    if (recommendation === 'never') return new Promise(() => undefined);
    return Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ risk: { score: 50, recommendation }, ...(enforcement ? { enforcement } : {}) }),
    });
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

const sent = (mock: ReturnType<typeof vi.fn>): Body[] =>
  mock.mock.calls
    .filter((c) => String(c[0]).includes('/track'))
    .map((c) => JSON.parse((c[1] as RequestInit).body as string) as Body)
    .filter((b) => b.event.name !== 'page_view');

async function boot(verdicts: Record<string, Verdict>, enforcement: EnforcementConfig | null = CONFIG) {
  const mock = stubFetch(verdicts, enforcement);
  init({ siteKey: 'pub_test', autoTrack: false, autoDetectForms: false });
  await trackEvent('page_view', { source: 'auto' });
  return mock;
}

/** The Checkout block: no submit button, and the order is sent from a click. */
function blockCheckout(): HTMLFormElement {
  document.body.innerHTML = `
    <form class="wc-block-checkout__form">
      <input type="email" id="email" value="a@b.co">
      <button type="button">Place Order</button>
    </form>`;
  const form = document.querySelector('form')!;
  form.requestSubmit = vi.fn();
  form.submit = vi.fn();
  return form;
}

const notice = () => document.querySelector('.findip-shield-notice');

beforeEach(() => {
  vi.restoreAllMocks();
  detachEnforcement();
  resetState();
  sessionStorage.clear();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as Window & { turnstile?: unknown }).turnstile;
  delete (navigator as { sendBeacon?: unknown }).sendBeacon;
});

describe('checkSubmit: a submit that is not a form submit', () => {
  it('stops on a block verdict the page already has, and reports it once', async () => {
    const mock = await boot({ default: 'block' });
    const form = blockCheckout();
    expect(await checkSubmitFor(form, 'checkout')).toBe(false);
    expect(notice()?.textContent).toContain('Blocked by test.');
    await vi.waitFor(() => expect(sent(mock)).toHaveLength(1));
    expect(sent(mock)[0].event.name).toBe('checkout_started');
    expect(sent(mock)[0].enforcement).toEqual({ action: 'stop', outcome: 'blocked' });
  });

  it("asks for the submit's own verdict when the page has none that decides", async () => {
    await boot({ page_view: 'allow', checkout_started: 'block' });
    expect(await checkSubmitFor(blockCheckout(), 'checkout')).toBe(false);
    expect(notice()).not.toBeNull();
  });

  it('goes ahead on allow, reported once, and never submits the form itself', async () => {
    const mock = await boot({ default: 'allow' });
    const form = blockCheckout();
    expect(await checkSubmitFor(form, 'checkout')).toBe(true);
    expect(sent(mock)).toHaveLength(1);
    expect(form.requestSubmit).not.toHaveBeenCalled();
    expect(form.submit).not.toHaveBeenCalled();
    // Nothing is left behind: the next attempt is checked and reported again.
    expect(await checkSubmitFor(form, 'checkout')).toBe(true);
    expect(sent(mock)).toHaveLength(2);
  });

  it('goes ahead when nothing protects it, and reports it only if the site reports forms', async () => {
    const mock = await boot({ default: 'block' }, null);
    const beacon = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    expect(await checkSubmitFor(blockCheckout(), 'checkout')).toBe(true);
    expect(sent(mock).length + beacon.mock.calls.length).toBe(0);
    state.config!.autoDetectForms = true;
    expect(await checkSubmitFor(blockCheckout(), 'checkout')).toBe(true);
    await vi.waitFor(() => expect(sent(mock).length + beacon.mock.calls.length).toBe(1));
    expect(notice()).toBeNull();
  });

  it('leaves other kinds alone when only checkout is protected', async () => {
    await boot({ default: 'block' });
    expect(await checkSubmitFor(blockCheckout(), 'lead')).toBe(true);
    expect(notice()).toBeNull();
  });

  it('fails open when the verdict does not come in time', async () => {
    await boot({ page_view: 'allow', checkout_started: 'never' });
    vi.useFakeTimers();
    const answer = checkSubmitFor(blockCheckout(), 'checkout');
    await vi.advanceTimersByTimeAsync(SUBMIT_CHECK_TIMEOUT_MS + 10);
    expect(await answer).toBe(true);
  });

  it('goes ahead after the slow-down, not before', async () => {
    await boot({ default: 'challenge' }, { ...CONFIG, actions: { ...CONFIG.actions, challenge: 'slow' } });
    vi.useFakeTimers();
    const form = blockCheckout();
    const done = vi.fn();
    void checkSubmitFor(form, 'checkout').then(done);
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1100);
    expect(done).toHaveBeenCalledWith(true);
    expect(form.requestSubmit).not.toHaveBeenCalled();
  });

  it('goes ahead when the Turnstile check passes', async () => {
    await boot({ default: 'challenge' });
    (window as Window & { turnstile?: unknown }).turnstile = {
      render: (_el: HTMLElement, o: { callback: (t: string) => void }) => {
        setTimeout(() => o.callback('tok'), 0);
        return 'w1';
      },
      reset: vi.fn(),
    };
    expect(await checkSubmitFor(blockCheckout(), 'checkout')).toBe(true);
    expect(state.challengePassed).toBe(true);
    expect(notice()).toBeNull();
  });

  it('stays when the visitor closes the check, and one more click is one check', async () => {
    await boot({ default: 'challenge' });
    (window as Window & { turnstile?: unknown }).turnstile = { render: () => 'w1', reset: vi.fn() };
    const form = blockCheckout();
    const first = checkSubmitFor(form, 'checkout');
    expect(checkSubmitFor(form, 'checkout')).toBe(first);
    await vi.waitFor(() => expect(notice()).not.toBeNull());
    document.querySelector<HTMLElement>('.findip-shield-notice-close')!.click();
    expect(await first).toBe(false);
  });

  it('never submits the form itself when a closed check passes late', async () => {
    await boot({ default: 'challenge' });
    let pass: (t: string) => void = () => undefined;
    (window as Window & { turnstile?: unknown }).turnstile = {
      render: (_el: HTMLElement, o: { callback: (t: string) => void }) => {
        pass = o.callback;
        return 'w1';
      },
      reset: vi.fn(),
    };
    const form = blockCheckout();
    const first = checkSubmitFor(form, 'checkout');
    await vi.waitFor(() => expect(notice()).not.toBeNull());
    await new Promise((r) => setTimeout(r, 0));
    document.querySelector<HTMLElement>('.findip-shield-notice-close')!.click();
    expect(await first).toBe(false);
    pass('tok');
    await vi.waitFor(() => expect(state.challengePassed).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    expect(form.requestSubmit).not.toHaveBeenCalled();
    expect(form.submit).not.toHaveBeenCalled();
  });

  it('closing a check still answers when an older notice was left open', async () => {
    await boot({ default: 'block' });
    (window as Window & { turnstile?: unknown }).turnstile = { render: () => 'w1', reset: vi.fn() };
    const form = blockCheckout();
    expect(await checkSubmitFor(form, 'checkout')).toBe(false);
    state.lastRecommendation = 'challenge';
    const second = checkSubmitFor(form, 'checkout');
    await new Promise((r) => setTimeout(r, 0));
    document.querySelector<HTMLElement>('.findip-shield-notice-close')!.click();
    expect(await Promise.race([second, new Promise((r) => setTimeout(() => r('stuck'), 300))])).toBe(false);
  });

  it("respects the customer's ignore", async () => {
    await boot({ default: 'block' }, { ...CONFIG, form_overrides: [{ path: '/', type: 'ignore' }] });
    expect(await checkSubmitFor(blockCheckout(), 'checkout')).toBe(true);
  });

  it('never rejects: before init, or without a form, it goes ahead', async () => {
    expect(await checkSubmitFor(blockCheckout(), 'checkout')).toBe(true);
    await boot({ default: 'block' });
    expect(await checkSubmitFor(null as unknown as HTMLFormElement, 'checkout')).toBe(true);
  });
});
