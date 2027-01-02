# Changelog

All notable changes to this package are documented here.

## 1.15.1 - 2027-01-03

### Fixed

- Saved-card labels, such as "Visa ending in 4242 (expires 12/27)", no longer
  reach Shield. The form outline leaves out any label or button text with four
  digits in a row or a month/year, and the form picture covers those digits.
  Shield takes a new picture of each form once, replacing the older one.

## 1.15.0 - 2027-01-02

### Added

- `FindIP.checkSubmit(form, kind?)` protects a submit that is not a form
  submit, such as a checkout that sends its order from a button click. It
  reports the submit as an ordinary one would be, runs the protection set for that form in the dashboard
  (stop, slow down, Turnstile or redirect) and resolves to `true` to go ahead
  or `false` to stay. It never rejects, and lets the visitor through when
  Shield does not answer within 2 seconds. In-page only: confirm decisions
  that matter on your server.

## 1.14.2 - 2026-12-27

### Changed

- README only: the list of network signals now names the ones Shield reports
  today (VPN, proxy, Tor, relay and malicious IPs). The SDK's behaviour is the
  same as 1.14.1, so there is no need to update.

## 1.14.1 - 2026-12-27

### Changed

- A chat box is reported once per page load and page path instead of once per
  message. A form with a single message field that Shield does not recognise as
  a signup, login, lead, checkout or payment form used to send a
  `form_submitted` event for every message, so a busy chat could use up a
  site's daily events. Forms you protect, or whose type you set in the
  dashboard, are still reported on every submit, and so is anything you send
  with `track()`. A custom submit-velocity rule on *other* forms no longer
  counts repeated messages from an unprotected chat box.

## 1.14.0 - 2026-12-17

### Changed

- A protected form now waits for the verdict on its own submit. Shield judges
  a submit when it sees it (for example a VPN visitor's signup, while their
  page views are fine), but that answer used to arrive after the form had
  already gone through, so in-page protection only acted on verdicts from
  earlier events. When the page has no decisive verdict yet (none, `allow` or
  `monitor`) and the form's protection can act, the SDK holds the submit, sends
  it, and stops, challenges or slows it as the answer says. With no answer
  within 2 seconds the submit goes through. Unprotected forms and
  monitor-only protections never wait, and the submit is reported once.

### Fixed

- A submit that Shield let through after a delay or a passed challenge now
  sends the button the visitor clicked, so its name and value reach the server
  (WooCommerce registers an account only when `register` is in the POST).

## 1.13.3 - 2026-12-17

### Privacy

- The page URL sent with each event no longer includes the query string or
  fragment, nor any `user:password@` part. These often carry login tokens,
  OAuth access tokens, or reset and cart-recovery links with email addresses.
  UTM parameters and gclid/fbclid presence are still reported separately.
  FindIP's ingest already drops them for every SDK version.

## 1.13.2 - 2026-11-22

### Fixed

- The package's types now resolve under TypeScript's `node16` and `nodenext`
  module resolution, for both `import` and `require`. The declaration files
  used relative imports without a file extension, which TypeScript does not
  follow in an ES module package under those settings, so most exports were
  typed as `any`. No runtime change: the built bundles differ from 1.13.1 only
  in the version number. (#29)

## 1.13.1 - 2026-11-04

### Fixed

- A Turnstile check no longer traps the visitor. When Turnstile reports a
  setup error (the site key is not valid for the domain, or the widget
  cannot load), the form is sent, as it already was when the Turnstile
  script could not load. A failed check still stops the submit, but the
  widget resets for another try and the dialog can be closed with its
  close button, Escape or a click outside it; the next submit starts a
  fresh check. Before, a site with a misconfigured key left every
  challenged visitor in a dialog they could not close.
- A check that keeps failing while the dialog is open reports `failed`
  once, not on every automatic retry.

## 1.13.0 - 2026-10-29

### Added

- Pages inside a mobile app's WebView (Capacitor, Ionic, Cordova, a native
  WebView) can report to a FindIP Shield **mobile app** site. `integration`
  accepts `webview`, and the new `appId` option (`data-app-id` on the script
  tag) names the app: the iOS bundle identifier or Android applicationId
  registered on the site. It is sent as `app.bundle_id` with every event,
  only when it has the shape Shield accepts. The SDK warns once in the
  console when `integration` is `webview` without an `appId`, because an app
  site refuses those events. Websites are unchanged: without `appId` no
  `app` block is sent.

