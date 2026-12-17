import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { init } from '../src/api/init';
import { trackEvent } from '../src/api/track';
import {
  applyTrackResponse,
  detachEnforcement,
  isTurnstileSetupError,
  navigation,
  resolveFormEvent,
  SUBMIT_CHECK_TIMEOUT_MS,
  takeReportedSubmit,
  type EnforcementConfig,
} from '../src/core/enforcement';
import { inferFormEvent } from '../src/collectors/forms';
import { resetState, state } from '../src/core/state';

const CONFIG: EnforcementConfig = {
  actions: { block: 'stop', challenge: 'challenge', monitor: 'slow' },
  scope: ['signup', 'login', 'checkout', 'lead', 'password_reset'],
  message: 'Blocked by test.',
  redirect_url: null,
  slow_down_seconds: 2,
  turnstile_site_key: '1x00000000000000000000AA',
};

type Body = {
  event: { name: string; source: string };
  enforcement?: { action: string; outcome: string };
};

function responses(fetchMock: ReturnType<typeof vi.fn>): Body[] {
  return fetchMock.mock.calls
    .filter((call) => String(call[0]).includes('/track'))
    .map((call) => JSON.parse((call[1] as RequestInit).body as string) as Body);
}

function fetchWith(
  recommendation: string,
  enforcement: EnforcementConfig | null = CONFIG,
  rule?: { name: string; in_page?: Record<string, unknown> },
) {
  return vi.fn().mockImplementation((url: string) => {
    if (String(url).includes('/challenge')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ passed: true }),
      } as Response);
    }
    if (String(url).includes('/identity-key')) {
      return Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.resolve({}),
      } as Response);
    }
    return Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve({
          request_id: 'req_1',
          risk: { score: 90, level: 'critical', recommendation, ...(rule ? { rule } : {}) },
          ...(enforcement ? { enforcement } : {}),
        }),
    } as Response);
  });
}

function signupForm(): HTMLFormElement {
  document.body.innerHTML = `
    <form id="f" action="/signup" method="post">
      <input type="email" name="email" value="a@b.co">
      <input type="password" name="password" value="x">
      <button type="submit">Create account</button>
    </form>`;
  const form = document.getElementById('f') as HTMLFormElement;
  // jsdom lacks requestSubmit; emulate it by dispatching a submit event.
  form.requestSubmit = () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  };
  return form;
}

function submit(form: HTMLFormElement): Event {
  const event = new Event('submit', { bubbles: true, cancelable: true });
  form.dispatchEvent(event);
  return event;
}

async function boot(
  recommendation: string,
  enforcement: EnforcementConfig | null = CONFIG,
  rule?: { name: string; in_page?: Record<string, unknown> },
) {
  const fetchMock = fetchWith(recommendation, enforcement, rule);
  vi.stubGlobal('fetch', fetchMock);
  // autoDetectForms off: the tracking submit listener would accumulate on
  // document across tests (init re-attaches it) and reorder ahead of ours.
  init({ siteKey: 'pub_test', autoTrack: false, autoDetectForms: false });
  // one page-load event brings the setting + decision
  await trackEvent('page_view', { source: 'auto' });
  return fetchMock;
}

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
  detachEnforcement();
});

describe('enforcement setting and decision', () => {
  it('remembers the setting and the recommendation from track responses', async () => {
    await boot('challenge');
    expect(state.enforcement).toEqual(CONFIG);
    expect(state.lastRecommendation).toBe('challenge');
  });

  it('does nothing without a setting', async () => {
    await boot('block', null);
    const form = signupForm();
    expect(submit(form).defaultPrevented).toBe(false);
  });

  it('ignores forms outside the scope', async () => {
    await boot('block');
    document.body.innerHTML = `<form id="g"><input name="q"><button type="submit">Search</button></form>`;
    const form = document.getElementById('g') as HTMLFormElement;
    expect(submit(form).defaultPrevented).toBe(false);
  });
});

describe('stop', () => {
  it('blocks the submit, shows the message and reports it', async () => {
    const fetchMock = await boot('block');
    const form = signupForm();
    const event = submit(form);
    expect(event.defaultPrevented).toBe(true);
    const notice = document.querySelector('.findip-shield-notice');
    expect(notice?.textContent).toBe('Blocked by test.');

    await vi.waitFor(() => expect(responses(fetchMock).length).toBe(2));
    const report = responses(fetchMock)[1];
    expect(report.event).toMatchObject({ name: 'signup_attempt', source: 'enforcement' });
    expect(report.enforcement).toEqual({ action: 'stop', outcome: 'blocked' });
  });
});

