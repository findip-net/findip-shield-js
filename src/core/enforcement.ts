import { identityKeyEndpoint } from './config.js';
import { state } from './state.js';
import { challengePassedInWindowName, refreshSessionId } from './session-ids.js';
import type { TrackResponse } from './transport.js';
import { inferFormEvent } from '../collectors/forms.js';
import { trackEvent } from '../api/track.js';
import { isTrackingAllowed } from './consent.js';
import { debug } from '../utils/logger.js';

/**
 * In-page enforcement (Shield dashboard → Settings → Enforcement).
 *
 * The setting arrives inside /track responses, so there is no extra request
 * and nothing list-like ever reaches the browser: the API decides per event
 * (risk.recommendation), the page only acts on that decision for the forms
 * in scope. Friction, not a security boundary — anyone posting directly or
 * disabling JavaScript bypasses it; the verify endpoint is the hard check.
 *
 * Fail open everywhere: no setting, no recommendation yet, Turnstile down →
 * the submit goes through.
 */
/** Form types Shield enforces; 'other' = forms it could not recognise (picked one by one in the dashboard). */
export type EnforcementScope = 'signup' | 'login' | 'checkout' | 'lead' | 'password_reset' | 'other';
/** What the customer said a form really is; 'ignore' = never classify or enforce it. */
export type FormOverrideType = EnforcementScope | 'ignore';
export type EnforcementAction = 'stop' | 'slow' | 'challenge' | 'redirect';
export type EnforcementOutcome =
  | 'blocked'
  | 'delayed'
  | 'challenged'
  | 'passed'
  | 'failed'
  | 'redirected';

/** Narrows a scope category to specific forms; every given key must match. */
export interface FormFilter {
  path?: string;
  id?: string;
  name?: string;
  action?: string;
  /** The enforcement type this form uses (SDK 1.7.0): a key of form_types. */
  type?: string;
}

/** A per-form response (SDK 1.7.0): what the site-wide fields say, for one enforcement type. */
export interface FormTypeResponse {
  actions: EnforcementConfig['actions'];
  message?: string;
  challenge_message?: string;
  slow_down_message?: string;
  redirect_url?: string | null;
  slow_down_seconds?: number;
}

/**
 * A customer's correction of what one form is, set in the dashboard: page
 * path plus fingerprint keys (each given key must match). Applied before
 * Shield's own inference, for tracking and enforcement alike.
 */
export interface FormOverride extends FormFilter {
  path: string;
  type: FormOverrideType;
  label?: string;
}

/** What a form submit is called once overrides are applied. */
export interface ResolvedFormEvent {
  eventName: string;
  /** The customer asked Shield to leave this form alone. */
  ignored: boolean;
  /** A customer correction decided the name (reported as detection_method). */
  overridden: boolean;
}

/** A custom rule's in-page overrides, delivered only when that rule decided. */
export interface RuleInPageOverride {
  action?: EnforcementAction | 'none';
  slow_down_seconds?: number;
  message?: string;
  challenge_message?: string;
  slow_down_message?: string;
  redirect_url?: string;
}

export interface EnforcementConfig {
  /** Which verdict sources the page acts on; absent = both. */
  apply?: { verdicts?: boolean; rules?: boolean };
  actions: {
    block: 'stop' | 'redirect' | 'none';
    challenge: 'challenge' | 'slow' | 'stop' | 'none';
    monitor: 'slow' | 'none';
  };
  scope: EnforcementScope[];
  /** Per category: only these forms (absent/empty = every form of the category). */
  form_filters?: Partial<Record<EnforcementScope, FormFilter[]>>;
  /** Per-form enforcement types (SDK 1.7.0), keyed by the `type` a filter names; absent = the site-wide response. */
  form_types?: Record<string, FormTypeResponse>;
  /** Customer corrections of form classification (SDK 1.6.0). */
  form_overrides?: FormOverride[];
  message: string;
  /** Shown above the Turnstile widget (absent = built-in text). */
  challenge_message?: string;
  /** Countdown text; "{seconds}" is replaced (absent = built-in text). */
  slow_down_message?: string;
  redirect_url: string | null;
  slow_down_seconds: number;
  turnstile_site_key: string | null;
}

export interface EnforcementReport {
  action: EnforcementAction;
  outcome: EnforcementOutcome;
}

const CHALLENGE_PASSED_KEY = '_fip_cp';
const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const NOTICE_CLASS = 'findip-shield-notice';
const DEFAULT_MESSAGE =
  'We could not accept this submission from your current connection. Please try again later or contact support.';
