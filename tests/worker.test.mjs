// Submission proxy suite. Runs worker/index.js directly against Node's own
// Request/Response — no Cloudflare runtime and no network: the upstream
// fetch to Power Automate is stubbed, so this never reaches a real flow.
//
// The Worker is the only server-side code in the repo and the only thing
// standing between a stranger with curl and a row in SharePoint, so the
// rules it enforces are worth pinning down.
import worker, { safeEqual, leaveWindow, checkTimeOffDates, LEAVE_YEARS, RECOGNITION_CATEGORIES } from '../worker/index.js';
import { report } from './helpers.mjs';
import fs from 'fs';

const ORIGIN = 'https://vitopsanantonio.github.io';
const ENV = {
  FLOW_SAFETY: 'https://flow.example/safety',
  FLOW_SUGGESTION: 'https://flow.example/suggestion',
  FLOW_MAINTENANCE: 'https://flow.example/maintenance',
  FLOW_STATUS: 'https://flow.example/status',
  FLOW_STATUS_EMAIL: 'https://flow.example/status-email',
  VALIDATE_FLOW_URL: 'https://flow.example/validate',
  VALIDATE_SECRET: 'validate-shared-secret',
  TIMEOFF_FLOW_URL: 'https://flow.example/timeoff',
  TIMEOFF_LOOKUP_FLOW_URL: 'https://flow.example/timeoff-lookup',
  TIMEOFF_CANCEL_FLOW_URL: 'https://flow.example/timeoff-cancel',
  TIMEOFF_SECRET: 'timeoff-shared-secret',
  FLOW_RECOGNITION: 'https://flow.example/recognition',
  RECOGNITION_SECRET: 'recognition-shared-secret',
  ACCESS_CODE: 'TEST-CODE',
};

const results = [];
const check = (name, pass, detail = '') => results.push({ name, pass, detail });

// Captures what would have gone to Power Automate.
let forwarded = null;
let calls = [];
let upstreamReply = () => new Response('{}', { status: 200 });
globalThis.fetch = async (url, init) => {
  const call = { url, headers: init.headers || {}, body: JSON.parse(init.body) };
  calls.push(call);
  forwarded = call;
  return upstreamReply(url, init);
};

// Each call gets its own IP unless one is pinned, so the rate limiter (6 per
// IP per minute) doesn't start rejecting unrelated cases partway through.
let ipCounter = 0;