describe('slow', () => {
  it('delays the submit and resubmits once after the countdown', async () => {
    const fetchMock = await boot('monitor');
    vi.useFakeTimers();
    const form = signupForm();
    const resubmits: boolean[] = [];
    form.addEventListener('submit', (e) => resubmits.push(e.defaultPrevented));

    expect(submit(form).defaultPrevented).toBe(true);
    expect(document.querySelector('.findip-shield-notice')?.textContent).toMatch(/wait 2 seconds/);
    vi.advanceTimersByTime(1000);
    expect(document.querySelector('.findip-shield-notice')?.textContent).toMatch(
      /wait 1 seconds before/,
    );
    vi.advanceTimersByTime(1000);
    // only the re-submit reached the form's own listener (the first was
    // stopped in the capture phase) and it passed through unprevented
    expect(resubmits).toEqual([false]);
    expect(document.querySelector('.findip-shield-notice')).toBeNull();
    vi.useRealTimers();

    await vi.waitFor(() => expect(responses(fetchMock).length).toBeGreaterThanOrEqual(2));
    expect(responses(fetchMock)[1].enforcement).toEqual({ action: 'slow', outcome: 'delayed' });
  });
});

describe('challenge', () => {
  it('renders Turnstile, verifies the token with Shield and resubmits', async () => {
    const fetchMock = await boot('challenge');
    const render = vi.fn((_el: HTMLElement, opts: { callback: (t: string) => void }) => {
      setTimeout(() => opts.callback('tok-123'), 0);
      return 'w1';
    });
    vi.stubGlobal('turnstile', { render, reset: vi.fn() });
    const form = signupForm();
    const resubmits: boolean[] = [];
    form.addEventListener('submit', (e) => resubmits.push(e.defaultPrevented));

    expect(submit(form).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(resubmits).toEqual([false]));

    const challengeCall = fetchMock.mock.calls.find((c) => String(c[0]).includes('/challenge'));
    expect(String(challengeCall![0])).toBe('https://shield.findip.net/v1/shield/challenge');
    const sent = JSON.parse((challengeCall![1] as RequestInit).body as string);
    expect(sent).toMatchObject({ site_key: 'pub_test', token: 'tok-123' });
    expect(sent.session_id).toBe(state.session.sessionId);
    expect(render.mock.calls[0][1]).toMatchObject({ sitekey: '1x00000000000000000000AA' });

    // the pass sticks for the session: the next submit goes straight through
    expect(state.challengePassed).toBe(true);
    expect(sessionStorage.getItem('_fip_cp')).toBe(state.session.sessionId);
    expect(submit(form).defaultPrevented).toBe(false);

    const outcomes = responses(fetchMock)
      .filter((r) => r.enforcement)
      .map((r) => r.enforcement!.outcome);
    expect(outcomes).toEqual(['challenged', 'passed']);
  });

  it('lets the form through when Turnstile reports a setup error (key not valid for this domain)', async () => {
    const fetchMock = await boot('challenge');
    const render = vi.fn((_el: HTMLElement, opts: { 'error-callback': (code: string) => boolean | void }) => {
      setTimeout(() => opts['error-callback']('110200'), 0);
      return 'w1';
    });
    vi.stubGlobal('turnstile', { render, reset: vi.fn() });
    const form = signupForm();
    const resubmits: boolean[] = [];
    form.addEventListener('submit', (e) => resubmits.push(e.defaultPrevented));

    expect(submit(form).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(resubmits).toEqual([false]));
    expect(document.querySelector('.findip-shield-notice')).toBeNull();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/challenge'))).toBe(false);
    // not a pass: the next submit is checked again
    expect(state.challengePassed).toBe(false);
    const outcomes = responses(fetchMock).filter((r) => r.enforcement).map((r) => r.enforcement!.outcome);
    expect(outcomes).toEqual(['challenged', 'failed']);
  });

  it('keeps a failed check failed, resets the widget, and never traps the visitor', async () => {
    const fetchMock = await boot('challenge');
    const reset = vi.fn();
    const render = vi.fn((_el: HTMLElement, opts: { 'error-callback': (code: string) => boolean | void }) => {
      setTimeout(() => opts['error-callback']('600010'), 0);
      return 'w1';
    });
    vi.stubGlobal('turnstile', { render, reset });
    const form = signupForm();
    const resubmits: boolean[] = [];
    form.addEventListener('submit', (e) => resubmits.push(e.defaultPrevented));

    expect(submit(form).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(reset).toHaveBeenCalledWith('w1'));
    expect(resubmits).toEqual([]);
    expect(document.querySelector('.findip-shield-notice')?.textContent).toMatch(/Verification failed/);
    // the widget retrying on its own does not add more failures
    const errorCallback = render.mock.calls[0][1]['error-callback'];
    errorCallback('600010');
    errorCallback('600010');
    await vi.waitFor(() => expect(reset).toHaveBeenCalledTimes(3));
    const outcomes = responses(fetchMock).filter((r) => r.enforcement).map((r) => r.enforcement!.outcome);
    expect(outcomes).toEqual(['challenged', 'failed']);

    // the visitor can close it, and the form is free again: the next submit starts a fresh check
    (document.querySelector('.findip-shield-notice-close') as HTMLButtonElement).click();
    expect(document.querySelector('.findip-shield-notice')).toBeNull();
    expect(submit(form).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2));
  });

  it('tells setup errors from failed checks by their Turnstile code', () => {
    for (const code of ['110100', '110110', '110200', '400020', '200500', '100001']) expect(isTurnstileSetupError(code)).toBe(true);
    for (const code of ['600010', '300030', '110600', '110620', '200100', '', undefined]) expect(isTurnstileSetupError(code)).toBe(false);
  });

  it('falls back to slow-down when no Turnstile key is configured', async () => {
    await boot('challenge', { ...CONFIG, turnstile_site_key: null });
    const form = signupForm();
    expect(submit(form).defaultPrevented).toBe(true);
    expect(document.querySelector('.findip-shield-notice')?.textContent).toMatch(/Please wait/);
  });
});