const DEFAULT_CHALLENGE_MESSAGE = 'Please complete the quick verification below to continue.';
const DEFAULT_SLOW_DOWN_MESSAGE = 'Please wait {seconds} seconds before submitting.';

const SCOPE_BY_EVENT: Record<string, EnforcementScope> = {
  signup_attempt: 'signup',
  login_attempt: 'login',
  checkout_started: 'checkout',
  payment_attempt: 'checkout',
  lead_submitted: 'lead',
  password_reset_attempt: 'password_reset',
  form_submitted: 'other',
};

/** The submit event a form of each type reports (same table as the Shield API). */
const SUBMIT_EVENT_BY_TYPE: Record<FormOverrideType, string> = {
  signup: 'signup_attempt',
  login: 'login_attempt',
  checkout: 'checkout_started',
  lead: 'lead_submitted',
  password_reset: 'password_reset_attempt',
  other: 'form_submitted',
  ignore: 'form_submitted',
};
const OVERRIDE_DETECTION = 'customer_override';

// Forms whose next submit event must pass through untouched (our own
// re-submit after a delay or a passed challenge).
const approved = new WeakSet<HTMLFormElement>();
// Forms currently counting down / showing a widget / waiting for a verdict.
const pending = new WeakSet<HTMLFormElement>();
// Forms whose re-submit must not be reported again: the submit-time check
// already sent that submit event (init.ts's form listener asks).
const reportedSubmits = new WeakSet<HTMLFormElement>();
// The button the visitor clicked, so a re-submit sends its name and value
// (WooCommerce registers only when `register` is in the POST).
const submitters = new WeakMap<HTMLFormElement, HTMLElement | null>();
// Submits that are not form submits (checkSubmitFor): who waits for the answer,
// told true to go ahead or false to stay, instead of the form being submitted.
const waiting = new WeakMap<HTMLFormElement, (allowed: boolean) => void>();
const openChecks = new WeakMap<HTMLFormElement, Promise<boolean>>();
// Forms whose last submit came through checkSubmitFor: the page sends them, never the SDK.
const sentByPage = new WeakSet<HTMLFormElement>();
/** How long a protected form waits for the verdict on its own submit before letting it through. */
export const SUBMIT_CHECK_TIMEOUT_MS = 2000;
let attached = false;
let redirected = false;
let turnstileLoading: Promise<TurnstileApi | null> | null = null;

interface TurnstileApi {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      callback: (token: string) => void;
      'error-callback'?: (code?: string) => boolean | void;
      'expired-callback'?: () => void;
    },
  ): string;
  reset(widgetId?: string): void;
}

/** Test hook: where 'redirect' sends the visitor. */
export const navigation = {
  assign(url: string): void {
    window.location.assign(url);
  },
};

export function isEnforcementConfig(value: unknown): value is EnforcementConfig {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const actions = v.actions as Record<string, unknown> | undefined;
  return Boolean(
    actions &&
    typeof actions.block === 'string' &&
    typeof actions.challenge === 'string' &&
    typeof actions.monitor === 'string' &&
    Array.isArray(v.scope),
  );
}

/** Called for every /track response: remembers the setting and the decision. */
export function applyTrackResponse(response: TrackResponse): void {
  if (isEnforcementConfig(response.enforcement)) {
    state.enforcement = response.enforcement;
  }
  const recommendation = response.risk?.recommendation;
  if (typeof recommendation === 'string') {
    state.lastRecommendation = recommendation;
    const rule = response.risk?.rule;
    state.lastRule =
      rule && typeof rule.name === 'string'
        ? { name: rule.name, inPage: sanitizeOverride(rule.in_page) }
        : null;
  }

  // 'redirect' acts as soon as the page is known to be blocked, not only on
  // a submit — but never from the redirect target itself (loop guard).
  const config = state.enforcement;
  if (!config || state.lastRecommendation !== 'block' || !sourceApplies(config)) return;
  const override = state.lastRule?.inPage ?? null;
  const action = override?.action ?? config.actions.block;
  const url = override?.redirect_url ?? config.redirect_url;
  if (action === 'redirect' && url && !redirected && !onRedirectTarget(url)) {
    redirect(url, null);
  }
}

/** Does the page act on the current verdict's source (Shield score vs. custom rule)? */
function sourceApplies(config: EnforcementConfig): boolean {
  const apply = config.apply ?? {};
  return state.lastRule ? apply.rules !== false : apply.verdicts !== false;
}

