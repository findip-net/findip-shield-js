import type { FindIPConfig } from '../core/config.js';
import { parseScriptTagConfig, resolveConfig, SDK_VERSION } from '../core/config.js';
import { applyConsent, isTrackingAllowed } from '../core/consent.js';
import {
  hasSessionStarted,
  initializeSessionIds,
  markSessionStarted,
  refreshSessionId,
} from '../core/session-ids.js';
import { state } from '../core/state.js';
import {
  attachFormListeners,
  inferFormEvent,
  isRepeatedMessage,
  observeFormViews,
  scanFormMetadata,
} from '../collectors/forms.js';
import { inferPageEvent } from '../collectors/url-inference.js';
import { isGtmPresent } from '../collectors/gtm.js';
import { hasIdentity, resolveIdentity, type IdentifyOptions } from '../core/identify.js';
import { trackEvent } from './track.js';
import { attachEnforcement, isProtectedForm, resolveFormEvent, takeReportedSubmit } from '../core/enforcement.js';
import { requestFormSnapshot } from '../core/snapshot.js';
import { attachSessionField } from '../core/session-field.js';
import { attachLinkSession, consumeLinkToken } from '../core/link-session.js';
import { debug, warn } from '../utils/logger.js';

let unloadHandlerAttached = false;

export function init(options: FindIPConfig): void {
  const scriptConfig = parseScriptTagConfig();
  const merged = { ...scriptConfig, ...options };
  const config = resolveConfig(merged);

  // A WebView page without its app id is refused by Shield app sites: say so once, up front.
  if (config.integration === 'webview' && !config.appId) {
    warn('integration "webview" needs appId (data-app-id): the app\'s bundle id or applicationId, as registered on your Shield app site.');
  }

  state.config = config;
  state.effectivePrivacyMode = config.privacyMode;
  state.initialized = true;

  applyConsent(state.consent.details ?? state.consent.granted);

  if (hasIdentity(config.identify)) identify(config.identify);

  consumeLinkToken();
  initializeSessionIds(config);
  attachUnloadHandler();

  debug('Initialized', {
    privacyMode: state.effectivePrivacyMode,
    gtm: isGtmPresent(),
  });

  if (!isTrackingAllowed()) {
    debug('Tracking disabled by consent');
    return;
  }

  // Before the form tracking listener: enforcement runs first on a submit.
  attachEnforcement();
  attachSessionField();
  attachLinkSession();

  if (config.autoTrack) {
    void sendAutoPageEvents();
  }

  if (config.autoDetectForms) {
    setupFormDetection();
  }
}

/**
 * Tell Shield who the visitor is. The user ID and email are hashed in the
 * browser (SHA-256) and, once the site's identity key is known, encrypted
 * with it so the Shield dashboard can show them; the plain values are never
 * sent. Call it from init({ identify }) or later, e.g. after a login. Pass
 * null to forget the identity (e.g. on logout).
 */
export function identify(options: IdentifyOptions | null): void {
  const previous = state.identityReady;
  state.identityOptions = options;
  state.identityEncryption = null;
  state.identityReady = previous
    .catch(() => undefined)
    .then(() => resolveIdentity(options))
    .then((identity) => {
      state.identity = identity;
      debug('Identity set', Object.keys(identity));
    });
}

async function sendAutoPageEvents(): Promise<void> {
  if (state.pageViewSent) return;
  state.pageViewSent = true;

  if (state.config && !hasSessionStarted(state.config)) {
    markSessionStarted(state.config);
    await trackEvent('session_start', { source: 'auto' });
  }
  await trackEvent('page_view', { source: 'auto' });

  const inference = inferPageEvent();
  if (inference?.event && inference.confidence >= 0.5) {
    await trackEvent(inference.event, {
      source: 'auto_url_detect',
      auto_detected: true,
      confidence: inference.confidence,
      detection_method: inference.detection_method,
    });
  }
}

function setupFormDetection(): void {
  if (state.formListenersAttached) return;
  state.formListenersAttached = true;

  attachFormListeners((form) => {
    // The submit-time check (core/enforcement.ts) already sent this submit.
    if (takeReportedSubmit(form)) return;
    if (!isTrackingAllowed()) return;

    const inference = inferFormEvent(form);
    // The customer's correction (dashboard) beats the heuristics; an ignored
    // form is still counted, as an unrecognised submit.
    const resolved = resolveFormEvent(form, inference);
    // A chat box is reported once per page, not once per message, unless the
    // customer protects the form or said what it is.
    const chosen = (resolved.overridden && !resolved.ignored) || isProtectedForm(form, resolved, inference);
    if (!chosen && isRepeatedMessage(form, resolved.eventName)) return;
    void trackEvent(resolved.eventName, {
      source: 'auto_form_detect',
      auto_detected: true,
      confidence: resolved.overridden ? 1 : inference.confidence,
      detection_method: resolved.overridden ? 'customer_override' : inference.detection_method,
      formMeta: inference.metadata,
      useBeacon: true,
    });
  });

  observeFormViews((form) => {
    if (!isTrackingAllowed()) return;

    const metadata = scanFormMetadata(form);
    const inference = inferFormEvent(form);
    const viewEvent = mapFormToViewEvent(resolveFormEvent(form, inference).eventName);

    if (viewEvent) {
      void trackEvent(viewEvent, {
        source: 'auto_form_detect',
        auto_detected: true,
        confidence: Math.min(inference.confidence, 0.85),
        detection_method: 'form_visibility',
        formMeta: metadata,
      }).then((response) => {
        // Shield has no picture of this form version: this browser takes one
        // when idle (core/snapshot.ts), once per session.
        const wanted = response?.form_snapshot;
        if (wanted?.wanted && wanted.hash && wanted.hash === metadata.outline_hash) {
          requestFormSnapshot(form, metadata, wanted.hash);
        }
      });
    }
  });
}

function mapFormToViewEvent(eventName: string): string | null {
  const map: Record<string, string> = {
    signup_attempt: 'signup_view',
    login_attempt: 'login_view',
    lead_submitted: 'lead_form_view',
    checkout_started: 'checkout_view',
    payment_attempt: 'checkout_view',
    password_reset_attempt: 'password_reset_view',
  };
  return map[eventName] ?? 'form_view';
}

function attachUnloadHandler(): void {
  if (unloadHandlerAttached || typeof window === 'undefined') return;
  unloadHandlerAttached = true;

  window.addEventListener('pagehide', () => {
    if (state.config) refreshSessionId(state.config);
  });
}

export function autoInitFromScript(): void {
  const scriptConfig = parseScriptTagConfig();
  if (scriptConfig.siteKey && !state.initialized) {
    init(scriptConfig as FindIPConfig);
  }
}

export { SDK_VERSION as version };