describe('redirect', () => {
  it('redirects blocked visitors as soon as the decision arrives, never from the target page', async () => {
    const assign = vi.spyOn(navigation, 'assign').mockImplementation(() => undefined);
    await boot('block', {
      ...CONFIG,
      actions: { ...CONFIG.actions, block: 'redirect' },
      redirect_url: 'https://example.com/blocked',
    });
    expect(assign).toHaveBeenCalledWith('https://example.com/blocked');

    // Same origin + path as the current page → loop guard, no redirect.
    assign.mockClear();
    resetState();
    detachEnforcement();
    init({ siteKey: 'pub_test', autoTrack: false, autoDetectForms: false });
    applyTrackResponse({
      risk: { recommendation: 'block' },
      enforcement: {
        ...CONFIG,
        actions: { ...CONFIG.actions, block: 'redirect' },
        redirect_url: window.location.href,
      },
    });
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('per-form scope (form_filters)', () => {
  it('only enforces forms matching a filter of their category and reports the fingerprint', async () => {
    const fetchMock = await boot('block', {
      ...CONFIG,
      form_filters: {
        signup: [
          { path: '/', id: 'other' },
          { action: '/signup', name: 'join' },
        ],
      },
    });
    const form = signupForm(); // id "f", action "/signup", no name
    expect(submit(form).defaultPrevented).toBe(false);

    form.setAttribute('name', 'join');
    expect(submit(form).defaultPrevented).toBe(true);

    await vi.waitFor(() => expect(responses(fetchMock).length).toBe(2));
    const report = responses(fetchMock)[1] as Body & { form?: Record<string, unknown> };
    expect(report.form).toMatchObject({ form_id: 'f', form_name: 'join', form_action: '/signup' });
  });

  it('treats an empty filter list as every form of the category', async () => {
    await boot('block', { ...CONFIG, form_filters: { signup: [] } });
    expect(submit(signupForm()).defaultPrevented).toBe(true);
  });
});

describe('per-form enforcement types (form_types)', () => {
  const notice = () => document.querySelector('.findip-shield-notice')?.textContent ?? null;

  it("applies the type a form's filter names instead of the site-wide response", async () => {
    await boot('block', {
      ...CONFIG,
      actions: { block: 'none', challenge: 'none', monitor: 'none' },
      form_filters: { signup: [{ id: 'f', type: 'et_strict' }] },
      form_types: {
        et_strict: { actions: { block: 'stop', challenge: 'stop', monitor: 'none' }, message: 'Strict message.' },
      },
    });
    expect(submit(signupForm()).defaultPrevented).toBe(true);
    expect(notice()).toBe('Strict message.');
  });

  it('falls back to the site-wide response for a filter without a type or with an unknown one', async () => {
    await boot('block', {
      ...CONFIG,
      form_filters: { signup: [{ id: 'f', type: 'et_missing' }] },
      form_types: { et_other: { actions: { block: 'none', challenge: 'none', monitor: 'none' } } },
    });
    expect(submit(signupForm()).defaultPrevented).toBe(true);
    expect(notice()).toBe('Blocked by test.');
    detachEnforcement();
    resetState();
    await boot('block', { ...CONFIG, form_filters: { signup: [{ id: 'f' }] } });
    expect(submit(signupForm()).defaultPrevented).toBe(true);
  });

  it('lets a type let the visitor through while the site default would stop', async () => {
    await boot('block', {
      ...CONFIG,
      form_filters: { signup: [{ id: 'f', type: 'et_monitor' }] },
      form_types: { et_monitor: { actions: { block: 'none', challenge: 'none', monitor: 'none' } } },
    });
    expect(submit(signupForm()).defaultPrevented).toBe(false);
  });

  it("uses the type's own delay and texts, and a rule's in-page override still wins", async () => {
    vi.useFakeTimers();
    await boot('challenge', {
      ...CONFIG,
      turnstile_site_key: null,
      form_filters: { signup: [{ id: 'f', type: 'et_slow' }] },
      form_types: {
        et_slow: { actions: { block: 'stop', challenge: 'slow', monitor: 'none' }, slow_down_seconds: 9, slow_down_message: 'Hold on {seconds}' },
      },
    });
    expect(submit(signupForm()).defaultPrevented).toBe(true);
    expect(notice()).toBe('Hold on 9');
    vi.useRealTimers();
    detachEnforcement();
    resetState();
    await boot(
      'challenge',
      {
        ...CONFIG,
        turnstile_site_key: null,
        form_filters: { signup: [{ id: 'f', type: 'et_slow' }] },
        form_types: { et_slow: { actions: { block: 'stop', challenge: 'slow', monitor: 'none' }, message: 'Type message.' } },
      },
      { name: 'vip', in_page: { action: 'stop', message: 'Rule message.' } },
    );
    expect(submit(signupForm()).defaultPrevented).toBe(true);
    expect(notice()).toBe('Rule message.');
  });
});

function genericForm(id = 'g'): HTMLFormElement {
  document.body.innerHTML = `
    <form id="${id}" action="/api/check" method="post">
      <input type="text" name="domain" value="example.com">
      <button type="submit">Check</button>
    </form>`;
  const form = document.getElementById(id) as HTMLFormElement;
  form.requestSubmit = () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  };
  return form;
}

describe('unrecognised forms ("other") and customer corrections (form_overrides)', () => {
  it('enforces an unrecognised form only when "other" is in scope and the form is picked', async () => {
    await boot('block', { ...CONFIG, scope: ['signup'] });
    expect(submit(genericForm()).defaultPrevented).toBe(false);
    await boot('block', { ...CONFIG, scope: ['other'], form_filters: { other: [{ path: '/', id: 'g' }] } });
    expect(submit(genericForm()).defaultPrevented).toBe(true);
    expect(submit(genericForm('h')).defaultPrevented).toBe(false);
  });

  it('applies a correction before inference, for enforcement and the reported event', async () => {
    const fetchMock = await boot('block', {
      ...CONFIG,
      scope: ['other'],
      form_overrides: [{ path: '/', id: 'f', type: 'other', label: 'Email verifier' }],
    });
    // Looks like a sign-up to the heuristics; the customer says it is not.
    const form = signupForm();
    expect(submit(form).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(responses(fetchMock).length).toBe(2));
    const reported = responses(fetchMock)[1];
    expect(reported.event).toMatchObject({ name: 'form_submitted', source: 'enforcement', detection_method: 'customer_override' });
    expect(reported.enforcement).toEqual({ action: 'stop', outcome: 'blocked' });
  });

  it('never touches a form the customer marked as ignored, whatever it looks like', async () => {
    await boot('block', { ...CONFIG, form_overrides: [{ path: '/', action: '/signup', type: 'ignore' }] });
    expect(submit(signupForm()).defaultPrevented).toBe(false);
  });

  it('matches paths the way the dashboard stores them: lowercase', async () => {
    window.history.pushState({}, '', '/Join');
    try {
      await boot('block', { ...CONFIG, form_filters: { signup: [{ path: '/join' }] } });
      expect(submit(signupForm()).defaultPrevented).toBe(true);
      const resolved = resolveFormEvent(signupForm(), inferFormEvent(signupForm()));
      expect(resolved).toEqual({ eventName: 'signup_attempt', ignored: false, overridden: false });
    } finally {
      window.history.pushState({}, '', '/');
    }
  });

  it('leaves the inference alone without a matching correction', async () => {
    await boot('block', { ...CONFIG, form_overrides: [{ path: '/elsewhere', id: 'f', type: 'ignore' }] });
    const form = signupForm();
    expect(resolveFormEvent(form, inferFormEvent(form))).toEqual({ eventName: 'signup_attempt', ignored: false, overridden: false });
  });
});

describe('apply switches and rule overrides', () => {
  it('skips rule verdicts when apply.rules is off, and score verdicts when apply.verdicts is off', async () => {
    await boot('block', { ...CONFIG, apply: { verdicts: true, rules: false } }, { name: 'r1' });
    expect(submit(signupForm()).defaultPrevented).toBe(false);

    await boot('block', { ...CONFIG, apply: { verdicts: false, rules: true } });
    expect(submit(signupForm()).defaultPrevented).toBe(false);

    await boot('block', { ...CONFIG, apply: { verdicts: false, rules: true } }, { name: 'r1' });
    expect(submit(signupForm()).defaultPrevented).toBe(true);
  });

  it("applies a rule's in-page overrides: action, delay and message", async () => {
    vi.useFakeTimers();
    // site says stop on block; the rule says slow for 2 s with its own text
    await boot('block', CONFIG, {
      name: 'gentle',
      in_page: { action: 'slow', slow_down_seconds: 2 },
    });
    const form = signupForm();
    expect(submit(form).defaultPrevented).toBe(true);
    expect(document.querySelector('.findip-shield-notice')?.textContent).toMatch(/wait 2 seconds/);
    vi.useRealTimers();

    await boot('challenge', CONFIG, {
      name: 'firm',
      in_page: { action: 'stop', message: 'Rule says no.' },
    });
    const form2 = signupForm();
    expect(submit(form2).defaultPrevented).toBe(true);
    expect(document.querySelector('.findip-shield-notice')?.textContent).toBe('Rule says no.');

    await boot('block', CONFIG, { name: 'off', in_page: { action: 'none' } });
    expect(submit(signupForm()).defaultPrevented).toBe(false);
  });

  it('uses a rule redirect URL and ignores malformed overrides', async () => {
    const assign = vi.spyOn(navigation, 'assign').mockImplementation(() => undefined);
    await boot('block', CONFIG, {
      name: 'out',
      in_page: {
        action: 'redirect',
        redirect_url: 'https://example.com/rule',
        slow_down_seconds: -3,
        bogus: 1,
      },
    });
    expect(assign).toHaveBeenCalledWith('https://example.com/rule');
    expect(state.lastRule).toEqual({
      name: 'out',
      inPage: { action: 'redirect', redirect_url: 'https://example.com/rule' },
    });
  });
});

describe('custom challenge and slow-down text', () => {
  it('uses the site texts, with {seconds} replaced, and rule overrides beat them', async () => {
    vi.useFakeTimers();
    await boot('monitor', { ...CONFIG, slow_down_message: 'Hold on {seconds}s…' });
    const form = signupForm();
    submit(form);
    expect(document.querySelector('.findip-shield-notice')?.textContent).toBe('Hold on 2s…');
    vi.advanceTimersByTime(1000);
    expect(document.querySelector('.findip-shield-notice')?.textContent).toBe('Hold on 1s…');
    vi.useRealTimers();

    await boot(
      'challenge',
      { ...CONFIG, challenge_message: 'Site: prove you are human.' },
      {
        name: 'r',
        in_page: { challenge_message: 'Rule: quick check please.' },
      },
    );
    vi.stubGlobal('turnstile', { render: vi.fn(() => 'w'), reset: vi.fn() });
    const form2 = signupForm();
    submit(form2);
    await vi.waitFor(() =>
      expect(document.querySelector('.findip-shield-notice')?.firstChild?.textContent).toBe(
        'Rule: quick check please.',
      ),
    );
  });
});

describe('floating notice', () => {
  it('floats over the page instead of sitting inside the form, and a stop can be dismissed', async () => {
    await boot('block');
    const form = signupForm();
    const button = form.querySelector('button')!;
    button.focus();
    submit(form);
    const notice = document.querySelector<HTMLElement>('.findip-shield-notice')!;
    expect(form.contains(notice)).toBe(false);
    expect(notice.closest('.findip-shield-notice-backdrop')?.parentElement).toBe(document.body);
    expect(notice.getAttribute('role')).toBe('alertdialog');
    expect(document.activeElement).toBe(notice);
    expect(notice.textContent).toBe('Blocked by test.');
    const close = notice.querySelector<HTMLButtonElement>('.findip-shield-notice-close')!;
    expect(close.getAttribute('aria-label')).toBe('Close');
    close.click();
    expect(document.querySelector('.findip-shield-notice')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('closes a stop on Escape and never offers to dismiss a countdown', async () => {
    await boot('block');
    const form = signupForm();
    submit(form);
    const notice = document.querySelector<HTMLElement>('.findip-shield-notice')!;
    notice.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.findip-shield-notice')).toBeNull();

    vi.useFakeTimers();
    await boot('monitor');
    submit(signupForm());
    expect(document.querySelector('.findip-shield-notice-close')).toBeNull();
    vi.useRealTimers();
  });
});

describe('submit-time verdict (1.14.0)', () => {
  // The page's own events are fine; the submit is what Shield judges (a VPN visitor signing up).
  function fetchSequence(onSubmit: () => Promise<unknown> | unknown, enforcement: EnforcementConfig = CONFIG) {
    return vi.fn().mockImplementation((url: string, init: RequestInit) => {
      if (String(url).includes('/identity-key')) {
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) } as Response);
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Body;
      const isSubmit = body.event?.name === 'signup_attempt' && body.event?.source !== 'enforcement';
      const answer = isSubmit ? onSubmit() : 'allow';
      return Promise.resolve(answer).then((recommendation) => ({
        ok: true,
        json: () => Promise.resolve({ request_id: 'r', risk: { score: 10, level: 'low', recommendation }, enforcement }),
      } as Response));
    });
  }

  async function bootWith(fetchMock: ReturnType<typeof vi.fn>) {
    vi.stubGlobal('fetch', fetchMock);
    init({ siteKey: 'pub_test', autoTrack: false, autoDetectForms: false });
    await trackEvent('page_view', { source: 'auto' });
    expect(state.lastRecommendation).toBe('allow');
  }

  const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };

  it('holds a protected submit, asks for its own verdict and stops it on block', async () => {
    const fetchMock = fetchSequence(() => 'block');
    await bootWith(fetchMock);
    const form = signupForm();
    const requestSubmit = vi.spyOn(form, 'requestSubmit');
    expect(submit(form).defaultPrevented).toBe(true);
    await flush();
    expect(document.querySelector('.findip-shield-notice')?.textContent).toBe('Blocked by test.');
    expect(requestSubmit).not.toHaveBeenCalled();
    const sent = responses(fetchMock).map((b) => `${b.event.name}/${b.event.source}/${b.enforcement?.outcome ?? '-'}`);
    expect(sent).toContain('signup_attempt/auto_form_detect/-');
    expect(sent).toContain('signup_attempt/enforcement/blocked');
  });

  it('lets an allowed submit through with the clicked button, and does not report it twice', async () => {
    await bootWith(fetchSequence(() => 'allow'));
    const form = signupForm();
    const button = form.querySelector('button') as HTMLButtonElement;
    button.name = 'register';
    const requestSubmit = vi.spyOn(form, 'requestSubmit').mockImplementation(() => undefined);
    const event = new Event('submit', { bubbles: true, cancelable: true }) as SubmitEvent;
    Object.defineProperty(event, 'submitter', { value: button });
    form.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await flush();
    expect(requestSubmit).toHaveBeenCalledWith(button);
    expect(takeReportedSubmit(form)).toBe(true);
    expect(takeReportedSubmit(form)).toBe(false);
  });

  it('fails open when the verdict does not come in time', async () => {
    await bootWith(fetchSequence(() => new Promise(() => undefined)));
    vi.useFakeTimers();
    const form = signupForm();
    const requestSubmit = vi.spyOn(form, 'requestSubmit').mockImplementation(() => undefined);
    expect(submit(form).defaultPrevented).toBe(true);
    await vi.advanceTimersByTimeAsync(SUBMIT_CHECK_TIMEOUT_MS - 1);
    expect(requestSubmit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(requestSubmit).toHaveBeenCalledTimes(1);
  });

  it('never holds a form whose response cannot act (monitor only)', async () => {
    await bootWith(fetchSequence(() => 'block', { ...CONFIG, actions: { block: 'none', challenge: 'none', monitor: 'none' } }));
    expect(submit(signupForm()).defaultPrevented).toBe(false);
  });
});