const OVERRIDE_ACTIONS = new Set(['stop', 'slow', 'challenge', 'redirect', 'none']);

function sanitizeOverride(raw: unknown): RuleInPageOverride | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const out: RuleInPageOverride = {};
  if (typeof r.action === 'string' && OVERRIDE_ACTIONS.has(r.action)) {
    out.action = r.action as RuleInPageOverride['action'];
  }
  if (typeof r.slow_down_seconds === 'number' && r.slow_down_seconds > 0) {
    out.slow_down_seconds = r.slow_down_seconds;
  }
  if (typeof r.message === 'string' && r.message) out.message = r.message;
  if (typeof r.challenge_message === 'string' && r.challenge_message) {
    out.challenge_message = r.challenge_message;
  }
  if (typeof r.slow_down_message === 'string' && r.slow_down_message) {
    out.slow_down_message = r.slow_down_message;
  }
  if (typeof r.redirect_url === 'string' && r.redirect_url) out.redirect_url = r.redirect_url;
  return Object.keys(out).length > 0 ? out : null;
}

function onRedirectTarget(url: string): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const target = new URL(url, window.location.href);
    return target.origin === window.location.origin && target.pathname === window.location.pathname;
  } catch {
    return true;
  }
}

export function attachEnforcement(): void {
  if (attached || typeof document === 'undefined') return;
  attached = true;
  restoreChallengePassed();
  // Capture phase, registered before the tracking listener in init(): a
  // stopped submit never reaches the page's own handlers.
  document.addEventListener('submit', onSubmit, true);
}

/** Test hook. */
export function detachEnforcement(): void {
  if (!attached || typeof document === 'undefined') return;
  document.removeEventListener('submit', onSubmit, true);
  attached = false;
  redirected = false;
  turnstileLoading = null;
}

function restoreChallengePassed(): void {
  try {
    const stored = sessionStorage.getItem(CHALLENGE_PASSED_KEY);
    if (stored && stored === state.session.sessionId) state.challengePassed = true;
  } catch {
    // storage unavailable
  }
  if (!state.challengePassed && state.config && challengePassedInWindowName(state.config)) {
    state.challengePassed = true;
  }
}

function rememberChallengePassed(): void {
  state.challengePassed = true;
  try {
    sessionStorage.setItem(CHALLENGE_PASSED_KEY, state.session.sessionId);
  } catch {
    // storage unavailable
  }
  // Rewrites window.name with the passed flag when that is what carries the session.
  if (state.config) refreshSessionId(state.config);
}

type FormMeta = { form_id: string | null; form_name: string | null; form_action: string | null };

/** The page path the dashboard stores: lowercase pathname, no query or fragment. */
function currentPagePath(): string {
  return typeof window !== 'undefined' ? window.location.pathname.toLowerCase() : '';
}

/** Every key the filter carries must match the form (a filter with no keys matches nothing). */
function filterMatches(f: FormFilter, form: HTMLFormElement, meta: FormMeta, path: string): boolean {
  if (!f || typeof f !== 'object') return false;
  const keys = (['path', 'id', 'name', 'action'] as const).filter(
    (k) => typeof f[k] === 'string' && f[k],
  );
  if (keys.length === 0) return false;
  return keys.every((k) => {
    switch (k) {
      case 'path':
        return f.path === path;
      case 'id':
        return f.id === (meta.form_id ?? form.id);
      case 'name':
        return f.name === meta.form_name;
      case 'action':
        return f.action === meta.form_action;
    }
  });
}

/** The filter this form matches, `true` when the category has no filters, null when none matches. */
function matchingFilter(
  form: HTMLFormElement,
  meta: FormMeta,
  filters: FormFilter[] | undefined,
): FormFilter | true | null {
  if (!filters || filters.length === 0) return true;
  const path = currentPagePath();
  return filters.find((f) => filterMatches(f, form, meta, path)) ?? null;
}

/**
 * What the site does for this form: the enforcement type its filter names
 * (SDK 1.7.0), falling back field by field to the site-wide response, which
 * is all older payloads carry.
 */
