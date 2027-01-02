import { init, identify, autoInitFromScript, version } from './api/init.js';
import { track } from './api/track.js';
import { checkSubmitFor } from './core/enforcement.js';
import { getSession, setConsent } from './api/session.js';

export interface FindIPGlobal {
  init: typeof init;
  identify: typeof identify;
  track: typeof track;
  getSession: typeof getSession;
  setConsent: typeof setConsent;
  checkSubmit: typeof checkSubmitFor;
  version: string;
}

const FindIP: FindIPGlobal = {
  init,
  identify,
  track,
  getSession,
  setConsent,
  checkSubmit: checkSubmitFor,
  version,
};

if (typeof window !== 'undefined') {
  (window as Window & { FindIP?: FindIPGlobal }).FindIP = FindIP;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoInitFromScript);
  } else {
    autoInitFromScript();
  }
}

export { init, identify, track, getSession, setConsent, checkSubmitFor as checkSubmit, version };
export type { IdentifyOptions } from './core/identify.js';
export type { SubmitKind } from './core/enforcement.js';