function post(formKey, payload, { origin = ORIGIN, ip = `10.0.${++ipCounter >> 8}.${ipCounter & 255}` } = {}) {
  forwarded = null;
  calls = [];
  return worker.fetch(new Request(`https://proxy.example/submit/${formKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': ip },
    body: JSON.stringify(payload),
  }), ENV, {});
}

const VALID_SAFETY = {
  location: 'Quality',
  urgency: 'Low — No immediate danger',
  description: 'Loose guard rail on the mezzanine near press 4.',
};

// ── CORS / origin ────────────────────────────────────────────
{
  const res = await post('safety', VALID_SAFETY);
  check('allowed-origin-accepted', res.status === 200 &&
    res.headers.get('Access-Control-Allow-Origin') === ORIGIN, `${res.status}`);

  const bad = await post('safety', VALID_SAFETY, { origin: 'https://evil.example' });
  check('foreign-origin-rejected', bad.status === 403, `${bad.status}`);

  // The live portal's own origin must be in the allowlist, or every browser
  // submission fails preflight while curl (which sends no Origin) still works.
  const preflight = await worker.fetch(new Request('https://proxy.example/submit/safety', {
    method: 'OPTIONS', headers: { Origin: ORIGIN },
  }), ENV, {});
  check('preflight-allows-portal-origin',
    preflight.status === 204 && preflight.headers.get('Access-Control-Allow-Origin') === ORIGIN,
    preflight.headers.get('Access-Control-Allow-Origin'));
}

// ── Validation ───────────────────────────────────────────────
{
  const missing = await post('safety', { location: 'Quality', urgency: 'Low' });
  check('missing-required-rejected', missing.status === 400 &&
    (await missing.clone().json()).error === 'missing_description');

  const short = await post('safety', { ...VALID_SAFETY, description: 'too short' });
  check('below-min-length-rejected', short.status === 400 &&
    (await short.clone().json()).error === 'too_short_description');

  // Whitespace is not content: a field of spaces must not satisfy a minimum.
  const blank = await post('safety', { ...VALID_SAFETY, description: ' '.repeat(50) });
  check('whitespace-only-rejected', blank.status === 400 &&
    (await blank.clone().json()).error === 'too_short_description');

  const long = await post('safety', { ...VALID_SAFETY, description: 'x'.repeat(5000) });
  check('over-max-length-rejected', long.status === 400 &&
    (await long.clone().json()).error === 'too_long_description');

  const wrongType = await post('safety', { ...VALID_SAFETY, location: { $ne: null } });
  check('non-string-rejected', wrongType.status === 400 &&
    (await wrongType.clone().json()).error === 'invalid_location');

  // Undeclared keys are dropped, so a direct POST cannot invent columns.
  await post('safety', { ...VALID_SAFETY, isApproved: 'yes', salary: '999999' });
  check('unknown-keys-dropped',
    forwarded && !('isApproved' in forwarded.body) && !('salary' in forwarded.body),
    Object.keys(forwarded?.body || {}).join(','));
}

// ── Spreadsheet formula injection ────────────────────────────
{
  await post('safety', { ...VALID_SAFETY, description: '=HYPERLINK("http://evil","click me now")' });
  check('formula-prefixed', forwarded.body.description.startsWith("'="), forwarded.body.description.slice(0, 12));

  await post('safety', { ...VALID_SAFETY, description: '\tSUM(A1:A9) and more text here' });
  check('tab-lead-prefixed', forwarded.body.description.startsWith("'\t"));

  // Base64 image bytes must not be prefixed — that would corrupt the photo.
  await post('safety', { ...VALID_SAFETY, photo: '+abc1234', photoName: 'x.jpg' });
  check('photo-not-prefixed', forwarded.body.photo === '+abc1234', forwarded.body && forwarded.body.photo);
}

// ── Photos ───────────────────────────────────────────────────
{
  const VALID_MAINT = {
    department: 'Facility', location: 'Press 4', issueType: 'Air compressor 1 (AC-01)',
    description: 'Hydraulic leak under the main ram.', priority: 'Low',
  };
  const photo = (name, b64 = 'aGVsbG8=') => ({ name, base64: b64 });

  await post('maintenance', { ...VALID_MAINT, photos: [photo('a.jpg'), photo('b.jpg'), photo('c.jpg')] });
  check('three-photos-forwarded', forwarded.body.photos.length === 3 &&
    forwarded.body.photos[2].name === 'c.jpg', `${forwarded.body.photos.length}`);
  check('photo-count-forwarded', forwarded.body.photoCount === 3, `${forwarded.body.photoCount}`);

  // The migration shim: a flow still reading the old single-photo fields keeps
  // receiving photo #1 unchanged.
  check('legacy-photo-fields-derived',
    forwarded.body.photo === 'aGVsbG8=' && forwarded.body.photoName === 'a.jpg',
    forwarded.body.photoName);

  const four = await post('maintenance', { ...VALID_MAINT, photos: [photo('a.jpg'), photo('b.jpg'), photo('c.jpg'), photo('d.jpg')] });
  check('fourth-photo-rejected', four.status === 400 &&
    (await four.clone().json()).error === 'too_many_photos', `${four.status}`);

  // Power Automate's base64ToBinary() does not reject malformed input — it
  // produces an attachment that will not open. Catch it here instead.
  const junk = await post('maintenance', { ...VALID_MAINT, photos: [photo('a.jpg', 'not valid base64!!')] });
  check('non-base64-rejected', junk.status === 400 &&
    (await junk.clone().json()).error === 'invalid_photos_base64', `${junk.status}`);

  const nameless = await post('maintenance', { ...VALID_MAINT, photos: [{ base64: 'aGVsbG8=' }] });
  check('photo-without-name-rejected', nameless.status === 400 &&
    (await nameless.clone().json()).error === 'missing_photos_name', `${nameless.status}`);

  const notArray = await post('maintenance', { ...VALID_MAINT, photos: 'aGVsbG8=' });
  check('photos-must-be-an-array', notArray.status === 400 &&
    (await notArray.clone().json()).error === 'invalid_photos', `${notArray.status}`);

  // Three photos that each clear the per-photo cap can still be too much
  // together for the notification email.
  // Each is under the 7 MB per-photo cap but the three together clear the
  // 12 MB combined cap — while the whole body stays under maxBodyBytes, so this
  // is a validation failure and not a 413.
  const heavy = 'A'.repeat(4_200_000);
  const tooBig = await post('maintenance', { ...VALID_MAINT, photos: [photo('a.jpg', heavy), photo('b.jpg', heavy), photo('c.jpg', heavy)] });
  check('combined-photo-size-capped', tooBig.status === 400 &&
    (await tooBig.clone().json()).error === 'too_large_photos', `${tooBig.status}`);

  // Filenames land in a cell like any other text, so they get the formula
  // guard; the image bytes beside them must not be touched.
  await post('maintenance', { ...VALID_MAINT, photos: [photo('=cmd|calc.jpg', '+bm90ZQ=')] });
  check('photo-name-sanitized-bytes-not',
    forwarded.body.photos[0].name.startsWith("'=") && forwarded.body.photos[0].base64 === '+bm90ZQ=',
    forwarded.body.photos[0].name);

  // No photos at all is the common case and must stay valid.
  const none = await post('maintenance', VALID_MAINT);
  check('photos-optional', none.status === 200 && !('photos' in forwarded.body), `${none.status}`);
}

// ── Concern type (safety vs food safety) ─────────────────────
{
  await post('safety', { ...VALID_SAFETY, concernType: 'Food safety',
    foodCategory: 'Pest activity' });
  check('food-safety-fields-forwarded',
    forwarded.body.concernType === 'Food safety' &&
    forwarded.body.foodCategory === 'Pest activity',
    forwarded.body.foodCategory);

  // A page cached before this field existed must never have a safety report
  // rejected for omitting it.
  const legacy = await post('safety', VALID_SAFETY);
  check('concern-type-optional', legacy.status === 200 && !('concernType' in forwarded.body),
    `${legacy.status}`);

  const longType = await post('safety', { ...VALID_SAFETY, concernType: 'x'.repeat(41) });
  check('concern-type-length-capped', longType.status === 400 &&
    (await longType.clone().json()).error === 'too_long_concernType', `${longType.status}`);

  // Every new field lands in a cell like any other text.
  await post('safety', { ...VALID_SAFETY, concernType: 'Food safety', foodCategory: '=cmd|calc' });
  check('food-category-sanitized', forwarded.body.foodCategory.startsWith("'="),
    forwarded.body.foodCategory);

  // Dropped rather than forwarded, so a stale page still submits successfully.
  const stale = await post('safety', { ...VALID_SAFETY, reporterName: 'A. Operator' });
  check('removed-field-dropped-not-rejected',
    stale.status === 200 && !('reporterName' in forwarded.body), `${stale.status}`);
}

// ── Anonymity ────────────────────────────────────────────────
{
  const base = { department: 'Quality', category: 'Safety', suggestion: 'x'.repeat(30) };
  await post('suggestion', { ...base, anonymous: 'Yes' });
  check('anonymous-carries-no-ip', !('_sourceIp' in forwarded.body));

  await post('suggestion', { ...base, anonymous: 'No', email: 'a@b.com' }, { ip: '203.0.113.7' });
  check('identified-carries-ip', forwarded.body._sourceIp === '203.0.113.7', forwarded.body._sourceIp);
}

// ── Reference stability (retry after a timeout must not duplicate) ──
{
  upstreamReply = () => new Response('', { status: 202 });
  const first = await post('safety', { ...VALID_SAFETY, referenceId: 'SAF-123456' });
  const firstRef = forwarded.body._ref;
  await post('safety', { ...VALID_SAFETY, referenceId: 'SAF-123456' });
  check('client-ref-is-stable-across-retries',
    firstRef === 'SAF-123456' && forwarded.body._ref === 'SAF-123456', firstRef);
  check('ref-echoed-to-page', (await first.clone().json()).referenceId === 'SAF-123456');

  // Without one, the Worker mints a reference status-check.html accepts.
  await post('safety', VALID_SAFETY);
  check('generated-ref-is-lookupable', /^SAF-\d{4,6}$/.test(forwarded.body._ref), forwarded.body._ref);
  upstreamReply = () => new Response('{}', { status: 200 });
}

// ── Rate limiting ────────────────────────────────────────────
{
  const ip = '198.51.100.4';
  let limited = 0;
  for (let i = 0; i < 9; i++) {
    const res = await post('safety', VALID_SAFETY, { ip });
    if (res.status === 429) limited++;
  }
  check('rate-limit-engages', limited > 0, `${limited} of 9 limited`);

  const other = await post('safety', VALID_SAFETY, { ip: '198.51.100.5' });
  check('rate-limit-is-per-ip', other.status === 200, `${other.status}`);
}

// ── Passthrough lookup ───────────────────────────────────────
{
  upstreamReply = () => new Response(JSON.stringify({ found: true, status: 'Open' }), { status: 200 });
  const res = await post('status', { referenceId: 'MNT-0001' });
  check('status-passthrough-body', (await res.clone().json()).found === true);
  check('status-forwards-only-ref',
    Object.keys(forwarded.body).join(',') === 'referenceId', Object.keys(forwarded.body).join(','));

  // No access code guards this route, so the flow's row must not reach the
  // browser whole — only what status-check.html renders.
  upstreamReply = () => new Response(JSON.stringify({
    found: true, status: 'Open', timestamp: 46000.5, maintenanceComments: 'On it',
    email: 'reporter@example.com', description: 'secret detail', _sourceIp: '198.51.100.9',
  }), { status: 200 });
  const projected = await (await post('status', { referenceId: 'MNT-0001' })).json();
  check('status-projected',
    Object.keys(projected).sort().join(',') ===
      'found,maintenanceComments,managerComments,safetyManagerComments,status,timestamp' &&
    projected.timestamp === 46000.5 && projected.maintenanceComments === 'On it',
    Object.keys(projected).join(','));

  // A comment that is not a string used to reach the page, whose .trim() then threw.
  upstreamReply = () => new Response(JSON.stringify({ found: true, managerComments: 42 }), { status: 200 });
  const odd = await (await post('status', { referenceId: 'SUG-0001' })).json();
  check('status-non-string-comment-is-empty', odd.managerComments === '', JSON.stringify(odd.managerComments));
  upstreamReply = () => new Response('{}', { status: 200 });
}

// ── Email me my requests ─────────────────────────────────────
{
  // What reaches the flow: the address, lowercased, and the language. No
  // source IP and no reference — it is a lookup, not a row.
  const res = await post('status-email', { email: '  Ana.Lopez@Example.com'.trim(), lang: 'es' });
  check('status-email: forwards address and language only',
    res.status === 200 && forwarded &&
    forwarded.url === ENV.FLOW_STATUS_EMAIL &&
    JSON.stringify(forwarded.body) === JSON.stringify({ email: 'ana.lopez@example.com', lang: 'es' }),
    JSON.stringify(forwarded && forwarded.body));

  // The browser's answer must not depend on what the flow found, however the
  // flow chooses to say it — or the route tells a stranger which addresses
  // have requests on file.
  const answers = [];
  for (const reply of [
    () => new Response(JSON.stringify({ found: true, count: 3, requests: [{ referenceId: 'SAF-123456' }] }), { status: 200 }),
    () => new Response(JSON.stringify({ found: false }), { status: 200 }),
    () => new Response('', { status: 202 }),
    () => new Response(JSON.stringify({ found: false }), { status: 404 }),
  ]) {
    upstreamReply = reply;
    // A fresh address each time, so the per-address ceiling below is not
    // what answers.
    const r = await post('status-email', { email: `answer${answers.length}@example.com` });
    answers.push(`${r.status} ${await r.text()} ${calls.length}`);
  }
  check('status-email: found and not-found look the same',
    answers.every(a => a === '200 {"ok":true} 1'), answers.join(' | '));

  upstreamReply = () => new Response('boom', { status: 500 });
  const down = await post('status-email', { email: 'outage@example.com' });
  check('status-email: an outage is reported', down.status === 502, `${down.status}`);
  upstreamReply = () => new Response('{}', { status: 200 });

  // The flow searches by this address; an apostrophe would alter its OData
  // filter rather than fail, so it never gets that far.
  for (const [name, email, error] of [
    ['apostrophe', "o'brien@example.com", 'invalid_email'],
    ['filter syntax', "a@b.co' or Title ne '", 'invalid_email'],
    ['not an address', 'not-an-address', 'invalid_email'],
    ['missing', '', 'missing_email'],
  ]) {
    const r = await post('status-email', { email });
    const body = await r.json();
    check(`status-email: rejects ${name}`, r.status === 400 && body.error === error && calls.length === 0,
      `${r.status} ${body.error}`);
  }
  const badLang = await post('status-email', { email: 'a@b.co', lang: 'fr' });
  check('status-email: language is an allowlist', badLang.status === 400, `${badLang.status}`);

  // Per IP: the route's own, tighter ceiling.
  const ip = '198.51.100.40';
  const perIp = [];
  for (let i = 0; i < 4; i++) {
    perIp.push((await post('status-email', { email: `ip${i}@example.com` }, { ip })).status);
  }
  check('status-email: per-IP ceiling', perIp.join(',') === '200,200,200,429', perIp.join(','));

  // Per address, across IPs: once over, the answer is unchanged but the flow
  // is not asked to send another one.
  const sentTo = [];
  for (let i = 0; i < 4; i++) {
    const r = await post('status-email', { email: 'Inbox@Example.com' });
    sentTo.push(`${r.status}:${calls.length}`);
  }
  check('status-email: per-address ceiling sends nothing, says the same',
    sentTo.join(',') === '200:1,200:1,200:1,200:0', sentTo.join(','));

  // Its own bucket: using it up must not block a safety report from that IP.
  const after = await post('safety', VALID_SAFETY, { ip });
  check('status-email: does not use up the submission allowance', after.status === 200, `${after.status}`);
}

// ── Response headers ─────────────────────────────────────────
{
  const res = await post('safety', VALID_SAFETY);
  check('responses-not-cached',
    res.headers.get('Cache-Control') === 'no-store' &&
    res.headers.get('X-Content-Type-Options') === 'nosniff',
    `${res.headers.get('Cache-Control')} ${res.headers.get('X-Content-Type-Options')}`);
}

// ── Email and single-photo shape ─────────────────────────────
{
  const badEmail = await post('safety', { ...VALID_SAFETY, email: 'not-an-address' });
  check('invalid-email-rejected', badEmail.status === 400 &&
    (await badEmail.json()).error === 'invalid_email', `${badEmail.status}`);

  const goodEmail = await post('safety', { ...VALID_SAFETY, email: 'a@b.co' });
  check('valid-email-accepted', goodEmail.status === 200, `${goodEmail.status}`);

  const badPhoto = await post('suggestion', {
    department: 'Quality', category: 'Safety', anonymous: 'Yes',
    suggestion: 'Put a second eyewash station by the corrugator exit.',
    photo: 'not base64!', photoName: 'x.jpg',
  });
  check('single-photo-must-be-base64', badPhoto.status === 400 &&
    (await badPhoto.json()).error === 'invalid_photo', `${badPhoto.status}`);
}

// ── Access code comparison ───────────────────────────────────
{
  check('safe-equal-matches', await safeEqual('TEST-CODE', 'TEST-CODE'));
  check('safe-equal-rejects-other', !(await safeEqual('TEST-CODF', 'TEST-CODE')));
  check('safe-equal-rejects-prefix', !(await safeEqual('TEST', 'TEST-CODE')));
  check('safe-equal-rejects-empty', !(await safeEqual('', 'TEST-CODE')));
}

// ── Upstream failures ────────────────────────────────────────
{
  upstreamReply = () => new Response('nope', { status: 500 });
  const res = await post('safety', VALID_SAFETY);
  check('flow-error-is-502', res.status === 502 && (await res.clone().json()).ok === false, `${res.status}`);
  upstreamReply = () => new Response('{}', { status: 200 });

  const unknown = await post('nosuchform', VALID_SAFETY);
  check('unknown-form-404', unknown.status === 404, `${unknown.status}`);

  // The route pattern admits this, and a bare FORMS[key] found it on
  // Object.prototype and threw instead of answering.
  let inherited;
  try { inherited = await post('constructor', VALID_SAFETY); } catch (err) { inherited = err; }
  check('prototype-key-is-unknown-form', inherited instanceof Response && inherited.status === 404 &&
    (await inherited.clone().json()).error === 'unknown_form', String(inherited.status ?? inherited));

  const health = await worker.fetch(new Request('https://proxy.example/health', {
    method: 'GET', headers: { Origin: ORIGIN },
  }), ENV, {});
  check('health-reports-mode', health.status === 200 && 'requiresCode' in (await health.clone().json()));
}

// ── Time off: clock-number validation ────────────────────────
//
// This route is the whole point of replacing the Microsoft Form: Forms could
// not check a number against the roster, so a typo became an orphan request
// nobody could trace.
{
  const found = () => new Response(
    // Extra columns on purpose: the flow reads a roster row, and rows grow
    // whenever someone edits the SharePoint list.
    JSON.stringify({ found: true, displayName: 'Albiar A.', ssn: '000-00-0000', payRate: 31.5 }),
    { status: 200 }
  );

  // An apostrophe is not a cosmetic problem: the flow interpolates this value
  // into an OData filter, so it silently changes the query rather than failing.
  upstreamReply = found;
  const quoted = await post('validate', { clockNumber: "1234' or '1'='1" });
  check('validate-rejects-non-digits',
    quoted.status === 400 && calls.length === 0,
    `${quoted.status}, ${calls.length} upstream calls`);

  const empty = await post('validate', { clockNumber: '' });
  check('validate-requires-clock-number', empty.status === 400 && calls.length === 0);

  const ok = await post('validate', { clockNumber: '048213' });
  const okBody = await ok.clone().json();
  check('validate-returns-display-name',
    ok.status === 200 && okBody.found === true && okBody.displayName === 'Albiar A.',
    JSON.stringify(okBody));

  // The projection is the reason this is not a passthrough.
  check('validate-projects-away-roster-columns',
    Object.keys(okBody).sort().join(',') === 'displayName,found',
    Object.keys(okBody).join(','));

  check('validate-sends-shared-secret',
    forwarded.headers['X-Portal-Secret'] === 'validate-shared-secret',
    JSON.stringify(forwarded.headers));

  // 404 is an answer, not a failure — the page has to tell "check your badge"
  // apart from "we couldn't reach the system".
  upstreamReply = () => new Response(JSON.stringify({ found: false }), { status: 404 });
  const missing = await post('validate', { clockNumber: '999999' });
  check('validate-404-is-found-false',
    missing.status === 404 && (await missing.clone().json()).found === false, `${missing.status}`);

  // A 401 means the shared secret is misconfigured. That must not be legible
  // from a browser on the plant floor.
  upstreamReply = () => new Response('Unauthorized: signature did not match', { status: 401 });
  const denied = await post('validate', { clockNumber: '048213' });
  const deniedText = await denied.clone().text();
  check('validate-upstream-401-is-generic-502',
    denied.status === 502 && !deniedText.includes('signature'), `${denied.status}: ${deniedText}`);

  upstreamReply = found;
  const noSecret = await worker.fetch(new Request('https://proxy.example/submit/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.9' },
    body: JSON.stringify({ clockNumber: '048213' }),
  }), { ...ENV, VALIDATE_SECRET: '' }, {});
  check('validate-refuses-without-configured-secret', noSecret.status === 500, `${noSecret.status}`);

  upstreamReply = () => new Response('{}', { status: 200 });
}

// ── Time off: the lookup limiter is its own tally ─────────────
{
  const ip = '198.51.100.20';
  upstreamReply = () => new Response(JSON.stringify({ found: true, displayName: 'A. B.' }), { status: 200 });

  let limited = 0;
  for (let i = 0; i < 14; i++) {
    const res = await post('validate', { clockNumber: String(1000 + i) }, { ip });
    if (res.status === 429) limited++;
  }
  check('validate-rate-limit-engages', limited > 0, `${limited} of 14 limited`);

  // Validation fires while the employee is still typing. If those calls ate
  // the submission allowance, a slow typist would be rate-limited out of the
  // request they came to file.
  const submission = await post('safety', VALID_SAFETY, { ip });
  check('lookup-limit-does-not-block-submissions', submission.status === 200, `${submission.status}`);

  upstreamReply = () => new Response('{}', { status: 200 });
}

// ── Time off: submitting a request ───────────────────────────
{
  const VALID_TIMEOFF = {
    clockNumber: '048213',
    leaveType: 'Vacation',
    startDate: '2026-09-15',
    endDate: '2026-09-17',
    hours: 24,
    vacationCoversFMLA: 'No',
    notesToManager: 'Family trip.',
  };

  // Roster check first, then the flow — both go through the one stub.
  const routed = url => url.includes('/validate')
    ? new Response(JSON.stringify({ found: true, displayName: 'Albiar A.' }), { status: 200 })
    : new Response('{}', { status: 200 });

  upstreamReply = routed;

  const ok = await post('timeoff', VALID_TIMEOFF);
  check('timeoff-accepts-valid-request', ok.status === 200, `${ok.status}`);
  // One flow run, not two: the request flow checks the roster itself before
  // it writes anything, and a separate validation call first spent part of
  // the timeout on a second Power Automate start-up.
  check('timeoff-forwards-without-separate-roster-call',
    calls.length === 1 && calls[0].url.includes('/timeoff'),
    calls.map(c => c.url).join(' -> '));

  // The payload schema is a contract with the Power Automate flow — a Switch
  // matches leaveType exactly, and a renamed key is a silent drop.
  const sent = calls[0].body;
  check('timeoff-forwards-contract-fields',
    sent.clockNumber === '048213' && sent.leaveType === 'Vacation' &&
    sent.startDate === '2026-09-15' && sent.endDate === '2026-09-17' &&
    sent.hours === 24 && sent.vacationCoversFMLA === 'No' &&
    sent.notesToManager === 'Family trip.',
    JSON.stringify(sent));

  check('timeoff-hours-forwarded-as-number', typeof sent.hours === 'number', typeof sent.hours);
  check('timeoff-returns-tmo-reference',
    /^TMO-\d{6}$/.test((await ok.clone().json()).referenceId),
    (await ok.clone().json()).referenceId);

  // Whole hours only. Rounding a 4.5 either way books time the employee did
  // not ask for, so it is refused rather than tidied up.
  const half = await post('timeoff', { ...VALID_TIMEOFF, hours: 4.5 });
  check('timeoff-rejects-fractional-hours',
    half.status === 400 && (await half.clone().json()).error === 'not_whole_hours',
    `${half.status} ${JSON.stringify(await half.clone().json())}`);

  // A whole number that arrived with a decimal point is still whole.
  const trailing = await post('timeoff', { ...VALID_TIMEOFF, hours: 8.0 });
  check('timeoff-accepts-whole-hours-with-trailing-zero', trailing.status === 200, `${trailing.status}`);

  const strHours = await post('timeoff', { ...VALID_TIMEOFF, hours: '8' });
  check('timeoff-coerces-string-hours',
    strHours.status === 200 && calls[0].body.hours === 8, `${calls[0] && calls[0].body.hours}`);

  const zero = await post('timeoff', { ...VALID_TIMEOFF, hours: 0 });
  check('timeoff-rejects-zero-hours', zero.status === 400, `${zero.status}`);

  const wordHours = await post('timeoff', { ...VALID_TIMEOFF, hours: 'lots' });
  check('timeoff-rejects-non-numeric-hours', wordHours.status === 400, `${wordHours.status}`);

  // A near-miss falls through the flow's Switch: accepted, logged, routed to
  // nobody. Worse than a rejection, hence the allowlist.
  const drifted = await post('timeoff', { ...VALID_TIMEOFF, leaveType: 'vacation' });
  check('timeoff-rejects-leave-type-drift',
    drifted.status === 400 && (await drifted.clone().json()).error === 'invalid_leaveType');

  const fmlaType = await post('timeoff', { ...VALID_TIMEOFF, leaveType: 'FMLA' });
  check('timeoff-accepts-fmla', fmlaType.status === 200, `${fmlaType.status}`);

  // The pre-rename spelling must not quietly still work — it would fall
  // through the flow's Switch and be routed to nobody.
  const oldFmla = await post('timeoff', { ...VALID_TIMEOFF, leaveType: 'FMLA Without Vacation' });
  check('timeoff-rejects-retired-fmla-spelling', oldFmla.status === 400, `${oldFmla.status}`);

  const backwards = await post('timeoff', { ...VALID_TIMEOFF, endDate: '2026-09-14' });
  check('timeoff-rejects-end-before-start',
    backwards.status === 400 && (await backwards.clone().json()).error === 'end_before_start');

  const sameDay = await post('timeoff', { ...VALID_TIMEOFF, endDate: '2026-09-15' });
  check('timeoff-accepts-single-day', sameDay.status === 200, `${sameDay.status}`);

  // Shaped like a date but not one: Date rolls this to March 2nd, which would
  // book time off on a day nobody asked for.
  const impossible = await post('timeoff', { ...VALID_TIMEOFF, startDate: '2026-02-30' });
  check('timeoff-rejects-impossible-date', impossible.status === 400, `${impossible.status}`);

  const notADate = await post('timeoff', { ...VALID_TIMEOFF, startDate: 'tomorrow' });
  check('timeoff-rejects-freetext-date', notADate.status === 400, `${notADate.status}`);

  const badFmla = await post('timeoff', { ...VALID_TIMEOFF, vacationCoversFMLA: 'maybe' });
  check('timeoff-rejects-unknown-fmla-answer', badFmla.status === 400, `${badFmla.status}`);

  const noFmla = await post('timeoff', { ...VALID_TIMEOFF, vacationCoversFMLA: '' });
  check('timeoff-fmla-answer-is-optional', noFmla.status === 200, `${noFmla.status}`);

  // The page will not let this happen; curl will. The flow's own roster check
  // is the server-side gate, and its 404 {"found": false} has to read as a bad
  // badge, not as an outage.
  upstreamReply = url => url.includes('/timeoff')
    ? new Response(JSON.stringify({ found: false }), { status: 404 })
    : new Response('{}', { status: 200 });
  const orphan = await post('timeoff', { ...VALID_TIMEOFF, clockNumber: '999999' });
  check('timeoff-rejects-unknown-clock-number',
    orphan.status === 400 && (await orphan.clone().json()).error === 'unknown_clock_number' &&
    calls.length === 1,
    `${orphan.status}, ${calls.length} upstream calls`);

  // "The system is down" and "you do not work here" are very different things
  // to tell an employee, so a failed flow must not read as a bad badge.
  upstreamReply = () => new Response('boom', { status: 500 });
  const rosterDown = await post('timeoff', VALID_TIMEOFF);
  check('timeoff-flow-outage-is-502-not-400',
    rosterDown.status === 502 && calls.length === 1, `${rosterDown.status}`);

  upstreamReply = () => new Response('{}', { status: 200 });
}

// ── Time off: what a flow is allowed to explain ──────────────
//
// Running out of hours is the one rejection an employee will actually meet.
// Collapsing it into "could not be delivered" sends them to their supervisor
// over a request the system understood and declined on purpose.
{
  const VALID_TIMEOFF = {
    clockNumber: '048213', leaveType: 'Vacation',
    startDate: '2026-09-15', endDate: '2026-09-17', hours: 24,
  };
  const rosterOk = new Response(JSON.stringify({ found: true, displayName: 'Albiar A.' }), { status: 200 });

  const withFlowReply = reply => (url =>
    url.includes('/validate') ? rosterOk.clone() : reply());

  upstreamReply = withFlowReply(() => new Response(JSON.stringify({
    error: 'insufficient_balance',
    message: 'You have 16 hours of Vacation available and requested 24.',
  }), { status: 400 }));

  const short = await post('timeoff', VALID_TIMEOFF);
  const shortBody = await short.clone().json();
  check('timeoff-relays-insufficient-balance',
    short.status === 400 && shortBody.error === 'insufficient_balance' &&
    shortBody.message.includes('16 hours'),
    `${short.status} ${JSON.stringify(shortBody)}`);

  // The flow's message reaches a browser, so it cannot be unbounded.
  upstreamReply = withFlowReply(() => new Response(JSON.stringify({
    error: 'insufficient_balance', message: 'x'.repeat(5000),
  }), { status: 400 }));
  const longMsg = await post('timeoff', VALID_TIMEOFF);
  check('timeoff-relayed-message-is-capped',
    (await longMsg.clone().json()).message.length <= 300,
    `${(await longMsg.clone().json()).message.length}`);

  // Edit-after-timeout: the _ref is already on file and the payload changed.
  // The flow sends this as a 409; the allowlist matches on the error code, not
  // the status, and normalises it to the Worker's own 400.
  upstreamReply = withFlowReply(() => new Response(JSON.stringify({
    error: 'already_submitted',
    message: 'This request was already submitted as TMO-366331. To change it, cancel it in My Time Off and submit a new one.',
  }), { status: 409 }));
  const dupe = await post('timeoff', { ...VALID_TIMEOFF, referenceId: 'TMO-366331' });
  const dupeBody = await dupe.clone().json();
  check('timeoff-relays-already-submitted-from-409',
    dupe.status === 400 && dupeBody.error === 'already_submitted',
    `${dupe.status} ${JSON.stringify(dupeBody)}`);

  // A true retry — same _ref, identical payload — is the flow's 200 path and
  // must never reach this branch as a rejection.
  upstreamReply = withFlowReply(() => new Response(JSON.stringify({ referenceId: 'TMO-366331' }), { status: 200 }));
  const retry = await post('timeoff', { ...VALID_TIMEOFF, referenceId: 'TMO-366331' });
  check('timeoff-identical-retry-still-succeeds',
    retry.status === 200 && (await retry.clone().json()).referenceId === 'TMO-366331',
    `${retry.status}`);

  // The flow spells this one with a space; ours is snake_case.
  upstreamReply = withFlowReply(() => new Response(JSON.stringify({
    error: 'invalid leaveType',
  }), { status: 400 }));
  const badType = await post('timeoff', VALID_TIMEOFF);
  check('timeoff-maps-invalid-leavetype',
    badType.status === 400 && (await badType.clone().json()).error === 'invalid_leave_type',
    `${badType.status}`);

  // Everything off the allowlist keeps the old behaviour — generic, body
  // stops at the Worker.
  upstreamReply = withFlowReply(() => new Response(JSON.stringify({
    error: 'unauthorized', message: 'shared secret did not match',
  }), { status: 401 }));
  const unauth = await post('timeoff', VALID_TIMEOFF);
  const unauthText = await unauth.clone().text();
  check('timeoff-401-stays-generic',
    unauth.status === 502 && !unauthText.includes('shared secret'),
    `${unauth.status}: ${unauthText}`);

  upstreamReply = withFlowReply(() => new Response(JSON.stringify({
    error: 'internal_error',
  }), { status: 500 }));
  const boom = await post('timeoff', VALID_TIMEOFF);
  check('timeoff-500-stays-generic',
    boom.status === 502 && (await boom.clone().json()).error === 'flow_error', `${boom.status}`);

  // A code that would otherwise find something on Object.prototype.
  upstreamReply = withFlowReply(() => new Response(JSON.stringify({
    error: 'constructor', message: 'should not be relayed',
  }), { status: 400 }));
  const proto = await post('timeoff', VALID_TIMEOFF);
  const protoText = await proto.clone().text();
  check('timeoff-prototype-key-not-allowlisted',
    proto.status === 502 && !protoText.includes('should not be relayed'), `${proto.status}`);

  // The flow's own roster check: the only server-side one on this route.
  upstreamReply = withFlowReply(() => new Response(JSON.stringify({ found: false }), { status: 404 }));
  const gone = await post('timeoff', VALID_TIMEOFF);
  check('timeoff-flow-404-is-unknown-clock-number',
    gone.status === 400 && (await gone.clone().json()).error === 'unknown_clock_number',
    `${gone.status}`);

  // The built request flow actually answers 400 with {"found": false} and no
  // error code, where the other three answer 404. Matching the body as well as
  // the status is what stops that becoming "could not be delivered".
  upstreamReply = withFlowReply(() => new Response(JSON.stringify({ found: false }), { status: 400 }));
  const gone400 = await post('timeoff', VALID_TIMEOFF);
  check('timeoff-flow-400-found-false-is-unknown-clock-number',
    gone400.status === 400 && (await gone400.clone().json()).error === 'unknown_clock_number',
    `${gone400.status} ${JSON.stringify(await gone400.clone().json())}`);

  // The flow echoes the _ref it was sent rather than minting its own.
  upstreamReply = withFlowReply(() => new Response(JSON.stringify({ referenceId: 'TMO-366331' }), { status: 200 }));
  const echoed = await post('timeoff', { ...VALID_TIMEOFF, referenceId: 'TMO-366331' });
  check('timeoff-echoed-reference-is-returned',
    (await echoed.clone().json()).referenceId === 'TMO-366331' &&
    calls[0].body._ref === 'TMO-366331',
    JSON.stringify(await echoed.clone().json()));

  // Bare YYYY-MM-DD, never an ISO datetime: SharePoint reads a bare date as
  // midnight UTC and its columns are Date Only to match. A time component
  // would shift the booking by a day.
  check('timeoff-dates-forwarded-bare',
    calls[0].body.startDate === '2026-09-15' && calls[0].body.endDate === '2026-09-17',
    `${calls[0].body.startDate}..${calls[0].body.endDate}`);

  upstreamReply = () => new Response('{}', { status: 200 });
}

// ── Time off: lookup and cancellation ────────────────────────
{
  upstreamReply = () => new Response(JSON.stringify({
    found: true,
    displayName: 'Albiar A.',
    balances: [{ leaveType: 'Vacation', hours: 64, accrualCode: 'internal' }],
    requests: [{ referenceId: 'TMO-100001', leaveType: 'Vacation', startDate: '2026-09-15',
                 endDate: '2026-09-17', hours: 24, status: 'Pending', approverEmail: 'boss@example.com' }],
    hrNotes: 'internal only',
  }), { status: 200 });

  const res = await post('timeoff-lookup', { clockNumber: '048213' });
  const body = await res.clone().json();
  check('timeoff-lookup-returns-balance-and-requests',
    res.status === 200 && body.balances[0].hours === 64 && body.requests[0].referenceId === 'TMO-100001',
    JSON.stringify(body));

  // All four buckets come back every time, zeros included — they tell an
  // employee the category exists. A zero must survive the projection, not be
  // dropped as falsy.
  upstreamReply = () => new Response(JSON.stringify({
    found: true, displayName: 'Albiar A.',
    balances: [
      { leaveType: 'Vacation', hours: 64 },
      { leaveType: 'Floating Holiday', hours: 8 },
      { leaveType: 'LSK CarryOver', hours: 0 },
      { leaveType: 'Perfect Attendance Reward', hours: 0 },
    ],
    requests: [],
  }), { status: 200 });
  const zeros = await post('timeoff-lookup', { clockNumber: '048213' });
  const zerosBody = await zeros.clone().json();
  check('timeoff-lookup-keeps-zero-balances',
    zerosBody.balances.length === 4 && zerosBody.balances[2].hours === 0 &&
    zerosBody.balances[3].hours === 0,
    JSON.stringify(zerosBody.balances));

  check('timeoff-lookup-projects-away-internal-fields',
    !('hrNotes' in body) && !('accrualCode' in body.balances[0]) &&
    !('approverEmail' in body.requests[0]),
    Object.keys(body).join(','));

  upstreamReply = url => url.includes('/validate')
    ? new Response(JSON.stringify({ found: true, displayName: 'Albiar A.' }), { status: 200 })
    : new Response('{}', { status: 200 });

  const CANCEL = { referenceId: 'TMO-100001', clockNumber: '048213', reason: 'Plans changed.' };
  const rosterThen = reply => (url =>
    url.includes('/validate')
      ? new Response(JSON.stringify({ found: true, displayName: 'Albiar A.' }), { status: 200 })
      : reply());

  // The flow decides whether a cancellation is immediate or needs a
  // supervisor, and the page has to say the right one. Telling somebody their
  // vacation is cancelled when it is not would be worse than the name dropdown
  // this page replaced.
  upstreamReply = rosterThen(() => new Response(JSON.stringify({
    status: 'Canceled', referenceId: 'TMO-100001',
  }), { status: 200 }));
  const cancelled = await post('timeoff-cancel', CANCEL);
  const cancelledBody = await cancelled.clone().json();
  // Unlike the request route, cancellation still checks the roster first.
  check('timeoff-cancel-revalidates-before-forwarding',
    calls.length === 2 && calls[0].url.includes('/validate'),
    calls.map(c => c.url).join(' -> '));
  check('timeoff-cancel-reports-immediate',
    cancelled.status === 200 && cancelledBody.status === 'Canceled' &&
    cancelledBody.referenceId === 'TMO-100001',
    JSON.stringify(cancelledBody));

  upstreamReply = rosterThen(() => new Response(JSON.stringify({
    status: 'Cancellation requested', referenceId: 'TMO-100001',
  }), { status: 200 }));
  const pendingCancel = await post('timeoff-cancel', CANCEL);
  check('timeoff-cancel-reports-pending',
    (await pendingCancel.clone().json()).status === 'Cancellation requested');

  // Wrong in the safe direction: "still needs confirming" is recoverable,
  // "already cancelled" when it is not sends somebody home on a workday.
  upstreamReply = rosterThen(() => new Response(JSON.stringify({
    status: 'Wat', referenceId: 'TMO-100001',
  }), { status: 200 }));
  const odd = await post('timeoff-cancel', CANCEL);
  check('timeoff-cancel-unknown-outcome-is-pending',
    (await odd.clone().json()).status === 'Cancellation requested',
    (await odd.clone().json()).status);

  upstreamReply = rosterThen(() => new Response(JSON.stringify({
    error: 'not_cancellable',
    message: "This request is already Rejected and can't be cancelled.",
  }), { status: 409 }));
  const notCancellable = await post('timeoff-cancel', CANCEL);
  const ncBody = await notCancellable.clone().json();
  check('timeoff-cancel-relays-not-cancellable',
    notCancellable.status === 400 && ncBody.error === 'not_cancellable' &&
    ncBody.message.includes('already Rejected'),
    JSON.stringify(ncBody));

  // The flow's 404 covers both "no such reference" and "not yours" on purpose,
  // so that walking the TMO- range teaches a stranger nothing. It must not come
  // back as a statement about the clock number, which is what the request
  // route's 404 means.
  upstreamReply = rosterThen(() => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }));
  const missing = await post('timeoff-cancel', CANCEL);
  const missingBody = await missing.clone().json();
  check('timeoff-cancel-404-stays-ambiguous',
    missingBody.error === 'request_not_found' &&
    !JSON.stringify(missingBody).includes('clock'),
    JSON.stringify(missingBody));

  upstreamReply = rosterThen(() => new Response(JSON.stringify({
    status: 'Canceled', referenceId: 'TMO-100001',
  }), { status: 200 }));

  // A stranger with the Worker URL must not be able to cancel somebody's
  // vacation by guessing a TMO number alone.
  const noClock = await post('timeoff-cancel', { referenceId: 'TMO-100001' });
  check('timeoff-cancel-requires-clock-number',
    noClock.status === 400 && (await noClock.clone().json()).error === 'missing_clockNumber');

  const badRef = await post('timeoff-cancel', { referenceId: 'nope', clockNumber: '048213' });
  check('timeoff-cancel-rejects-malformed-reference', badRef.status === 400, `${badRef.status}`);

  upstreamReply = () => new Response('{}', { status: 200 });
}

// ── The reference number is a shape, not just a length ───────
//
// `referenceId` is not an ordinary field: it becomes `_ref`, the key the flow
// upserts on and the number written into the reference column. It used to be a
// bare 20-character cap, which meant a direct POST could set it to anything —
// including a prefix belonging to a different form.
//
// It also escaped the spreadsheet-formula guard. `_ref` is assembled from
// clean.referenceId *before* sanitizePayload runs over the rest of the body, so
// `=cmd|calc` arrived at the workbook with its leading `=` intact while the
// same string in notesToManager was correctly quoted.
{
  const TO = { clockNumber: '048213', leaveType: 'Vacation',
               startDate: '2026-10-01', endDate: '2026-10-02', hours: 8 };

  upstreamReply = () => new Response('{}', { status: 200 });

  for (const [name, ref, expect] of [
    ['own-prefix reference is accepted', 'TMO-100001', 200],
    // The band assigned by hand to the rows the Microsoft Form left without
    // one. makeRef only ever mints six digits, so five-digit references cannot
    // collide with a real one — and must keep working.
    ['hand-assigned five-digit reference', 'TMO-90001', 200],
    ['a formula is refused', '=cmd|calc', 400],
    ["another form's prefix is refused", 'SAF-000001', 400],
    ['lowercase is refused', 'tmo-100001', 400],
  ]) {
    const res = await post('timeoff', { ...TO, referenceId: ref });
    check(`timeoff-reference-shape: ${name}`, res.status === expect, `${res.status}`);
  }

  // And the guard now covers _ref, not just the field it came from.
  const res = await post('timeoff', { ...TO, referenceId: 'TMO-100001', notesToManager: '=cmd|calc' });
  check('timeoff-notes-are-guarded', res.status === 200 && forwarded.body.notesToManager === "'=cmd|calc",
    JSON.stringify(forwarded && forwarded.body.notesToManager));

  // Every write form states its own prefix.
  for (const [formKey, payload, ref, expect] of [
    ['safety', VALID_SAFETY, 'SAF-100001', 200],
    ['safety', VALID_SAFETY, 'TMO-100001', 400],
  ]) {
    const r = await post(formKey, { ...payload, referenceId: ref });
    check(`${formKey}-reference-shape-${ref}`, r.status === expect, `${r.status}`);
  }
}

// ── Time off happens inside the open leave years ─────────────
//
// Balances are loaded per year, so a request outside the years the Worker knows
// about has no balance to draw on. Before this, 1999, 2099 and a 36-year range
// were all accepted, and a slip in a date picker booked time off decades out
// where it sat in the employee's list for good.
//
// Next year opens on its own at midnight in San Antonio (not UTC), and the
// previous year stays bookable for late filings until its `bookableUntil`.
{
  const at = iso => new Date(iso);
  const win = now => JSON.stringify(leaveWindow(at(now)));
  const Y26 = { from: '2026-01-01', to: '2026-12-31' };
  const Y26_27 = { from: '2026-01-01', to: '2027-12-31' };
  const Y27 = { from: '2027-01-01', to: '2027-12-31' };

  for (const [name, now, expect] of [
    ['30 Nov 23:59:59 CST — 2027 still closed', '2026-12-01T05:59:59Z', Y26],
    ['1 Dec 00:00 CST — 2027 opens', '2026-12-01T06:00:00Z', Y26_27],
    ['30 Nov 18:00 CST — already 1 Dec in UTC, still closed', '2026-12-01T00:00:00Z', Y26],
    ['15 Jan 2027 23:59 CST — 2026 still open for late filings', '2027-01-16T05:59:00Z', Y26_27],
    ['16 Jan 2027 00:00 CST — 2026 closes', '2027-01-16T06:00:00Z', Y27],
  ]) {
    check(`leave-window: ${name}`, win(now) === JSON.stringify(expect), win(now));
  }

  const REQ = (startDate, endDate) => ({ startDate, endDate, hours: 8 });
  for (const [name, now, req, expect] of [
    ['a 2027 date on 30 Nov is refused', '2026-12-01T05:59:59Z', REQ('2027-03-15', '2027-03-15'), 'outside_leave_year'],
    ['a 2027 date on 1 Dec is accepted', '2026-12-01T06:00:00Z', REQ('2027-03-15', '2027-03-15'), null],
    ['a normal 2026 date before 1 Dec', '2026-11-17T18:00:00Z', REQ('2026-12-14', '2026-12-14'), null],
    ['a normal 2026 date after 1 Dec', '2026-12-02T18:00:00Z', REQ('2026-12-14', '2026-12-14'), null],
    ['28 Dec 2026 to 4 Jan 2027 is two requests', '2026-12-02T18:00:00Z', { ...REQ('2026-12-28', '2027-01-04'), hours: 40 }, 'crosses_leave_year'],
    ['a late 2026 filing on 10 Jan', '2027-01-10T18:00:00Z', REQ('2026-12-30', '2026-12-30'), null],
    ['a 2026 date after 15 Jan', '2027-01-20T18:00:00Z', REQ('2026-12-30', '2026-12-30'), 'outside_leave_year'],
    ['a mistyped year', '2026-12-02T18:00:00Z', REQ('2062-10-01', '2062-10-02'), 'outside_leave_year'],
  ]) {
    const got = checkTimeOffDates(req, at(now));
    check(`leave-window: ${name}`, got === expect, String(got));
  }

  // The route itself, on today's real window: the first and last open day pass,
  // one day either side does not.
  const shift = (iso, days) => {
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  const { from: FROM, to: TO } = leaveWindow();
  upstreamReply = () => new Response('{}', { status: 200 });
  const TO_REQ = { clockNumber: '048213', leaveType: 'Vacation', hours: 8 };
  for (const [name, startDate, endDate, expect, error] of [
    ['first day in the window', FROM, FROM, 200],
    ['last day in the window', TO, TO, 200],
    ['the day before', shift(FROM, -1), shift(FROM, -1), 400, 'outside_leave_year'],
    ['the day after', shift(TO, 1), shift(TO, 1), 400, 'outside_leave_year'],
    ['across New Year', `${TO.slice(0, 4)}-12-28`, shift(`${TO.slice(0, 4)}-12-31`, 4), 400, 'crosses_leave_year'],
  ]) {
    const res = await post('timeoff', { ...TO_REQ, startDate, endDate });
    const body = await res.json();
    check(`timeoff-leave-year: ${name}`,
      res.status === expect && (expect === 200 || body.error === error),
      `${res.status} ${body.error || ''}`.trim());
  }

  // The page carries the same table. Both have to move together every
  // November, and nothing else in the build would notice if they did not.
  const table = src => {
    const m = src.match(/const LEAVE_YEARS = \[([\s\S]*?)\];/);
    return m ? m[1].replace(/\s+/g, ' ').replace(/,\s*$/, '').trim() : null;
  };
  const workerSrc = fs.readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
  const page = fs.readFileSync(new URL('../time-off-request.js', import.meta.url), 'utf8');
  check('timeoff-leave-year: the page script agrees with the Worker',
    table(workerSrc) !== null && table(workerSrc) === table(page),
    `${table(workerSrc)} | ${table(page)}`);
  check('timeoff-leave-year: the Worker table is the one exported',
    LEAVE_YEARS.length >= 1 && table(workerSrc).includes(LEAVE_YEARS[0].from));
}

// ── Time off: hours against the date range ───────────────────
{
  const REQ = { clockNumber: '048213', leaveType: 'Vacation', hours: 8,
                startDate: '2026-10-05', endDate: '2026-10-05' };
  for (const [name, patch, expect] of [
    ['a full day on one date', {}, 200],
    ['every hour of one date', { hours: 24 }, 200],
    ['a slipped digit on one date', { hours: 80 }, 400],
    ['a week over seven dates', { hours: 40, endDate: '2026-10-11' }, 200],
  ]) {
    const res = await post('timeoff', { ...REQ, ...patch });
    const body = await res.json();
    check(`timeoff-hours-vs-days: ${name}`,
      res.status === expect && (expect === 200 || body.error === 'too_many_hours'),
      `${res.status} ${body.error || ''}`.trim());
  }
}

// ── 300 Degrees recognition ──────────────────────────────────
{
  upstreamReply = () => new Response('{}', { status: 200 });
  const VALID_REC = {
    submitterName: 'Albiar Alvarez',
    nominees: [{ name: 'Maria G.' }],
    category: 'Going above and beyond',
    description: 'Stayed late to clear the jam on line 2.',
    benefit: 'Line 2 was back up before the next shift.',
    lang: 'en',
  };

  const ok = await post('recognition', VALID_REC);
  const okBody = await ok.clone().json();
  check('recognition-accepted-and-forwarded',
    ok.status === 200 && /^REC-\d{6}$/.test(okBody.referenceId) &&
    forwarded.url === ENV.FLOW_RECOGNITION && forwarded.body._ref === okBody.referenceId &&
    forwarded.body._form === 'recognition',
    `${ok.status} ${okBody.referenceId}`);
  check('recognition-sends-the-shared-secret',
    forwarded.headers['X-Portal-Secret'] === ENV.RECOGNITION_SECRET);

  // A group recognition: every person named reaches the flow, which writes one
  // row (and so one raffle slip) per person.
  const group = await post('recognition', { ...VALID_REC,
    nominees: [{ name: 'Maria G.' }, { name: 'Luis R.' }, { name: 'Rosa M.' }] });
  check('recognition-group-forwards-every-name',
    group.status === 200 && forwarded.body.nominees.length === 3 &&
    forwarded.body.nominees[2].name === 'Rosa M.', `${group.status}`);

  const tooMany = await post('recognition', { ...VALID_REC,
    nominees: Array.from({ length: 11 }, (_, i) => ({ name: 'Person ' + i })) });
  check('recognition-caps-names-per-submission', tooMany.status === 400 &&
    (await tooMany.json()).error === 'too_many_nominees', `${tooMany.status}`);

  const none = await post('recognition', { ...VALID_REC, nominees: [] });
  check('recognition-needs-a-name', none.status === 400 &&
    (await none.json()).error === 'missing_nominees', `${none.status}`);

  const blank = await post('recognition', { ...VALID_REC, nominees: [{ name: '   ' }] });
  check('recognition-whitespace-is-not-a-name', blank.status === 400, `${blank.status}`);

  // Each of the four categories exactly as spelled; a near-miss is refused,
  // because the workbook's ten spellings of four categories split HR's counts.
  for (const c of RECOGNITION_CATEGORIES) {
    const r = await post('recognition', { ...VALID_REC, category: c });
    check(`recognition-category-accepted: ${c}`, r.status === 200, `${r.status}`);
  }
  const nearMiss = await post('recognition', { ...VALID_REC, category: 'Helped me with' });
  check('recognition-category-near-miss-refused', nearMiss.status === 400, `${nearMiss.status}`);

  const page = fs.readFileSync(new URL('../recognition.js', import.meta.url), 'utf8');
  check('recognition-categories: the page agrees with the Worker',
    RECOGNITION_CATEGORIES.every(c => page.includes(`value: '${c}'`)) &&
    (page.match(/\{ value: '/g) || []).length === RECOGNITION_CATEGORIES.length);

  // The program document requires both what they did and how it helped.
  const noBenefit = await post('recognition', { ...VALID_REC, benefit: '' });
  check('recognition-needs-how-it-helped', noBenefit.status === 400 &&
    (await noBenefit.json()).error === 'missing_benefit', `${noBenefit.status}`);
  const thin = await post('recognition', { ...VALID_REC, description: 'thanks' });
  check('recognition-description-has-a-floor', thin.status === 400, `${thin.status}`);

  // No clock number any more: the submitter's typed name is required instead.
  forwarded = null;
  const anon = await post('recognition', { ...VALID_REC, submitterName: '  ' });
  check('recognition-needs-the-submitter-name', anon.status === 400 && forwarded === null,
    `${anon.status}`);
  const noClock = await post('recognition', VALID_REC);
  check('recognition-needs-no-clock-number', noClock.status === 200 &&
    forwarded && forwarded.body.submitterName === 'Albiar Alvarez' &&
    !('clockNumber' in forwarded.body), `${noClock.status}`);
  await post('recognition', { ...VALID_REC, submitterName: '=cmd|x' });
  check('recognition-submitter-name-is-formula-guarded',
    forwarded && forwarded.body.submitterName.startsWith("'="));

  // Formula guard reaches inside the nominees array.
  await post('recognition', { ...VALID_REC, nominees: [{ name: '=HYPERLINK("x")' }] });
  check('recognition-names-are-formula-guarded',
    forwarded && forwarded.body.nominees[0].name.startsWith("'="));

  upstreamReply = () => new Response('boom', { status: 500 });
  const down = await post('recognition', VALID_REC);
  check('recognition-flow-outage-is-502', down.status === 502, `${down.status}`);

  // Dormant until both halves are set: no flow URL, or a URL without its
  // secret, is a 500 and never an unauthenticated call.
  upstreamReply = () => new Response('{}', { status: 200 });
  const noSecret = { ...ENV };
  delete noSecret.RECOGNITION_SECRET;
  forwarded = null;
  const res = await worker.fetch(new Request('https://proxy.example/submit/recognition', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'CF-Connecting-IP': '10.9.9.9' },
    body: JSON.stringify(VALID_REC),
  }), noSecret, {});
  check('recognition-refuses-without-its-secret', res.status === 500 && forwarded === null,
    `${res.status}`);
}

report(results);