function responseFor(config: EnforcementConfig, filter: FormFilter | true): FormTypeResponse {
  const type = filter !== true && typeof filter.type === 'string' ? config.form_types?.[filter.type] : undefined;
  const actions = type?.actions;
  const valid =
    actions &&
    typeof actions.block === 'string' &&
    typeof actions.challenge === 'string' &&
    typeof actions.monitor === 'string';
  return {
    actions: valid ? actions : config.actions,
    message: type?.message || config.message,
    challenge_message: type?.challenge_message || config.challenge_message,
    slow_down_message: type?.slow_down_message || config.slow_down_message,
    redirect_url: type && type.redirect_url !== undefined ? type.redirect_url : config.redirect_url,
    slow_down_seconds:
      typeof type?.slow_down_seconds === 'number' ? type.slow_down_seconds : config.slow_down_seconds,
  };
}

/**
 * Applies the site's form corrections to an inference: the customer's word
 * beats the heuristics. Without a matching correction the inference stands.
 */
export function resolveFormEvent(
  form: HTMLFormElement,
  inference: { eventName: string; metadata: FormMeta },
): ResolvedFormEvent {
  const overrides = state.enforcement?.form_overrides;
  if (!overrides || overrides.length === 0) {
    return { eventName: inference.eventName, ignored: false, overridden: false };
  }
  const path = currentPagePath();
  const match = overrides.find(
    (o) => o && typeof o === 'object' && typeof o.type === 'string' && o.type in SUBMIT_EVENT_BY_TYPE
      && filterMatches(o, form, inference.metadata, path),
  );
  if (!match) return { eventName: inference.eventName, ignored: false, overridden: false };
  return { eventName: SUBMIT_EVENT_BY_TYPE[match.type], ignored: match.type === 'ignore', overridden: true };
}

function scopeFor(eventName: string): EnforcementScope | null {
  return SCOPE_BY_EVENT[eventName] ?? null;
}

function resolveAction(
  config: EnforcementConfig,
  actions: EnforcementConfig['actions'],
): EnforcementAction | null {
  const override = state.lastRule?.inPage;
  if (override?.action) {
    if (override.action === 'none') return null;
    if (override.action === 'challenge' && !config.turnstile_site_key) return 'slow';
    return override.action;
  }
  switch (state.lastRecommendation) {
    case 'block':
      return actions.block === 'none' ? null : actions.block;
    case 'challenge': {
      if (actions.challenge === 'none') return null;
      if (actions.challenge === 'challenge' && !config.turnstile_site_key) return 'slow';
      return actions.challenge;
    }
    case 'monitor':
      return actions.monitor === 'none' ? null : actions.monitor;
    default:
      return null;
  }
}

/** Consumed by the form-tracking listener: true once for a re-submit the submit-time check already reported. */
export function takeReportedSubmit(form: HTMLFormElement): boolean {
  if (!reportedSubmits.has(form)) return false;
  reportedSubmits.delete(form);
  return true;
}

/** Whether this form's response could do anything at all (a monitor-only type never acts, so never waits). */
function canAct(actions: EnforcementConfig['actions']): boolean {
  return actions.block !== 'none' || actions.challenge !== 'none' || actions.monitor !== 'none';
}

type Inference = ReturnType<typeof inferFormEvent>;
type Resolved = ReturnType<typeof resolveFormEvent>;

/** Whether the site protects this form, whatever its response is set to do. */
export function isProtectedForm(form: HTMLFormElement, resolved: Resolved, inference: Inference): boolean {
  const config = state.enforcement;
  const scope = scopeFor(resolved.eventName);
  if (!config || resolved.ignored || !scope || !config.scope.includes(scope)) return false;
  return matchingFilter(form, inference.metadata, config.form_filters?.[scope]) !== null;
}

interface SubmitPlan {
  config: EnforcementConfig;
  filter: FormFilter | true;
  response: FormTypeResponse;
  /** What to do now; null = ask for this submit's own verdict first. */
  action: EnforcementAction | null;
}

/** What protection does with this submit; null = nothing, let it go. */
function planFor(form: HTMLFormElement, resolved: Resolved, inference: Inference): SubmitPlan | null {
  const config = state.enforcement;
  if (!config || state.challengePassed || resolved.ignored) return null;
  const scope = scopeFor(resolved.eventName);
  if (!scope || !config.scope.includes(scope)) return null;
  const filter = matchingFilter(form, inference.metadata, config.form_filters?.[scope]);
  if (!filter) return null;
  const response = responseFor(config, filter);

  const action =
    state.lastRecommendation && sourceApplies(config) ? resolveAction(config, response.actions) : null;
  // Wait for this submit's own verdict only when the page has no decisive one
  // yet (none, allow or monitor) and this form's response could act on it.
  const weakVerdict = !state.lastRecommendation || state.lastRecommendation === 'allow' || state.lastRecommendation === 'monitor';
  if (!action && !(weakVerdict && canAct(response.actions))) return null;
  return { config, filter, response, action };
}

