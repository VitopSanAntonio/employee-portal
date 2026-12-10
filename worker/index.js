/**
 * Employee Portal — submission proxy
 *
 * Sits between the GitHub Pages portal and Power Automate.
 * The flow URLs (with their sig= tokens) live here as Worker secrets and are
 * NEVER sent to the browser. The browser only ever sees this Worker's URL.
 *
 * Routes:  POST /submit/<formKey>
 * Health:  GET  /health
 *
 * The time-off routes (validate, timeoff, timeoff-lookup, timeoff-cancel)
 * are additions to the same table, not a second dispatcher: they inherit the
 * CORS check, the access-code switch, the size guard and the shape checks
 * that every other submission already goes through.
 */

// ─────────────────────────────────────────────────────────────
// CONFIG — edit these three blocks
// ─────────────────────────────────────────────────────────────

/** Your portal's exact origin(s). No trailing slash. */
const ALLOWED_ORIGINS = [
  'https://vitopsanantonio.github.io',
  // 'http://localhost:8000',  // uncomment while testing locally
];

/**
 * THE access-code switch. Flip to true and redeploy at go-live.
 *
 * This is the only place the access code is turned on or off. The portal does
 * not have a matching flag: it submits without a code, and only prompts for
 * one if this Worker answers 401. So flipping this alone is enough, and the
 * two deployments cannot drift out of sync.
 */
const REQUIRE_ACCESS_CODE = false;

/**
 * formKey -> { secret, requiresCode, refPrefix?, passthrough?, fields }
 * The secret name must match what you set with `wrangler secret put`.
 *
 * `fields` is the authoritative shape of a submission. This Worker is
 * reachable directly by anyone who has its URL, so the forms' own JavaScript
 * validation is advisory only — whatever is enforced here is the *only* thing
 * standing between a stranger with curl and a row in SharePoint. Keys not
 * listed are dropped rather than forwarded, so a direct POST cannot invent
 * columns; `required`/`min`/`max` are enforced server-side.
 *
 * `max` is a character count, except on `photo` where it caps the base64 text.
 */
const TEXT = max => ({ max });

/**
 * A reference number, in the one shape every page mints: PREFIX-nnnnnn.
 *
 * Declared rather than left as a bare length cap because `referenceId` is not
 * an ordinary field — it becomes `_ref`, the key the flow upserts on and the
 * number written into the reference column. A direct POST could otherwise set
 * it to any twenty characters it liked, including a prefix belonging to a
 * different form.
 */
const REF = prefix => ({ max: 20, re: new RegExp(`^${prefix}-\\d{4,6}$`) });

/** Cap on one photo's base64 text. Must match maxEncodedBytes in
 *  photo-upload.js, or the page accepts a photo the Worker then rejects. */
const MAX_PHOTO_B64 = 7 * 1024 * 1024;

const CONTACT_FIELDS = {
  // RFC 5321 practical maximum, and the same shape check the pages run. The
  // flows reply to this address, so an unchecked value is a way to make the
  // company's mailbox send to anything a direct POST likes.
  email:     { max: 254, email: true },
  // Base64-checked like each entry of `photos`: base64ToBinary() in the flow
  // turns malformed input into an attachment that silently will not open.
  photo:     { max: MAX_PHOTO_B64, base64: true },
  photoName: TEXT(255),
};

/**
 * Up to three photos as [{ name, base64 }].
 *
 * An array rather than photo1/photo2/photo3: it is the shape Power Automate
 * wants. A Select action maps it straight onto the Attachments collection of
 * "Send an email (V2)", so zero, one, two or three photos all take the same
 * path with no conditional branching in the flow — and raising the limit later
 * is a number here, not three more fields and three more branches there.
 */
const PHOTOS_FIELD = {
  array:    true,
  maxItems: 3,
  item: {
    name:   { max: 255, required: true },
    base64: { max: MAX_PHOTO_B64, required: true, base64: true },
  },
  // Across all items. Kept under LIMITS.maxBodyBytes with room for the rest of
  // the JSON, and matched by maxTotalEncodedBytes in photo-upload.js.
  maxTotalBytes: 12 * 1024 * 1024,
};

/**
 * A time clock number, as it appears on the badge. Digits only, and that is
 * not cosmetic: the validation flow builds its SharePoint OData filter by
 * string interpolation, so an apostrophe in this value does not fail — it
 * silently changes the query. This pattern is the only thing preventing that,
 * and it is enforced here rather than on the page because the page is a
 * courtesy and this route is reachable with curl.
 */
const CLOCK_NUMBER = { max: 10, required: true, re: /^\d{1,10}$/ };

/** Must match EMAIL_RE in form-utils.js, or the page accepts an address the
 *  Worker then rejects. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The address on /status-email, which the flow looks rows up by rather than
 * merely replying to. Narrower than EMAIL_RE on purpose: no apostrophe, quote,
 * space or parenthesis can reach a flow that builds an OData filter (Excel's
 * or SharePoint's Filter Query) by string interpolation, where an apostrophe
 * would not fail — it would change the query. The documented flow matches
 * with Filter array instead, so this is the backstop if it is ever changed. The cost is that an o'brien@ address cannot use
 * this route; it still gets status by reference number.
 *
 * Lowercased before forwarding, so the flow and the per-address throttle both
 * see one spelling of each address.
 */
const LOOKUP_EMAIL = {
  max: 254, required: true, email: true, lower: true,
  re: /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/,
};

/**
 * Matched by a Switch in the Power Automate flow. A value that is not exactly
 * one of these does not error — it falls through the Switch and the request is
 * accepted, logged, and never routed to anyone. Hence an allowlist rather than
 * a length cap.
 *
 * Changing one of these strings means changing it in three places at once, or
 * the mismatch is silent: here, the matching <option value> in
 * time-off-request.html, and the flow's own Switch.
 */
/**
 * Errors a flow is allowed to explain to the browser, by the `error` code in
 * its own 4xx body.
 *
 * The default for an upstream failure is a generic 502 with the body stopping
 * here, because a 401 means the shared secret is misconfigured and that must
 * not be legible from a browser. But that default is wrong for the one
 * rejection an employee will actually hit: asking for more hours than they
 * have. Telling them "could not be delivered" sends them to their supervisor
 * over a request the system understood perfectly and declined on purpose.
 *
 * So: an allowlist. A code that is on it is relayed under `as`, with the
 * flow's own `message` when `relayMessage` is set — that message carries the
 * specifics (which balance, how many hours) that this Worker cannot know.
 * Anything not on the list, and any 5xx, still collapses to the generic 502.
 *
 * Keys are the flow's spellings, verbatim. `invalid leaveType` has a space
 * because that is what the flow sends.
 */