### Changed

- README: a section on pages inside a mobile app, and what Shield costs and
  why it is free.

## 1.12.0 - 2026-10-11

### Added

- `npx @findip/shield init [--site-key pub_xxx] [--dry-run] [--yes]`: a
  command that sets up Shield in the project it is run in. It detects
  Next.js (App Router or Pages Router), React + Vite, Vue + Vite, SvelteKit,
  Astro or a plain HTML site, prints what it found and what it will change,
  and asks before writing. For npm projects it prints the install command for
  the project's package manager, adds the framework's site key variable to
  `.env.example` (and the key itself to `.env.local` when `--site-key` is
  given) and creates one file that starts the SDK in the browser. For plain
  HTML it prints the script tag. It never overwrites a file: when the init
  file exists or the project already uses Shield, it prints the snippet and
  changes nothing. It makes no network request and never handles the secret
  key. The package now has a `bin` entry and publishes the `cli/` folder;
  the browser SDK is unchanged.

### Changed

- README: use cases (risky signups, free-trial abuse, checkout and payment
  risk, login abuse, traffic quality), the measured bundle size, links to the
  framework examples and the FindIP MCP server. The install example no longer
  shows `autoDetectForms` together with an explicit `track('signup_attempt')`
  for the same form, which recorded each signup twice; a new section explains
  when to rely on form detection and when to call `track()`.
- npm keywords: `signup-fraud`, `checkout-fraud`, `bot-detection`,
  `visitor-risk`, `google-tag-manager`.

### Fixed

- `init()` no longer throws when it is called from a synchronous script in
  `<head>`, before the browser has created `<body>`. Form detection now
  starts once the document has been parsed: every form present at
  `DOMContentLoaded` is reported, and forms added later are picked up as
  before. Nothing changes for pages that call `init()` after the body exists.

## 1.11.0 - 2026-10-05

### Added

- Every event now says where the session ID is kept, in `session.storage`:
  `cookie` (the normal case), `session_storage` (the cookie could not be
  written), `window_name` (sessionStorage was refused too), `link` (it
  arrived in a link token, see `linkSession`) or `memory` (the browser keeps
  nothing, so the ID is lost on the next page load). Shield uses it to mark
  visitors who block cookies.
- Every event also says where the visitor ID is kept, in
  `session.visitor_storage`: `cookie`, `local_storage` (the cookie could not
  be written) or `none`. The Shield dashboard shows both values as
  "Recognised by".