function onSubmit(event: Event): void {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  if (approved.has(form)) {
    approved.delete(form);
    return;
  }
  if (!state.enforcement || state.challengePassed) return;

  const inference = inferFormEvent(form);
  const resolved = resolveFormEvent(form, inference);
  const plan = planFor(form, resolved, inference);
  if (!plan) return;

  event.preventDefault();
  event.stopImmediatePropagation();
  if (pending.has(form)) return;
  sentByPage.delete(form);
  submitters.set(form, (event as SubmitEvent).submitter ?? null);

  if (plan.action) {
    act(form, plan.action, resolved, inference, plan.config, plan.response);
    return;
  }
  // Submit-time check (SDK 1.14.0): the verdict on a submit is decided when
  // Shield sees that submit (a VPN visitor's views are fine, their signup is
  // not), so a protected form sends its submit now and waits for the answer,
  // instead of letting it through on the verdict of an earlier view.
  void checkSubmit(form, resolved, inference, plan.filter);
}

/** The kinds of submit checkSubmitFor() can be told about. */
export type SubmitKind = Exclude<FormOverrideType, 'ignore'>;

/**
 * The same protection for a submit that is not a form submit: a page that
 * sends its form from a button click (WooCommerce's Checkout block) asks here
 * before it sends. Resolves true to go ahead, false when the visitor was
 * stopped, redirected or closed the check. Reports the submit as an ordinary
 * one would be, and never rejects: anything unexpected lets the visitor through.
 */
export function checkSubmitFor(form: HTMLFormElement, kind?: SubmitKind): Promise<boolean> {
  const open = openChecks.get(form);
  if (open) return open;
  const check = runCheck(form, kind)
    .catch((err) => {
      debug('Submit check failed — failing open', err);
      return true;
    })
    .then((allowed) => {
      waiting.delete(form);
      openChecks.delete(form);
      return allowed;
    });
  if (form instanceof HTMLFormElement) openChecks.set(form, check);
  return check;
}

async function runCheck(form: HTMLFormElement, kind: SubmitKind | undefined): Promise<boolean> {
  if (!state.initialized || !isTrackingAllowed()) return true;
  const inference = inferFormEvent(form);
  const resolved = resolveFormEvent(form, inference);
  // The page knows what it sends, so its word beats the heuristics, which only
  // refine it (checkout_started or payment_attempt). The customer's beats both.
  const named = kind ? SUBMIT_EVENT_BY_TYPE[kind] : undefined;
  if (named && !resolved.overridden && !resolved.ignored && scopeFor(resolved.eventName) !== scopeFor(named)) {
    resolved.eventName = named;
  }

  const plan = planFor(form, resolved, inference);
  if (!plan) {
    // Nothing protects it: reported like any form submit, if the site reports those.
    if (state.config?.autoDetectForms) {
      void trackEvent(resolved.eventName, {
        source: 'auto_form_detect',
        auto_detected: true,
        confidence: resolved.overridden ? 1 : inference.confidence,
        detection_method: resolved.overridden ? OVERRIDE_DETECTION : inference.detection_method,
        formMeta: inference.metadata,
        useBeacon: true,
      });
    }
    return true;
  }
  removeNotice(form); // an earlier attempt's, whose close button answers nobody
  sentByPage.add(form);
  return new Promise<boolean>((resolve, reject) => {
    waiting.set(form, resolve);
    if (plan.action) act(form, plan.action, resolved, inference, plan.config, plan.response);
    else checkSubmit(form, resolved, inference, plan.filter).catch(reject);
  });
}

async function checkSubmit(form: HTMLFormElement, resolved: Resolved, inference: Inference, filter: FormFilter | true): Promise<void> {
  pending.add(form);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reply = await Promise.race([
    trackEvent(resolved.eventName, {
      source: 'auto_form_detect',
      auto_detected: true,
      confidence: resolved.overridden ? 1 : inference.confidence,
      detection_method: resolved.overridden ? OVERRIDE_DETECTION : inference.detection_method,
      formMeta: inference.metadata,
    }),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), SUBMIT_CHECK_TIMEOUT_MS);
    }),
  ]).catch(() => null);
  if (timer) clearTimeout(timer);
  pending.delete(form);

  // A reply already went through applyTrackResponse: the verdict and setting are current.
  const config = state.enforcement;
  const response = config ? responseFor(config, filter) : null;
  const action =
    reply && config && response && !state.challengePassed && sourceApplies(config)
      ? resolveAction(config, response.actions)
      : null;
  if (!action || !config || !response) {
    // Fail open: no answer in time, or nothing to do. The submit was reported.
    if (!waiting.has(form)) reportedSubmits.add(form);
    resubmit(form);
    return;
  }
  debug('Submit-time verdict', state.lastRecommendation);
  act(form, action, resolved, inference, config, response);
}