const TIMEOFF_UPSTREAM_ERRORS = {
  insufficient_balance: {
    as: 'insufficient_balance', status: 400, relayMessage: true,
    fallback: 'You do not have enough hours for that request.',
  },
  // The edit-after-timeout case, and the reason it is not silent.
  //
  // The flow answers 200 for a true retry — same _ref, identical payload — so
  // this fires only when the _ref is already on file and the payload has
  // changed: the submission timed out, the flow wrote the row anyway, and the
  // employee edited something before trying again. Without this the flow would
  // treat it as a duplicate, return 200, write nothing, and the edit would
  // vanish behind a success screen.
  //
  // The flow sends it as a 409, which is the honest status; it is normalised
  // to a 400 here because that is this Worker's one "your submission was
  // rejected, here is why" answer — the same normalisation a flow 404 gets.
  //
  // relayMessage is off: the flow's message is good English, but the useful
  // half is an instruction, and the page can say it in both languages from the
  // reference it already holds. See SUBMIT_ERRORS in time-off-request.js.
  already_submitted: {
    as: 'already_submitted', status: 400,
    fallback: 'That request was already submitted. To change it, cancel it and submit a new one.',
  },
  // The Worker validates leaveType against LEAVE_TYPES before forwarding, so
  // this only fires if the two lists have drifted apart — which is exactly
  // when a clear answer is worth having.
  'invalid leaveType': {
    as: 'invalid_leave_type', status: 400,
    fallback: 'That time off type is not available. Please pick another.',
  },
  // The flow's own year guard (Check_Year), behind checkTimeOffDates above.
  // Only reachable if the two disagree — the flow still accepts a year whose
  // columns exist after the Worker has closed it, but not the other way round.
  outside_leave_year: {
    as: 'outside_leave_year', status: 400,
    fallback: 'Time off cannot be requested for those dates yet.',
  },
  crosses_leave_year: {
    as: 'crosses_leave_year', status: 400,
    fallback: 'A request cannot run from one year into the next. Submit one request per year.',
  },
};

/**
 * Cancellation's own allowlist. `not_cancellable` carries a message naming the
 * request's current status, written for an employee to read.
 */
const TIMEOFF_CANCEL_UPSTREAM_ERRORS = {
  not_cancellable: {
    as: 'not_cancellable', status: 400, relayMessage: true,
    fallback: 'That request can no longer be cancelled.',
  },
};

/**
 * What the cancellation flow may report back.
 *
 * `Canceled` means done — the hours are already returned. `Cancellation
 * requested` means a supervisor still has to confirm and the time off stays in
 * effect until they do. The flow decides which, based on whether the time off
 * has already started; the page has to say the right one, because telling
 * somebody their vacation is cancelled when it is not would be a worse failure
 * than the name-dropdown this whole page replaced.
 *
 * An unrecognised value is reported as the pending one. That is the safe
 * direction to be wrong in.
 */
const CANCEL_OUTCOMES = ['Canceled', 'Cancellation requested'];

/** Cap on a flow-authored message relayed to the browser. */
const MAX_RELAYED_MESSAGE = 300;

/** What the browser is told when a flow failed in a way it may not see. */
const FLOW_FAILURE_MESSAGE =
  'Submission could not be delivered. Please try again or tell your supervisor.';

const UNKNOWN_CLOCK_MESSAGE =
  'That time clock number was not recognized. Check your badge or see your supervisor.';

const LEAVE_TYPES = [
  'Vacation',
  'Floating Holiday',
  'LSK CarryOver',
  'Perfect Attendance Reward',
  'FMLA',
];

/**
 * The four 300 Degrees categories, as the paper certificate and HR's
 * workbook spell them. An allowlist for the same reason as LEAVE_TYPES: the
 * workbook shows ten spellings of these four, and every variant splits HR's
 * counts.
 *
 * Three places must agree exactly: here, CATEGORIES in recognition.js, and
 * the Category choice column in the SharePoint list.
 */
const RECOGNITION_CATEGORIES = [
  'Going above and beyond',
  'Helped with',
  'Great Idea',
  'Needed help and',
];

/**
 * Cap on people named in one recognition. Each becomes their own row and
 * their own raffle slip, so this is also a cap on slips per submission. The
 * largest group in HR's 2026 workbook is 16, entered from one paper note;
 * HR can still key a bigger group in directly.
 */
const MAX_NOMINEES = 10;