- When the cookie and sessionStorage are both refused, the session ID is
  carried in the tab's `window.name` (`_fip_sid=<site key>.<session id>.<last
  seen>`), so the pages of one visit in one tab stay one session and a passed
  challenge is remembered. It expires like the session cookie
  (`sessionCookieDurationMinutes`), is tied to the site key, and ends with
  the tab. The SDK only writes an empty `window.name`: if the page or its
  opener named the window, the name is left alone. The SDK clears its value
  again once the cookie or sessionStorage works.
- When the browser keeps nothing at all, Shield answers with a session ID it
  derives itself, the same on every page of the visit, and the SDK adopts it:
  `getSession()`, the challenge check and form snapshots use that ID from the
  first `/track` response on. Before that response `getSession()` returns a
  temporary ID.
- `sessionField` option (off by default; `data-session-field` on the script
  tag): adds a hidden input with the Shield session ID to forms that POST to
  the page's own origin, so your server can verify the session without
  reading the `_fip_sid` cookie. `true` names the field `findip_session`; a
  string sets the name. The field is written on submit and when the visitor
  first focuses the form. GET forms and forms posting to another origin never
  get it.
- `linkSession` option (off by default; `data-link-session` on the script
  tag), for browsers that do not keep the session cookie: when the visitor
  clicks a same-origin link, the SDK adds `_fip=<session id>.<time>` to that
  link's address. The page that opens continues the session, also in a new
  tab, and removes the token from the address bar as soon as the SDK starts.
  A token is accepted for two minutes and only on a page reached from the
  same origin, so a pasted or shared link starts no session. Nothing is added
  while the session cookie works, to links on other origins, downloads or
  in-page jumps, or to a click your own code handled (`preventDefault`).
  Your server sees the parameter on that one request, and a script that reads
  the address before the SDK starts can see it too.

### Changed

- The visitor ID is now kept in two places with the same lifetime
  (`visitorCookieDurationDays`): the `_fip_vid` cookie and a `localStorage`
  entry of the same name. On each page the SDK reads whichever still holds it
  (the cookie first) and writes both again, so a visitor whose cookie was
  removed or could not be written keeps the same ID. `localStorage` is never
  used in strict privacy mode. If your site lists the storage it uses, add the
  `_fip_vid` `localStorage` entry.
- `setConsent()` now updates the visitor ID straight away. When a visitor who
  had agreed withdraws consent, the SDK deletes the visitor ID from the cookie
  and from `localStorage` and stops sending it; agreeing again starts a new
  one. Earlier versions kept sending the ID until the next page load and left
  the cookie in place.
- When neither the cookie nor `localStorage` can be written, `visitor_id` is
  sent as `null`. Earlier versions sent a new random ID on every page load.

## 1.10.1 - 2026-10-03

### Changed

- Documentation only: the README (and so the npm package page) shows the
  FindIP Shield product clips. The SDK code is the same as 1.10.0; only the
  reported version changes.

## 1.10.0 - 2026-09-16

### Changed

- The visitor-facing notice (stop message, slow-down countdown, Turnstile
  challenge) is now a small dialog floating over the page, centred, on a
  dimmed backdrop, instead of an element appended inside the form. Forms in
  a footer, a collapsed panel or below the fold no longer hide the message.
  The card keeps the `findip-shield-notice` class (styles are injected as a
  class stylesheet, so a site's own CSS overrides them without `!important`);
  the backdrop is `findip-shield-notice-backdrop`, the text
  `findip-shield-notice-text`, the Turnstile holder `findip-shield-notice-widget`.
- The dialog takes focus when it opens (`role="alertdialog"`, `aria-modal`)
  and gives it back when it closes. A stop message has a Close button and
  closes on Escape or a click outside; a countdown and a challenge cannot be
  dismissed (the countdown submits the form when it ends, the challenge when
  it is passed).

## 1.9.1 - 2026-09-15

### Fixed

- Form snapshots looked squeezed: the ancestor shells around the sanitised
  clone kept their own layout (grid columns, card padding, flex centring), so a
  form that is 400 px wide on the page came out about 70 px wide, with
  truncated placeholders and wrapped labels. The shells are now layout-neutral
  (they only keep the page's CSS selectors matching) and the form is pinned to
  its rendered width.
- A stripped embed (a captcha widget, a video) no longer leaves a hole: it is
  replaced by a blank box of the same size.
- The picture is rendered on the page's real background colour (dark forms are
  no longer drawn on white) and at twice its CSS size, so it is crisp on
  high-density screens; it drops to 1× when the larger picture would not fit
  the 200 KB cap.
- `form.outline_hash` now also covers the snapshot format, so Shield asks for
  a fresh picture of every form once after this upgrade instead of keeping
  the old one for up to 30 days.

## 1.9.0 - 2026-09-15

### Added

- Form snapshots: when a /track response for a form view says
  `form_snapshot.wanted`, this browser takes a picture of the form once idle
  and posts it to `/v1/shield/snapshot`, so the dashboard can show a real
  preview. What is rendered is a sanitised clone — every value blanked,
  images and embeds stripped — never the live form; the renderer
  (html-to-image, from the FindIP CDN) loads only when a picture is wanted;
  one attempt per form version per session; skipped in strict privacy mode,
  on data-saver connections and in hidden tabs. Opt out with
  `captureFormSnapshots: false`. Form events also carry `form.outline_hash`,
  the change detector that tells Shield when a form needs a new picture.

## 1.8.0 - 2026-09-15

### Added

- Form outline: form events carry `form.outline` — up to 12 visible fields as
  `{ type, label }` (the input type, and its `<label>`, aria-label, placeholder
  or name) plus the submit button's text — so the dashboard can draw a
  recognisable mock of each form. Page markup only: values are never read, text
  is capped at 40 characters, and anything that looks like an email, phone or
  card number is dropped.

## 1.7.0 - 2026-09-14

### Added

- Per-form enforcement types: a `form_filters` entry may name a `type`, resolved
  against the new `form_types` map in the enforcement setting (actions, texts,
  delay, redirect URL). A form whose filter names no type, or an unknown one,
  keeps the site-wide response, so older payloads behave exactly as before. A
  custom rule's in-page override still wins over the form's type.

## 1.6.0 - 2026-09-10

- Form corrections from the dashboard (`form_overrides` in the enforcement
  setting): a customer can say what a form on a page really is (sign-up,
  login, checkout, email/contact, password reset, other) or that Shield
  should ignore it. The correction is applied before Shield's own inference,
  so tracked event names and in-page enforcement follow it. No page change
  needed.
- New enforcement scope `other` for forms Shield cannot recognise
  (`form_submitted`); enforced only for the forms picked in the dashboard.
- Form filters match the page path lowercased, the way the dashboard stores it.

## 1.5.0 - 2026-09-08

- The challenge text (above the Turnstile widget) and the slow-down
  countdown text are configurable per site in the dashboard and per custom
  rule; `{seconds}` in the slow-down text is replaced by the remaining
  seconds. Built-in texts remain the default.

## 1.4.0 - 2026-09-08

- In-page enforcement honours the dashboard's two sub-switches: Shield's
  score-based verdicts and custom-rule verdicts can each be enforced in the
  page independently (`apply` in the setting; verdicts decided by a rule are
  marked as such in the track response).
- A custom rule may override the site's in-page action, slow-down delay,
  message and redirect URL; the overrides arrive only with the responses
  that rule decided, so site defaults stay in force otherwise.

## 1.3.0 - 2026-09-08

- Form events carry a fingerprint of the form — `form_id`, `form_name` and
  `form_action` (the action's path, without query string) — so the Shield
  dashboard can list the forms it has seen on a site. Metadata only; field
  values are never collected.
- In-page enforcement can be scoped to specific forms: the dashboard's
  per-category form selection arrives as `form_filters` next to `scope`
  and the SDK enforces only matching forms. Sites without a selection keep
  category-wide enforcement.

## 1.2.0 - 2026-09-08

- In-page enforcement, switched on per site in the Shield dashboard
  (Settings → Enforcement). The setting arrives inside `/track` responses,
  so nothing changes in the snippet and no extra request is made. On a
  signup, login, checkout, lead or password-reset form submit the SDK acts
  on the API's recommendation: **stop** (block the submit and show a
  message), **slow down** (a countdown, then one automatic re-submit),
  **challenge** (a Cloudflare Turnstile widget under the form; the token is
  verified by Shield and the pass sticks for the session), or **redirect**
  (send blocked visitors to a URL as soon as the decision is known). Every
  action is reported on the event (`enforcement: { action, outcome }`).
  Fails open whenever the setting, the decision or Turnstile is missing.
  This is friction for bots and casual abuse that run the page; the verify
  endpoint remains the server-side boundary.

## 1.1.1 - 2026-09-07

- `identify({ custom: { … } })`: attach account facts (for example an
  account tier, a seat count, or the signup channel) to every event, with
  the same rules and sanitizer as the `custom` object of `track()` (up to 20
  keys, string / number / boolean values, sensitive keys and values dropped).
  Per-event `custom` passed to `track()` merges on top. Numeric strings (as
  GTM variables render them) become numbers; `undefined` / `null`
  placeholders are ignored.
- The custom-object sanitizer now also drops sensitive key names in the
  browser (password, card, cvv, ssn, secret, …), matching the server, and no
  longer drops every key that merely contains the word "credit" — `card`
  still covers credit_card and creditCard.

## 1.1.0 - 2026-09-07

- Identified visitors can now be shown by email and user ID in the Shield
  dashboard. When `identify` carries an email or user ID, the SDK fetches the
  site's identity public key once per page (`GET /v1/shield/identity-key`,
  only after tracking is allowed), encrypts the values in the browser with
  WebCrypto RSA-OAEP/SHA-256, and attaches `email_enc` / `user_id_enc` next to
  the existing `email_hash` / `user_id_hash` / `email_domain` / `plan`. The
  plain values still never leave the page; only the Shield dashboard, holding
  the site's private key, can open the ciphertext. Sites without a key (or
  with identity reveal switched off) keep working exactly as in 1.0.9.
- New `identityKey` init option and `data-identity-key` attribute to supply
  the key directly and skip the fetch.

## 1.0.9 - 2026-09-06

- Add visitor identification: `init({ identify: { userId, email, plan, salt } })`,
  the matching `data-user-id`, `data-user-email`, `data-plan` and
  `data-hash-salt` script-tag attributes, and `FindIP.identify()` for apps that
  log the user in after load. The SDK hashes the user ID and email with SHA-256
  in the browser (WebCrypto) and attaches only `user_id_hash`, `email_hash`,
  `email_domain` and `plan` to every event; the raw values never leave the page.
  Automatic events wait for hashing to finish, so the first `session_start`
  already carries the identity.
- Fix quadratic backtracking in the customer-context sanitizer: the email
  pattern is only evaluated for values containing `@`, and values are capped
  to 256 characters before pattern matching. Oversized `custom` strings no
  longer cost seconds of CPU (and the payload-size test no longer times out on
  slow CI runners).

## 1.0.8 - 2026-08-23

- Fix integration attribution: the SDK no longer reports `gtm` for plain
  JavaScript installations after creating `window.dataLayer` itself; only a
  pre-existing dataLayer or the GTM container global counts as a GTM install.
- Add a validated `integration` init option (and `data-integration` script-tag
  attribute) so first-party adapters can identify themselves as `wordpress`,
  `woocommerce`, or `shopify`; unknown values fall back to auto-detection.

## 1.0.7 - 2026-08-20

- Persist a session-start marker (cookie, session storage, and in-memory
  fallbacks) so full page navigations within one session emit `page_view`
  without a duplicate `session_start`.

## 1.0.6 - 2026-08-20

- Serialize queued event delivery so concurrent startup and form events cannot send the same payload twice.
- Preserve the response associated with each queued tracking call.

## 1.0.5 - 2026-08-15

- Add the Shield overview video preview to the GitHub and npm package documentation.

## 1.0.4 - 2026-08-15

- Align the npm and CDN release versions and document the shared version policy.
- Publish a canonical immutable CDN artifact for reproducible script-tag installations.

## 1.0.3 - 2026-08-11

- Publish releases from GitHub Actions using npm trusted publishing.
- Generate npm provenance automatically through the OIDC release workflow.

## 1.0.2 - 2026-08-10

- Publish the SDK from its public source repository.
- Provide working ESM and CommonJS package entry points.
- Add standalone package validation and public CI.

## 1.0.1 - 2026-08-08

- Send ingestion payloads as CORS-simple `text/plain` requests.
- Use `https://shield.findip.net/v1/shield/track` by default.
- Report unavailable intelligence as unknown rather than safe.

## 1.0.0 - 2026-08-07

- Initial browser SDK release.