function act(
  form: HTMLFormElement,
  action: EnforcementAction,
  resolved: Resolved,
  inference: Inference,
  config: EnforcementConfig,
  response: FormTypeResponse,
): void {
  const report = (outcome: EnforcementOutcome, useBeacon = false) =>
    void trackEvent(resolved.eventName, {
      source: 'enforcement',
      auto_detected: true,
      confidence: resolved.overridden ? 1 : inference.confidence,
      detection_method: resolved.overridden ? OVERRIDE_DETECTION : inference.detection_method,
      formMeta: inference.metadata,
      enforcement: { action, outcome },
      useBeacon,
    });

  // A custom rule's in-page overrides beat the form's enforcement type,
  // which beats the site defaults.
  const override = state.lastRule?.inPage ?? null;
  const message = override?.message || response.message || DEFAULT_MESSAGE;
  const challengeMessage =
    override?.challenge_message || response.challenge_message || DEFAULT_CHALLENGE_MESSAGE;
  const slowMessage =
    override?.slow_down_message || response.slow_down_message || DEFAULT_SLOW_DOWN_MESSAGE;
  const redirectUrl = override?.redirect_url ?? response.redirect_url ?? null;
  const slowSeconds = override?.slow_down_seconds ?? response.slow_down_seconds ?? config.slow_down_seconds;

  debug(
    'Enforcement',
    action,
    'on',
    resolved.eventName,
    state.lastRule ? `(rule ${state.lastRule.name})` : '',
  );
  switch (action) {
    case 'stop':
      showNotice(form, message, { dismissible: true });
      report('blocked');
      settle(form, false);
      return;
    case 'redirect':
      if (redirectUrl) {
        redirect(redirectUrl, () => report('redirected', true));
      } else {
        showNotice(form, message, { dismissible: true });
        report('blocked');
      }
      settle(form, false);
      return;
    case 'slow':
      slowDown(form, slowSeconds, slowMessage, () => report('delayed'));
      return;
    case 'challenge':
      challenge(form, config, slowSeconds, slowMessage, challengeMessage, report);
      return;
  }
}

function redirect(url: string, beforeLeave: (() => void) | null): void {
  if (redirected) return;
  redirected = true;
  if (beforeLeave) beforeLeave();
  navigation.assign(url);
}

function slowDown(
  form: HTMLFormElement,
  seconds: number,
  template: string,
  onDelayed: () => void,
): void {
  pending.add(form);
  const total = Math.max(1, Math.round(seconds));
  let remaining = total;
  const notice = showNotice(form, countdownText(template, remaining));
  onDelayed();
  const timer = setInterval(() => {
    remaining -= 1;
    if (remaining > 0) {
      setNoticeText(notice, countdownText(template, remaining));
      return;
    }
    clearInterval(timer);
    removeNotice(form);
    pending.delete(form);
    resubmit(form);
  }, 1000);
}

function countdownText(template: string, seconds: number): string {
  return template.replace(/\{seconds\}/g, String(seconds));
}