const FORMS = {
  suggestion: {
    secret: 'FLOW_SUGGESTION', requiresCode: REQUIRE_ACCESS_CODE, refPrefix: 'SUG',
    fields: {
      referenceId: REF('SUG'),
      department:  { max: 100,  required: true },
      category:    { max: 100,  required: true },
      suggestion:  { max: 4000, required: true, min: 20 },
      benefit:     TEXT(4000),
      anonymous:   { max: 10,   required: true },
      ...CONTACT_FIELDS,
    },
  },
  safety: {
    secret: 'FLOW_SAFETY', requiresCode: REQUIRE_ACCESS_CODE, refPrefix: 'SAF',
    fields: {
      referenceId: REF('SAF'),
      // 'Safety' | 'Food safety'. Deliberately NOT required: the page enforces
      // the choice, and a cached page submitting without it must never have a
      // safety report rejected over a field added after it was cached. The
      // flow treats an absent value as 'Safety'.
      concernType:  TEXT(40),
      foodCategory: TEXT(80),   // only set when concernType is 'Food safety'
      location:    { max: 100,  required: true },
      urgency:     { max: 60,   required: true },
      description: { max: 4000, required: true, min: 10 },
      solution:    TEXT(4000),
      ...CONTACT_FIELDS,
    },
  },
  maintenance: {
    secret: 'FLOW_MAINTENANCE', requiresCode: REQUIRE_ACCESS_CODE, refPrefix: 'MNT',
    fields: {
      referenceId: REF('MNT'),
      department:  { max: 100,  required: true },
      location:    { max: 200,  required: true },
      issueType:   { max: 120,  required: true },
      description: { max: 4000, required: true, min: 10 },
      priority:    { max: 20,   required: true },
      ...CONTACT_FIELDS,
      photos:      PHOTOS_FIELD,
    },
  },
  // Status check is a read-only lookup by reference number, so no code needed.
  // passthrough: return the flow's own JSON body unchanged (the page reads
  // data.found and the record fields directly).
  status: {
    secret: 'FLOW_STATUS', requiresCode: false, passthrough: true,
    // Projected like the time-off lookups: this route needs no code at all,
    // so whatever the flow's row carries — the reporter's email, the
    // description, _sourceIp — would otherwise reach anyone who walks the
    // six-digit reference range.
    project: projectStatus,
    fields: { referenceId: { max: 20, required: true, re: /^(MNT|SAF|SUG)-\d{4,6}$/ } },
  },

  /**
   * "Email me my requests" — the status check for an employee who no longer
   * has their reference number.
   *
   * The flow finds every maintenance request, safety concern and suggestion
   * filed with this address and mails the summary *to that address*. Nothing
   * about the result comes back here, and that is the whole design: a page
   * that listed an address's requests would show anyone who typed a
   * colleague's guessable work email every safety concern that colleague had
   * reported. Only the mailbox owner ever sees the list.
   *
   * `blind` keeps the response from giving it away instead. Found, not
   * found, or throttled, the browser gets the same `{ ok: true }`; only an
   * outage is reported, and the flow answers before it looks anything up
   * (docs/power-automate-status-email.md), so an outage says nothing about
   * the address.
   *
   * Two throttles, because this route makes the company mailbox send mail:
   * the per-IP `limitBucket` like every lookup, and `perAddress`, so a loop
   * cannot fill one inbox from many IPs. Both are per-isolate speed bumps
   * (see rateLimited); the flow keeps its own per-address limit as the wall.
   */
  'status-email': {
    secret: 'FLOW_STATUS_EMAIL', requiresCode: REQUIRE_ACCESS_CODE,
    passthrough: true, blind: true,
    limitBucket: 'status-email', maxPerWindow: 3,
    perAddress: { field: 'email', max: 3, windowMs: 60 * 60_000 },
    fields: {
      email: LOOKUP_EMAIL,
      // Which language the flow writes the summary in.
      lang:  { max: 2, oneOf: ['en', 'es'] },
    },
  },

  // ── Time off ────────────────────────────────────────────────
  //
  // Four routes replacing the two Microsoft Forms. They share a gate: the
  // employee's time clock number, checked against the roster before anything
  // else happens. That check is what the Forms version could not do — Forms
  // cannot validate against a SharePoint list, so a mistyped number was only
  // caught after submission, by which point HR had an orphan request and no
  // way to trace it.

  /**
   * Clock number -> display name. The gate in front of every route below.
   *
   * `limitBucket` puts it on its own counter: validation fires while the
   * employee types, and sharing the submission counter would mean a badge
   * typed slowly used up the allowance for the request that follows it. The
   * ceiling is tighter than a submission's because this endpoint is an
   * enumeration oracle — a loop over numbers returns a real employee name for
   * every valid one.
   *
   * `project` is why this is not a plain passthrough: the flow reads a roster
   * row, and only these two fields are anyone's business in a browser.
   */
  validate: {
    secret: 'VALIDATE_FLOW_URL', secretHeader: 'VALIDATE_SECRET',
    requiresCode: REQUIRE_ACCESS_CODE,
    passthrough: true, project: projectValidate, foundOn404: true,
    limitBucket: 'lookup', maxPerWindow: 10,
    fields: { clockNumber: CLOCK_NUMBER },
  },

  /**
   * A new time-off request.
   *
   * No `revalidates`: the request flow looks the clock number up in the
   * roster itself, before it writes anything, and answers 404
   * {"found": false} — mapped below by `upstream404`. The page will not let
   * an employee submit an unrecognised number, but that is a UX affordance,
   * not a control, so the flow's check is the server-side gate and must stay
   * ahead of every write. A separate roster call here cost a second Power
   * Automate run out of the same timeout and pushed the flow past it.
   */
  timeoff: {
    secret: 'TIMEOFF_FLOW_URL', secretHeader: 'TIMEOFF_SECRET',
    requiresCode: REQUIRE_ACCESS_CODE, refPrefix: 'TMO',
    check: checkTimeOffDates,
    upstreamErrors: TIMEOFF_UPSTREAM_ERRORS,
    upstream404: { status: 400, body: { error: 'unknown_clock_number', message: UNKNOWN_CLOCK_MESSAGE } },
    fields: {
      referenceId:        REF('TMO'),
      clockNumber:        CLOCK_NUMBER,
      leaveType:          { max: 60, required: true, oneOf: LEAVE_TYPES },
      startDate:          { max: 10, required: true, date: true },
      endDate:            { max: 10, required: true, date: true },
      // Everything is tracked in hours, 8 hours = 1 day. Whole hours only —
      // a request of 4.5 is rejected rather than rounded, because rounding it
      // either way books time the employee did not ask for.
      hours:              { required: true, number: { min: 1, max: 2000, integer: true } },
      vacationCoversFMLA: { max: 3, oneOf: ['Yes', 'No'] },
      notesToManager:     TEXT(1000),
    },
  },

  /**
   * Balances and existing requests for one clock number.
   *
   * Same oracle problem as /validate and then some — this one returns an
   * employee's leave history — so it shares the tighter lookup ceiling and is
   * projected down to the fields the page actually renders.
   */
  'timeoff-lookup': {
    secret: 'TIMEOFF_LOOKUP_FLOW_URL', secretHeader: 'TIMEOFF_SECRET',
    requiresCode: REQUIRE_ACCESS_CODE,
    passthrough: true, project: projectTimeOffLookup, foundOn404: true,
    limitBucket: 'lookup', maxPerWindow: 10,
    fields: { clockNumber: CLOCK_NUMBER },
  },

  /**
   * Cancel a request the employee already sent.
   *
   * Both the reference and the clock number are required and the clock number
   * is re-validated, so a stranger with the Worker URL cannot cancel someone
   * else's vacation by guessing a TMO number alone. The flow must still check
   * that the reference actually belongs to that clock number — this Worker
   * cannot know that, and it is the last piece of the check.
   */
  'timeoff-cancel': {
    secret: 'TIMEOFF_CANCEL_FLOW_URL', secretHeader: 'TIMEOFF_SECRET',
    requiresCode: REQUIRE_ACCESS_CODE,
    revalidates: 'clockNumber',
    upstreamErrors: TIMEOFF_CANCEL_UPSTREAM_ERRORS,
    // Normalised to a 400 like every other rejection, so the page reads it on
    // the one path it already has — and so nothing in the response hints at
    // which half of the flow's ambiguous 404 occurred.
    upstream404: {
      status: 400,
      body: { error: 'request_not_found', message: 'That request is no longer available.' },
    },
    // Projected, not wrapped: the flow reports whether the cancellation was
    // immediate or needs a supervisor, and that has to reach the page.
    project: projectTimeOffCancel,
    fields: {
      referenceId: { max: 20, required: true, re: /^TMO-\d{4,6}$/ },
      clockNumber: CLOCK_NUMBER,
      reason:      TEXT(1000),
    },
  },
};

FORMS.recognition = {
  /**
   * A 300 Degrees peer recognition.
   *
   * The submitter is identified by clock number like time off, and the flow
   * must look it up on the roster before it writes anything, answering 404
   * (or 400 {"found": false}) for an unknown number. That lookup is the only
   * server-side gate: the page will not send an unrecognised number, but the
   * page is a courtesy and this route answers curl.
   *
   * `nominees` is an array because a group recognition gives every person
   * named their own raffle slip — the flow writes one list row per entry.
   * Names are free text for now (first name, last initial), exactly as the
   * paper certificate has them.
   */
  secret: 'FLOW_RECOGNITION', secretHeader: 'RECOGNITION_SECRET',
  requiresCode: REQUIRE_ACCESS_CODE, refPrefix: 'REC',
  upstream404: { status: 400, body: { error: 'unknown_clock_number', message: UNKNOWN_CLOCK_MESSAGE } },
  fields: {
    referenceId: REF('REC'),
    clockNumber: CLOCK_NUMBER,
    nominees: {
      array: true, required: true, maxItems: MAX_NOMINEES,
      item: { name: { max: 80, required: true, min: 1 } },
    },
    category:    { max: 40, required: true, oneOf: RECOGNITION_CATEGORIES },
    // The program document requires both: what they did, and how it helped.
    description: { max: 1000, required: true, min: 10 },
    benefit:     { max: 300,  required: true, min: 5 },
    // Which language the employee wrote in, for HR's benefit.
    lang:        { max: 2, oneOf: ['en', 'es'] },
  },
};

const LIMITS = {
  // Default ceiling. A form may set its own `maxPerWindow` (the time-off
  // lookups do — see FORMS above) and its own `limitBucket` to count on a
  // separate tally rather than eating into this one.
  maxPerWindow: 6,             // submissions per IP per window
  windowMs:     60_000,        // 1 minute
  // Photos ride along as base64 in the JSON body, and the maintenance form
  // sends up to three. PHOTOS_FIELD caps their combined base64 at 12 MB, so
  // the ceiling has to clear that plus the rest of the JSON — anything lower
  // rejects the submission with a 413 before it is even parsed.
  maxBodyBytes: 14 * 1024 * 1024,
  // Shared by the clock-number re-validation and the forward on routes that
  // revalidate (timeoff-cancel), so those pay for two flow runs out of this
  // one budget. Must stay below FETCH_TIMEOUT_MS in form-utils.js.
  flowTimeoutMs: 30_000,       // give up on a hanging flow
};

// ─────────────────────────────────────────────────────────────
// Rate limiting (in-isolate — a speed bump, not a wall; see README)
// ─────────────────────────────────────────────────────────────

const hits = new Map();

/**
 * `bucket` separates tallies that should not compete. Submissions all share
 * one, but the time-off lookups get their own: validation fires while the
 * employee is still typing their badge number, and counting those against the
 * submission allowance meant a slow typist ran out of submissions before
 * reaching the submit button.
 */
function rateLimited(bucket, ip, ceiling, windowMs = LIMITS.windowMs) {
  const now = Date.now();
  const key = bucket + ':' + ip;
  const rec = hits.get(key);

  if (!rec || now > rec.resetAt) {
    hits.set(key, { count: 1, resetAt: now + windowMs });
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (now > v.resetAt) hits.delete(k);
    }
    return false;
  }

  rec.count += 1;
  return rec.count > ceiling;
}

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

function cors(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

/**
 * Every answer from this Worker. no-store because several carry an
 * employee's name and leave history, and a shared kiosk's browser cache is
 * not a place for either; nosniff so a body is only ever read as JSON.
 */
const RESPONSE_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...RESPONSE_HEADERS, ...cors(origin) },
  });
}

/**
 * Constant-time compare so the code can't be guessed byte by byte.
 *
 * Both sides are hashed first. Comparing the raw strings returned early on a
 * length mismatch, which told a caller timing the 401 how long the real code
 * is; two SHA-256 digests are always 32 bytes, so there is nothing to learn.
 */
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(a ?? ''))),
    crypto.subtle.digest('SHA-256', enc.encode(String(b ?? ''))),
  ]).then(ds => ds.map(d => new Uint8Array(d)));
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Employees mistype case and add spaces — normalise before comparing. */
function normaliseCode(v) {
  return String(v ?? '').trim().toUpperCase().replace(/\s+/g, '');
}

/**
 * Excel/SharePoint formula injection guard. Submissions land in a workbook
 * or list (status-check.html's date parsing confirms the backend reads
 * Excel serial numbers), and a cell that starts with =, +, -, or @ is
 * live-evaluated when someone opens it there — e.g. a "description" of
 * =HYPERLINK("http://evil","click") becomes a clickable formula for the
 * safety manager, not inert text. A leading tab or CR reaches the same
 * cell-start position after Excel trims whitespace, so both are guarded
 * too. Prefixing with a single quote forces it back to text; Excel/Sheets
 * both strip a leading quote from what they display, so this doesn't
 * change what the reader sees.
 */
const FORMULA_LEAD = /^[=+\-@\t\r]/;

function sanitizeForSpreadsheet(value) {
  return FORMULA_LEAD.test(value) ? "'" + value : value;
}

/**
 * Keys whose string value is base64 image bytes rather than spreadsheet text.
 * Prefixing one with a quote would corrupt the image: `photo` is the legacy
 * single-photo field, `base64` the per-item key inside `photos`. Filenames are
 * NOT on this list — a photo called `=cmd|…` lands in a cell like any other
 * text and is guarded like any other text.
 */
const RAW_BYTE_KEYS = new Set(['photo', 'base64']);

/**
 * Applies the guard to every string in a submission payload except the raw
 * image bytes above. Client-side validation (the forms' own JS) can't be
 * trusted here: this Worker is reachable directly by anyone who has its URL,
 * bypassing whatever the page would have checked.
 *
 * Recurses into nested objects and arrays, so the `name` inside each entry of
 * `photos` is guarded exactly as a top-level string would be.
 */