function challenge(
  form: HTMLFormElement,
  config: EnforcementConfig,
  slowSeconds: number,
  slowMessage: string,
  challengeMessage: string,
  report: (outcome: EnforcementOutcome) => void,
): void {
  const siteKey = config.turnstile_site_key;
  if (!siteKey) {
    slowDown(form, slowSeconds, slowMessage, () => report('delayed'));
    return;
  }
  pending.add(form);
  // Closable: a visitor who cannot pass can always get back to the page, and
  // closing frees the form so the next submit starts a fresh check.
  const notice = showNotice(form, challengeMessage, {
    dismissible: true,
    onDismiss: () => {
      pending.delete(form);
      settle(form, false);
    },
  });
  const container = document.createElement('div');
  container.className = `${NOTICE_CLASS}-widget`;
  notice.appendChild(container);
  report('challenged');

  // One 'failed' per check: the widget retries on its own while the dialog is open.
  let failureReported = false;
  const reportFailure = () => {
    if (failureReported) return;
    failureReported = true;
    report('failed');
  };
  const letThrough = () => {
    removeNotice(form);
    pending.delete(form);
    resubmit(form);
  };
  const finish = (passed: boolean) => {
    if (passed) {
      rememberChallengePassed();
      report('passed');
      letThrough();
    } else {
      reportFailure();
      setNoticeText(notice, CHALLENGE_FAILED_MESSAGE);
    }
  };

  void loadTurnstile().then((turnstile) => {
    if (!turnstile) {
      // Turnstile could not load: fail open.
      removeNotice(form);
      pending.delete(form);
      resubmit(form);
      return;
    }
    // Holder rather than a const: Turnstile may invoke callbacks before
    // render() returns the widget id.
    const widget: { id?: string } = {};
    widget.id = turnstile.render(container, {
      sitekey: siteKey,
      callback: (token) => {
        void verifyChallenge(token).then((passed) => {
          if (!passed && widget.id !== undefined) turnstile.reset(widget.id);
          finish(passed);
        });
      },
      // A setup error (key not valid for this domain, widget cannot load) is
      // the site's to fix, never the visitor's: the form goes through, the
      // way it does when Turnstile cannot load at all. A failed or timed-out
      // check stays failed, with the widget reset for another try.
      'error-callback': (code?: string) => {
        if (isTurnstileSetupError(code)) {
          debug('Turnstile setup error', code, '— failing open');
          reportFailure();
          letThrough();
        } else {
          finish(false);
          if (widget.id !== undefined) turnstile.reset(widget.id);
        }
        return true;
      },
      'expired-callback': () => {
        if (widget.id !== undefined) turnstile.reset(widget.id);
      },
    });
  });
}

const CHALLENGE_FAILED_MESSAGE = 'Verification failed. Please try again, or close this and check your connection.';

/**
 * Turnstile client error codes that mean the widget cannot run here at all
 * (developers.cloudflare.com/turnstile/troubleshooting/client-side-errors/):
 * everything except a timed-out check (1106xx), a client clock problem
 * (200100), a generic execution failure (300xxx) and a failed challenge
 * (600xxx), which are what a bot or a flaky connection produce. Without a
 * code nothing is known, so it counts as a failed check.
 */
export function isTurnstileSetupError(code: string | undefined): boolean {
  if (!code) return false;
  return !/^(1106|200100|300|600)/.test(String(code));
}

async function verifyChallenge(token: string): Promise<boolean> {
  const config = state.config;
  if (!config || typeof fetch !== 'function') return true;
  const url = identityKeyEndpoint(config.endpoint).replace(/\/identity-key$/, '/challenge');
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({
        site_key: config.siteKey,
        session_id: state.session.sessionId,
        token,
      }),
      credentials: 'omit',
    });
    if (!response.ok) return response.status >= 500; // server trouble → fail open
    const body = (await response.json()) as { passed?: boolean };
    return body.passed === true;
  } catch (err) {
    debug('Challenge verification failed — failing open', err);
    return true;
  }
}

function loadTurnstile(): Promise<TurnstileApi | null> {
  if (turnstileLoading) return turnstileLoading;
  const w = window as Window & { turnstile?: TurnstileApi };
  if (w.turnstile) {
    turnstileLoading = Promise.resolve(w.turnstile);
    return turnstileLoading;
  }
  turnstileLoading = new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.onload = () => resolve(w.turnstile ?? null);
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });
  return turnstileLoading;
}

/** Answers a waiting checkSubmitFor(); false when nobody waits (an ordinary form submit). */
function settle(form: HTMLFormElement, allowed: boolean): boolean {
  const done = waiting.get(form);
  if (!done) return false;
  waiting.delete(form);
  done(allowed);
  return true;
}

function resubmit(form: HTMLFormElement): void {
  // A check that passes after the visitor closed it has nobody waiting.
  if (settle(form, true) || sentByPage.has(form)) return;
  approved.add(form);
  const submitter = submitters.get(form) ?? null;
  submitters.delete(form);
  if (typeof form.requestSubmit === 'function') {
    try {
      // With the clicked button, so its name/value is posted like the original submit.
      if (submitter && submitter.isConnected && (submitter as HTMLButtonElement).form === form) {
        form.requestSubmit(submitter);
        return;
      }
    } catch {
      // not a submit button of this form: fall through
    }
    form.requestSubmit();
  } else {
    form.submit();
  }
}