function sanitizePayload(value, key) {
  if (typeof value === 'string') {
    return RAW_BYTE_KEYS.has(key) ? value : sanitizeForSpreadsheet(value);
  }
  if (Array.isArray(value)) {
    return value.map(item => sanitizePayload(item, key));
  }
  if (value && typeof value === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(value)) clean[k] = sanitizePayload(v, k);
    return clean;
  }
  return value;
}

/**
 * Enforces a form's declared `fields` shape, returning either the accepted
 * subset or the first problem found.
 *
 * Unknown keys are dropped rather than rejected: the portal and the flows are
 * deployed independently, and a page that starts sending a new field should
 * degrade to "that column is missing" rather than break every submission until
 * the Worker catches up. Anything declared, though, is enforced strictly.
 */
function validatePayload(payload, fields) {
  const clean = {};

  for (const [key, rule] of Object.entries(fields)) {
    const raw = payload[key];

    if (raw === undefined || raw === null || raw === '' ||
        (rule.array && Array.isArray(raw) && raw.length === 0)) {
      if (rule.required) return { error: `missing_${key}` };
      continue;
    }

    if (rule.array) {
      const { list, error } = validateArrayField(key, raw, rule);
      if (error) return { error };
      clean[key] = list;
      continue;
    }

    // Numbers arrive as a number from the page and as whatever a direct POST
    // felt like sending, so both are accepted and one number is forwarded.
    // Kept ahead of the string check because a JSON number is not a string.
    if (rule.number) {
      const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
      if (!Number.isFinite(n)) return { error: `invalid_${key}` };
      if (rule.number.integer && !Number.isInteger(n)) return { error: `not_whole_${key}` };
      if (n < rule.number.min || n > rule.number.max) return { error: `out_of_range_${key}` };
      clean[key] = n;
      continue;
    }

    if (typeof raw !== 'string') return { error: `invalid_${key}` };
    if (raw.length > rule.max) return { error: `too_long_${key}` };

    // `min` is a floor on meaningful content, so it ignores surrounding space —
    // otherwise "          " passes a 10-character minimum.
    if (rule.min && raw.trim().length < rule.min) return { error: `too_short_${key}` };

    if (rule.re && !rule.re.test(raw)) return { error: `invalid_${key}` };
    if (rule.date && !isCalendarDate(raw)) return { error: `invalid_${key}` };
    if (rule.email && !EMAIL_RE.test(raw)) return { error: `invalid_${key}` };
    if (rule.base64 && !isBase64(raw)) return { error: `invalid_${key}` };

    // An allowlist, not a length cap: see LEAVE_TYPES on why a near-miss is
    // worse here than a rejection.
    if (rule.oneOf && !rule.oneOf.includes(raw)) return { error: `invalid_${key}` };

    clean[key] = rule.lower ? raw.toLowerCase() : raw;
  }

  return { clean };
}

/**
 * Base64 as the browser's FileReader produces it: standard alphabet, no line
 * breaks, padded to a multiple of four.
 *
 * Worth checking rather than passing through, because the failure is silent and
 * downstream: Power Automate's base64ToBinary() does not reject malformed input,
 * it produces a corrupt attachment. The maintenance tech opens an email with a
 * photo that won't render and has no way to tell whether the photo was bad or
 * the employee never took one.
 */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function isBase64(value) {
  return value.length % 4 === 0 && BASE64_RE.test(value);
}

/**
 * Enforces an `array: true` rule: item count, per-item shape, and the combined
 * size across items. Unknown item keys are dropped, matching how unknown
 * top-level keys are treated.
 */
function validateArrayField(key, raw, rule) {
  if (!Array.isArray(raw)) return { error: `invalid_${key}` };
  if (raw.length > rule.maxItems) return { error: `too_many_${key}` };

  const list = [];
  let total = 0;

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { error: `invalid_${key}` };
    }

    const item = {};
    for (const [itemKey, itemRule] of Object.entries(rule.item)) {
      const value = entry[itemKey];

      if (value === undefined || value === null || value === '') {
        if (itemRule.required) return { error: `missing_${key}_${itemKey}` };
        continue;
      }
      if (typeof value !== 'string') return { error: `invalid_${key}_${itemKey}` };
      if (value.length > itemRule.max) return { error: `too_long_${key}_${itemKey}` };
      // Same floor-on-content as a top-level `min`: whitespace is not a name.
      if (itemRule.min && value.trim().length < itemRule.min) return { error: `too_short_${key}_${itemKey}` };
      if (itemRule.base64 && !isBase64(value)) return { error: `invalid_${key}_${itemKey}` };

      total += value.length;
      item[itemKey] = value;
    }
    list.push(item);
  }

  if (rule.maxTotalBytes && total > rule.maxTotalBytes) return { error: `too_large_${key}` };

  return { list };
}

/**
 * A real calendar date in YYYY-MM-DD, not merely a string shaped like one.
 *
 * The round-trip through Date is what rejects 2026-02-30: the shape test alone
 * passes it, and Date rolls it forward to March 2nd, so the flow would book
 * time off on a day the employee never asked for.
 */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value) {
  if (!ISO_DATE_RE.test(value)) return false;
  const d = new Date(value + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/**
 * The leave years requests may fall in, and when each one is bookable.
 *
 * Balances are loaded per year (the 2027 columns sit next to the 2026 ones in
 * Leave Balances), so a year is only listed here once its balances exist.
 *
 *   opensOn        first plant-local day dates in that year can be requested
 *   bookableUntil  last plant-local day they can be — the stragglers filing a
 *                  late-December sick day in early January still get in
 *
 * Both edges move on their own at midnight in San Antonio, so nobody has to
 * deploy at 00:00 on 1 December or 1 January. To delay an opening, move its
 * `opensOn` and deploy.
 *
 * ── EVERY NOVEMBER ─────────────────────────────────────────────────────
 * Add next year's row once its balance columns are loaded, and the same row
 * to LEAVE_YEARS in time-off-request.js (a test fails if they disagree).
 * ──────────────────────────────────────────────────────────────────────
 */
const LEAVE_YEARS = [
  { from: '2026-01-01', to: '2026-12-31', opensOn: '2025-12-01', bookableUntil: '2027-01-15' },
  { from: '2027-01-01', to: '2027-12-31', opensOn: '2026-12-01', bookableUntil: '2028-01-15' },
];

const PLANT_TZ = 'America/Chicago';

/**
 * Today's date at the plant, as YYYY-MM-DD. The Worker runs in UTC, and
 * 18:00 on 30 November in San Antonio is already 1 December there — which
 * would open next year six hours early. en-CA formats as YYYY-MM-DD.
 */
function plantDate(now) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: PLANT_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

/**
 * The span of dates bookable right now: from the first open year's first day
 * to the last open year's last day. Open years are always adjacent, so one
 * span is enough. Null only if the table above has run out.
 */
function leaveWindow(now = new Date()) {
  const today = plantDate(now);
  const open = LEAVE_YEARS.filter(y => today >= y.opensOn && today <= y.bookableUntil);
  if (!open.length) return null;
  return { from: open[0].from, to: open[open.length - 1].to };
}

/**
 * Cross-field rules for a time-off request. `fields` can only see one key at a
 * time, and both of these need to compare two values.
 *
 * Plain string compares are correct here and date compares would not be
 * clearer: every value involved is a validated ISO-8601 date, and those sort
 * lexicographically.
 */
function checkTimeOffDates(clean, now = new Date()) {
  if (clean.endDate < clean.startDate) return 'end_before_start';
  // One request draws on one year's balance. A week over New Year is two
  // requests: the flow has a single hours figure and no way to split it.
  if (clean.startDate.slice(0, 4) !== clean.endDate.slice(0, 4)) {
    return 'crosses_leave_year';
  }
  // Catches the mistyped year, and next year's dates before they open. Before
  // this, 1999 and 2099 were both accepted and a slip in a date picker booked
  // time off decades out, where it sat in the employee's list for good.
  const win = leaveWindow(now);
  if (!win || clean.startDate < win.from || clean.endDate > win.to) {
    return 'outside_leave_year';
  }
  // A ceiling no genuine request can reach — every hour of every day in the
  // range — so it only ever catches the slipped digit: 80 typed for a one-day
  // request of 8. `hours`' own max (2000) cannot, because it has to clear a
  // full year.
  if (clean.hours > daysInclusive(clean.startDate, clean.endDate) * 24) {
    return 'too_many_hours';
  }
  return null;
}

/** Calendar days from start to end, counting both. Inputs are validated ISO dates. */
function daysInclusive(start, end) {
  return Math.round((Date.parse(end + 'T00:00:00Z') - Date.parse(start + 'T00:00:00Z')) / 864e5) + 1;
}

/**
 * What a lookup flow is allowed to tell the browser.
 *
 * Both flows read rows out of an HR list — a roster row for /validate, a leave
 * history for /timeoff-lookup — and a passthrough would hand the browser every
 * column those rows happen to carry, including ones added later by whoever
 * next edits the SharePoint list. Projecting keeps that decision here, and
 * doubles as the contract the flows are built against (worker/README.md).
 */
const str = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const num = value => (Number.isFinite(Number(value)) ? Number(value) : null);

/**
 * What status-check.html renders, and nothing else. `timestamp` stays a
 * number when the flow sends one: the page reads it as an Excel serial date.
 */
function projectStatus(data) {
  const ts = data.timestamp;
  return {
    found: data.found === true,
    status: str(data.status, 40),
    timestamp: typeof ts === 'number' && Number.isFinite(ts) ? ts : str(ts, 40),
    maintenanceComments:   str(data.maintenanceComments, 4000),
    safetyManagerComments: str(data.safetyManagerComments, 4000),
    managerComments:       str(data.managerComments, 4000),
  };
}

function projectValidate(data) {
  return {
    found: data.found === true,
    displayName: str(data.displayName, 80),
  };
}

function projectTimeOffCancel(data) {
  return {
    ok: true,
    referenceId: str(data.referenceId, 20),
    status: CANCEL_OUTCOMES.includes(data.status) ? data.status : 'Cancellation requested',
  };
}

function projectTimeOffLookup(data) {
  return {
    found: data.found === true,
    displayName: str(data.displayName, 80),
    balances: Array.isArray(data.balances)
      ? data.balances.slice(0, 20).map(b => ({
          leaveType: str(b && b.leaveType, 60),
          // Vacation and Floating Holiday come once per open year; LSK and
          // Attendance Reward span years and come without one (null).
          year:      num(b && b.year),
          hours:     num(b && b.hours),
        }))
      : [],
    requests: Array.isArray(data.requests)
      ? data.requests.slice(0, 50).map(r => ({
          referenceId: str(r && r.referenceId, 20),
          leaveType:   str(r && r.leaveType, 60),
          startDate:   str(r && r.startDate, 10),
          endDate:     str(r && r.endDate, 10),
          hours:       num(r && r.hours),
          status:      str(r && r.status, 40),
        }))
      : [],
  };
}

/**
 * Asks the validation flow whether a clock number is on the roster.
 *
 * Used by the routes that write something (a request, a cancellation) before
 * they forward. The page already checked — but the page is a courtesy, and
 * this route answers curl. Returns `{ found }` on a real answer or `{ error }`
 * when the flow could not be reached; the caller must not conflate the two,
 * because "the roster service is down" and "you do not work here" are very
 * different things to tell someone.
 */
async function clockNumberExists(clockNumber, env, signal) {
  const url = env.VALIDATE_FLOW_URL;
  if (!url) return { error: 'flow_not_configured' };
  const secret = env.VALIDATE_SECRET;
  if (!secret) return { error: 'flow_secret_not_configured' };

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Portal-Secret': secret },
      body: JSON.stringify({ clockNumber }),
      signal,
    });
  } catch (err) {
    return { error: err && err.name === 'AbortError' ? 'flow_timeout' : 'proxy_error' };
  }

  if (res.status === 404) return { found: false };
  if (!res.ok) return { error: 'flow_error' };

  // A flow that answers 200 with no body means "found" — the 404 above is how
  // it says otherwise.
  try {
    const body = await res.json();
    return { found: body && body.found !== false };
  } catch {
    return { found: true };
  }
}

/**
 * Turns a flow's non-2xx into what the browser is allowed to see.
 *
 * Three outcomes, narrowest first:
 *  - a 404 from a route that re-validates means the flow's roster check
 *    disagreed with the one this Worker just ran. Rare, but it is a real
 *    answer about the clock number, not an outage.
 *  - an allowlisted `error` code in a 4xx body is relayed under its mapped
 *    name, with the flow's own message when the rule permits it.
 *  - everything else, 5xx included, is a generic 502 and the upstream body
 *    stops here.
 */