/**
 * The visitor-facing notice: a small dialog floating over the page, centred,
 * with a dimmed backdrop, so it is seen wherever the form sits (in a footer,
 * a collapsed panel or below the fold). One per form; the card keeps the
 * `findip-shield-notice` class so a site's own CSS still applies.
 */
const notices = new WeakMap<HTMLFormElement, HTMLElement>();
const NOTICE_STYLE_ID = `${NOTICE_CLASS}-style`;
const NOTICE_CSS = [
  `.${NOTICE_CLASS}-backdrop{position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(15,23,42,.45);box-sizing:border-box}`,
  `.${NOTICE_CLASS}{position:relative;width:100%;max-width:420px;padding:22px 40px;border-radius:12px;background:#fff;color:#1e293b;border:1px solid #e2e8f0;box-shadow:0 20px 50px rgba(15,23,42,.3);font:inherit;font-size:15px;line-height:1.5;text-align:center;box-sizing:border-box;outline:none}`,
  `.${NOTICE_CLASS}-text{display:block;white-space:pre-line;word-wrap:break-word}`,
  `.${NOTICE_CLASS}-widget{display:flex;justify-content:center;margin-top:14px;min-height:65px}`,
  `.${NOTICE_CLASS}-close{position:absolute;top:8px;right:8px;width:32px;height:32px;padding:0;border:0;border-radius:8px;background:transparent;color:#64748b;font:inherit;font-size:22px;line-height:32px;cursor:pointer}`,
  `.${NOTICE_CLASS}-close::before{content:"\\00d7"}`,
  `.${NOTICE_CLASS}-close:hover,.${NOTICE_CLASS}-close:focus{background:#f1f5f9;color:#0f172a;outline:none}`,
].join('');

function ensureNoticeStyles(): void {
  if (document.getElementById(NOTICE_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = NOTICE_STYLE_ID;
  style.textContent = NOTICE_CSS;
  (document.head || document.documentElement).appendChild(style);
}

function noticeText(notice: HTMLElement): HTMLElement {
  return notice.querySelector<HTMLElement>(`.${NOTICE_CLASS}-text`) ?? notice;
}

function setNoticeText(notice: HTMLElement, text: string): void {
  noticeText(notice).textContent = text;
}

function removeNotice(form: HTMLFormElement, dismissed = false): void {
  const backdrop = notices.get(form);
  if (!backdrop) return;
  notices.delete(form);
  if (dismissed) (backdrop as HTMLElement & { _fipDismiss?: () => void })._fipDismiss?.();
  const restore = (backdrop as HTMLElement & { _fipFocus?: Element | null })._fipFocus;
  backdrop.remove();
  if (restore instanceof HTMLElement && restore.isConnected) restore.focus();
}

function showNotice(
  form: HTMLFormElement,
  text: string,
  options: { dismissible?: boolean; onDismiss?: () => void } = {},
): HTMLElement {
  ensureNoticeStyles();
  let backdrop = notices.get(form);
  if (backdrop && !backdrop.isConnected) {
    notices.delete(form);
    backdrop = undefined;
  }
  if (!backdrop) {
    backdrop = document.createElement('div');
    backdrop.className = `${NOTICE_CLASS}-backdrop`;
    const notice = document.createElement('div');
    notice.className = NOTICE_CLASS;
    notice.setAttribute('role', 'alertdialog');
    notice.setAttribute('aria-modal', 'true');
    notice.setAttribute('aria-live', 'assertive');
    notice.tabIndex = -1;
    const span = document.createElement('span');
    span.className = `${NOTICE_CLASS}-text`;
    notice.appendChild(span);
    if (options.dismissible) {
      const close = document.createElement('button');
      close.type = 'button';
      close.className = `${NOTICE_CLASS}-close`;
      close.setAttribute('aria-label', 'Close');
      close.addEventListener('click', () => removeNotice(form, true));
      notice.appendChild(close);
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) removeNotice(form, true);
      });
      notice.addEventListener('keydown', (e) => {
        if ((e as KeyboardEvent).key === 'Escape') removeNotice(form, true);
      });
      (backdrop as HTMLElement & { _fipDismiss?: () => void })._fipDismiss = options.onDismiss;
    }
    backdrop.appendChild(notice);
    (backdrop as HTMLElement & { _fipFocus?: Element | null })._fipFocus = document.activeElement;
    document.body.appendChild(backdrop);
    notices.set(form, backdrop);
    notice.focus({ preventScroll: true });
  }
  const notice = backdrop.querySelector<HTMLElement>(`.${NOTICE_CLASS}`)!;
  setNoticeText(notice, text);
  return notice;
}