async function upstreamFailure(form, upstream, origin) {
  let body = null;
  if (upstream.status >= 400 && upstream.status < 500) {
    try { body = await upstream.json(); } catch { /* not JSON — fall through */ }
  }

  // "Not on the roster", however the flow chooses to say it. The four flows do
  // not agree: validate, lookup and cancel answer 404, while the request flow
  // answers 400 with `{"found": false}` and no error code at all. Matching on
  // the body as well as the status covers both, so an unrecognised badge never
  // reaches the employee as "could not be delivered".
  //
  // What it then means depends on the route. On the request route it is the
  // flow's roster check disagreeing with ours. On the cancellation route it is
  // deliberately ambiguous — no such reference, or not this employee's — and
  // must stay that way, or the TMO- range becomes walkable.
  if (form.upstream404 && (upstream.status === 404 || (body && body.found === false))) {
    return json({ ok: false, ...form.upstream404.body }, form.upstream404.status, origin);
  }

  if (form.upstreamErrors && body) {
    const code = typeof body.error === 'string' ? body.error : null;
    // hasOwnProperty rather than a bare lookup: a code of "constructor" or
    // "toString" would otherwise find something on Object.prototype and be
    // treated as allowlisted.
    const rule = code && Object.prototype.hasOwnProperty.call(form.upstreamErrors, code)
      ? form.upstreamErrors[code]
      : null;

    if (rule) {
      const relayed = rule.relayMessage && typeof body.message === 'string'
        ? body.message.slice(0, MAX_RELAYED_MESSAGE)
        : '';
      return json({ ok: false, error: rule.as, message: relayed || rule.fallback }, rule.status, origin);
    }
  }

  return json(
    { ok: false, error: 'flow_error', status: upstream.status, message: FLOW_FAILURE_MESSAGE },
    502,
    origin
  );
}

/**
 * Fallback reference, used only when the flow doesn't return one of its own.
 * The format has to match what status-check.html accepts — /^(MNT|SAF|SUG)-\d{4,6}$/
 * with a 10-character input cap — or the number we hand the employee is one
 * they can never look up.
 */
function makeRef(prefix) {
  if (!prefix) return null;
  const n = 100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
  return `${prefix}-${n}`;
}

/**
 * Fills in `photo` / `photoName` from the first entry of `photos`, and always
 * sets `photoCount`.
 *
 * The portal and the flows deploy independently — the portal is a git push, the
 * flow is a hand edit in Power Automate — so for the window between them a
 * maintenance flow that still reads `photo` keeps receiving photo #1 exactly as
 * before, while a migrated flow reads `photos` and gets all three. The
 * duplication costs nothing on the employee's connection: it is added here,
 * after the upload, on the datacentre-to-datacentre hop.
 *
 * Delete this once every flow reads `photos` (see worker/README.md).
 */
function withLegacyPhotoFields(body) {
  if (!Array.isArray(body.photos)) return body;

  const first = body.photos[0];
  return {
    ...body,
    photoCount: body.photos.length,
    // An explicitly sent `photo` wins — the other forms still send one.
    photo:     body.photo     || (first ? first.base64 : ''),
    photoName: body.photoName || (first ? first.name   : ''),
  };
}

/**
 * The suggestion form promises, on screen, that an anonymous submission
 * "cannot be traced". Attaching the source IP to it would quietly break that
 * promise in SharePoint, so anonymous suggestions travel without one.
 */
function tracksSourceIp(formKey, payload) {
  if (formKey !== 'suggestion') return true;
  return String(payload.anonymous ?? '').trim().toLowerCase() !== 'yes';
}

// Exported for tests/worker.test.mjs only; the access code is off in the
// committed config, so the route never reaches it under test.
export { safeEqual, leaveWindow, checkTimeOffDates, LEAVE_YEARS, RECOGNITION_CATEGORIES };

// ─────────────────────────────────────────────────────────────
// Worker
// ─────────────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    // Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors(origin) });
    }

    if (url.pathname === '/health' && request.method === 'GET') {
      // requiresCode is reported so you can confirm which mode is deployed
      // without submitting a form.
      return json({ ok: true, requiresCode: REQUIRE_ACCESS_CODE }, 200, origin);
    }

    if (request.method !== 'POST') {
      return json({ ok: false, error: 'method_not_allowed' }, 405, origin);
    }

    // Route: /submit/<formKey>
    const match = url.pathname.match(/^\/submit\/([a-z-]+)\/?$/);
    if (!match) {
      return json({ ok: false, error: 'not_found' }, 404, origin);
    }
    const formKey = match[1];
    // hasOwn, not a bare lookup: the route pattern admits "constructor", which
    // a plain FORMS[formKey] finds on Object.prototype — and the function it
    // returns has no `fields`, so validation threw an uncaught TypeError.
    const form = Object.hasOwn(FORMS, formKey) ? FORMS[formKey] : null;
    if (!form) {
      return json({ ok: false, error: 'unknown_form' }, 404, origin);
    }

    // Origin check. NOT a security boundary (curl can forge it) — it stops
    // other websites from posting to this endpoint. The access code is what
    // actually keeps strangers out.
    if (origin && !ALLOWED_ORIGINS.includes(origin)) {
      return json({ ok: false, error: 'origin_not_allowed' }, 403, origin);
    }

    // Rate limit
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (rateLimited(form.limitBucket || 'submit', ip, form.maxPerWindow || LIMITS.maxPerWindow)) {
      return json(
        { ok: false, error: 'rate_limited', message: 'Too many submissions. Please wait a minute and try again.' },
        429,
        origin
      );
    }

    // Size guard. Content-Length is a hint, not a promise — it is absent on a
    // chunked request — so it only lets us bail early. The real check is the
    // buffered body's true byte length (String#length counts UTF-16 units, so
    // it would under-count any multi-byte text by up to 3x).
    const declared = Number(request.headers.get('Content-Length') || 0);
    if (declared > LIMITS.maxBodyBytes) {
      return json({ ok: false, error: 'payload_too_large' }, 413, origin);
    }

    // Parse body
    let payload;
    try {
      const buf = await request.arrayBuffer();
      if (buf.byteLength > LIMITS.maxBodyBytes) {
        return json({ ok: false, error: 'payload_too_large' }, 413, origin);
      }
      payload = JSON.parse(new TextDecoder().decode(buf) || '{}');
    } catch {
      return json({ ok: false, error: 'invalid_json' }, 400, origin);
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      return json({ ok: false, error: 'invalid_payload' }, 400, origin);
    }

    // Access code
    if (form.requiresCode) {
      const expected = normaliseCode(env.ACCESS_CODE);
      if (!expected) {
        return json({ ok: false, error: 'server_misconfigured' }, 500, origin);
      }
      if (!(await safeEqual(normaliseCode(payload.accessCode), expected))) {
        return json(
          { ok: false, error: 'bad_code', message: 'That access code is not correct. Check with your supervisor.' },
          401,
          origin
        );
      }
    }

    // Never forward the code onward — it must not end up stored in SharePoint.
    // Removed before validation so it can't be mistaken for a payload field.
    delete payload.accessCode;

    // Shape check. Whether the browser bothered to validate is not knowable
    // here, so this is where required/length rules are actually enforced.
    const { clean, error } = validatePayload(payload, form.fields);
    if (error) {
      return json({ ok: false, error }, 400, origin);
    }

    // Rules that need more than one field at a time.
    const crossFieldError = form.check ? form.check(clean) : null;
    if (crossFieldError) {
      return json({ ok: false, error: crossFieldError }, 400, origin);
    }

    // Resolve the real flow URL from secrets
    const flowUrl = env[form.secret];
    if (!flowUrl) {
      return json({ ok: false, error: 'flow_not_configured' }, 500, origin);
    }

    // Flows that authenticate their caller do it with a shared secret header.
    // Declared but unset is a misconfiguration, not a licence to call the flow
    // without one: an HTTP-triggered flow left open to unauthenticated callers
    // is a worse failure than a route this Worker refuses to serve.
    let flowSecret = null;
    if (form.secretHeader) {
      flowSecret = env[form.secretHeader];
      if (!flowSecret) {
        return json({ ok: false, error: 'flow_secret_not_configured' }, 500, origin);
      }
    }

    // Add server-side context the browser can't be trusted to supply. A lookup
    // is a read, so it forwards the reference number and nothing else — and
    // isn't sanitized for spreadsheet formulas, since a read doesn't write
    // anything back into the workbook.
    //
    // The page's own reference wins when it sends one, so a submission retried
    // after a timeout carries the same _ref as the attempt that timed out. That
    // gives the flow a stable key to upsert on instead of writing a second row
    // for what the employee experienced as one report. (The flow has to
    // actually upsert on it — see worker/README.md.)
    // sanitizeForSpreadsheet, not the raw value: `_ref` is assembled here rather
    // than inside sanitizePayload(clean) below, so it was the one string in the
    // forwarded body that reached the workbook unguarded. The `re` on each
    // form's referenceId should already make this unreachable — this is the
    // belt to that pair of braces, and it costs one call.
    const sent = clean.referenceId ? sanitizeForSpreadsheet(clean.referenceId) : '';
    const ref = sent || makeRef(form.refPrefix);
    const body = form.passthrough
      ? { ...clean }
      : {
          ...withLegacyPhotoFields(sanitizePayload(clean)),
          _ref: ref,
          _submittedAt: new Date().toISOString(),
          _form: formKey,
          ...(tracksSourceIp(formKey, clean) ? { _sourceIp: ip } : {}),
        };

    // An address over its allowance gets the answer every other address gets,
    // without the flow being asked to send anything — see FORMS['status-email'].
    if (form.perAddress) {
      const { field, max, windowMs } = form.perAddress;
      if (rateLimited(formKey + ':' + field, clean[field], max, windowMs)) {
        return json({ ok: true }, 200, origin);
      }
    }

    // Forward to Power Automate
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LIMITS.flowTimeoutMs);

    try {
      // Server-side re-validation of the clock number, before anything is
      // written. Shares the one timeout budget with the forward below, so a
      // hanging roster lookup cannot double this route's worst case.
      if (form.revalidates) {
        const gate = await clockNumberExists(clean[form.revalidates], env, controller.signal);
        if (gate.error) {
          clearTimeout(timer);
          return json({ ok: false, error: 'flow_error', message: FLOW_FAILURE_MESSAGE }, 502, origin);
        }
        if (!gate.found) {
          clearTimeout(timer);
          return json({ ok: false, error: 'unknown_clock_number', message: UNKNOWN_CLOCK_MESSAGE }, 400, origin);
        }
      }

      const upstream = await fetch(flowUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(flowSecret ? { 'X-Portal-Secret': flowSecret } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timer);

      // A blind route's answer never depends on what the flow found. A 404 is
      // accepted too, so a flow that answers "no rows" that way still cannot
      // tell a browser which addresses have requests on file.
      if (form.blind) {
        if (upstream.ok || upstream.status === 404) return json({ ok: true }, 200, origin);
        return upstreamFailure(form, upstream, origin);
      }

      // A lookup flow answers 404 for "no such record". That is an answer, not
      // a failure, and the page needs to tell the two apart: "check your badge
      // number" and "we couldn't reach the system" send an employee to very
      // different places.
      if (form.foundOn404 && upstream.status === 404) {
        return json({ found: false }, 404, origin);
      }

      // Flows without a Response action return 202 — any 2xx means accepted.
      // A failure is generic by default; see upstreamFailure for the two
      // narrow cases a flow is allowed to explain.
      if (!upstream.ok) {
        return upstreamFailure(form, upstream, origin);
      }

      // If the flow returns its own reference, prefer that one.
      let flowRef = null;
      let text = '';
      try { text = await upstream.text(); } catch { /* no body */ }

      // Lookup-style forms need the flow's own JSON, not our wrapper. Forms
      // that declare a `project` get only the fields it names — see
      // projectValidate / projectTimeOffLookup on why.
      if (form.project) {
        let data;
        try {
          data = JSON.parse(text || '{}');
        } catch {
          data = null;
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          return json(
            { ok: false, error: 'flow_error', message: 'Could not look that up right now. Please try again in a moment.' },
            502,
            origin
          );
        }
        return json(form.project(data), 200, origin);
      }

      if (form.passthrough) {
        return new Response(text || '{}', {
          status: 200,
          headers: { ...RESPONSE_HEADERS, ...cors(origin) },
        });
      }

      try {
        if (text) {
          const parsed = JSON.parse(text);
          flowRef = parsed?.referenceId || parsed?.ref || parsed?.reference || null;
        }
      } catch { /* flow returned no body or non-JSON — fine */ }

      // Flow's own ID wins; otherwise `ref`, which is already the page's own
      // reference when it sent one and our generated fallback when it didn't.
      const finalRef = flowRef || ref;
      // Return both key names so existing page code keeps working.
      return json({ ok: true, ref: finalRef, referenceId: finalRef }, 200, origin);

    } catch (err) {
      clearTimeout(timer);
      const aborted = err?.name === 'AbortError';
      return json(
        {
          ok: false,
          error: aborted ? 'flow_timeout' : 'proxy_error',
          message: FLOW_FAILURE_MESSAGE,
        },
        504,
        origin
      );
    }
  },
};
