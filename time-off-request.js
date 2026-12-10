/* ── Time Off Request (preview) ──────────────────────────────────
   The in-portal replacement for the two Microsoft Forms. Loaded by
   time-off-request.html between form-utils.js and lang.js.

   Kept in its own file rather than inline like the other pages so
   that eslint actually sees it — inline page scripts are invisible
   to `npm run lint:js`.

   The shape of this page follows from one constraint: Microsoft
   Forms could not check a time clock number against the roster, so
   a mistyped number was only caught after submission, leaving HR an
   orphan request with no way to trace it. Here the number is checked
   first and nothing else is reachable until it passes.
──────────────────────────────────────────────────────────────── */

(function () {
  'use strict';

  // ── DOM ─────────────────────────────────────────────────────
  const clockInput  = document.getElementById('clockNumber');
  const clockField  = document.getElementById('f-clockNumber');
  const gate        = document.getElementById('gate');
  const welcomeName = document.getElementById('welcome-name');
  const helpToggle  = document.getElementById('help-toggle');
  const helpBox     = document.getElementById('clock-help');

  const tabRequest  = document.getElementById('tab-request');
  const tabMine     = document.getElementById('tab-mine');
  const panelRequest = document.getElementById('panel-request');
  const panelMine    = document.getElementById('panel-mine');

  const form        = document.getElementById('timeoff-form');
  const formCard    = document.getElementById('form-card');
  const successScr  = document.getElementById('success-screen');
  const refDisplay  = document.getElementById('ref-display');
  const anotherBtn  = document.getElementById('another-btn');

  const mineLoading = document.getElementById('mine-loading');
  const mineFailed  = document.getElementById('mine-failed');
  const mineEmpty   = document.getElementById('mine-empty');
  const mineContent = document.getElementById('mine-content');
  const mineRetry   = document.getElementById('mine-retry');
  const mineRefresh = document.getElementById('mine-refresh');
  const mineFailedText = document.getElementById('mine-failed-text');
  const balanceGrid = document.getElementById('balance-grid');
  const reqList     = document.getElementById('req-list');
  const viewListBtn = document.getElementById('view-list');
  const viewCalBtn  = document.getElementById('view-cal');
  const calWrap     = document.getElementById('req-cal');
  const calTitle    = document.getElementById('cal-title');
  const calGrid     = document.getElementById('cal-grid');
  const calPrev     = document.getElementById('cal-prev');
  const calNext     = document.getElementById('cal-next');
  const calHint     = document.getElementById('cal-hint');

  const ID_STATES = ['id-checking', 'id-ok', 'id-bad', 'id-error'];

  // ── State ───────────────────────────────────────────────────
  //
  // Deliberately in memory only. The kiosk on the plant floor is shared, so a
  // clock number in localStorage would mean the next person to walk up files a
  // request — and now sees a balance — under the previous person's name.
  let identity = null;          // { clockNumber, displayName }
  let mine = null;              // { balances, requests } as last loaded
  // Which tab to open once the badge clears. The portal links straight to
  // "My time off", but nothing can be shown until an employee is identified,
  // so the choice waits at the gate rather than being applied on load.
  let pendingTab = new URLSearchParams(window.location.search).get('tab') === 'mine' ? 'mine' : 'request';
  let formOwner = null;        // clock number the request form was filled for
  let cancelOpenFor = null;     // referenceId whose cancel panel is expanded
  let cancelSentFor = null;     // referenceId that just had a cancellation sent
  let cancelSentOutcome = null; // and which of the two outcomes came back
  // Bumped whenever the "My time off" data stops belonging to whoever is at
  // the screen, so a lookup still in flight for the previous badge is dropped
  // on arrival instead of painted under the next person's name.
  let mineToken = 0;
  // "My time off" as a list or as a month calendar. The month shown and the
  // day tapped belong to the employee at the screen, so closeGate() resets
  // all three along with everything else of theirs.
  let viewMode = 'list';        // 'list' | 'cal'
  let calMonth = null;          // 'YYYY-MM' shown, null = this month
  let calDay = null;            // 'YYYY-MM-DD' tapped, null = whole month

  // Guarded rather than assumed: lang.js defines PortalStorage but loads after
  // this file.
  function currentLang() {
    return (window.PortalStorage && window.PortalStorage.get('portalLang')) || 'en';
  }

  function txt(el, key) {
    if (!el) return '';
    return el.getAttribute('data-' + currentLang() + '-' + key) ||
           el.getAttribute('data-en-' + key) || '';
  }

  // ── Clock number validation ─────────────────────────────────

  function setIdState(which) {
    ID_STATES.forEach(id => {
      document.getElementById(id).classList.toggle('show', id === which);
    });
  }

  /**
   * Forgets the employee at the screen — everything of theirs, not just the
   * variable. Hiding the gate is not enough on a shared kiosk: the balances
   * and requests stayed rendered inside it, and when the next badge opened the
   * gate on the tab left selected, that person saw the previous employee's
   * leave history under their own name.
   */
  function closeGate() {
    identity = null;
    mine = null;
    cancelOpenFor = null;
    cancelSentFor = null;
    cancelSentOutcome = null;
    mineToken++;                          // orphan any lookup still in flight
    balanceGrid.textContent = '';
    reqList.textContent = '';
    calGrid.textContent = '';
    calHint.textContent = '';
    calMonth = null;
    calDay = null;
    setView('list');
    gate.classList.remove('show');
  }

  function openGate(displayName, clockNumber) {
    identity = { clockNumber: clockNumber, displayName: displayName };
    renderWelcome();
    setIdState('id-ok');
    gate.classList.add('show');
    if (pendingTab === 'mine') { pendingTab = 'request'; selectTab('mine'); }
    // Opened on the tab the previous employee left selected: load this
    // employee's own list rather than leaving the panel blank.
    else if (!panelMine.hidden) loadMine();
    // Armed here, not only on interaction: every keystroke of the badge lands
    // before the check answers, while there is no identity to time out, so an
    // employee who typed their number and walked away left their name and
    // leave history on the kiosk with no timer running at all.
    resetIdleTimer();
  }

  function renderWelcome() {
    if (!identity) return;
    // textContent, not markup: displayName comes back from a SharePoint roster
    // row and has no business being parsed as HTML.
    welcomeName.textContent = (currentLang() === 'es' ? 'Bienvenido, ' : 'Welcome, ') +
      (identity.displayName || identity.clockNumber);
  }

  // Only the newest check may paint. Validation fires on a debounce and on
  // blur, so two are easily in flight at once — without this, a slow answer for
  // an old number can overwrite the answer for the one now in the box, and the
  // employee files a request as somebody else.
  let checkToken = 0;
  let debounceTimer = null;

  // Digits only, and at least this many before an automatic check fires.
  // Checking after one keystroke would burn the endpoint's 10-per-minute
  // allowance on prefixes nobody asked about.
  const MIN_AUTO_LENGTH = 3;

  async function checkClockNumber(value) {
    const clockNumber = value.trim();
    if (!/^\d{1,10}$/.test(clockNumber)) {
      setIdState(null);
      closeGate();
      return;
    }

    const token = ++checkToken;
    closeGate();
    setIdState('id-checking');

    const { ok, data, message, cancelled } = await PortalForm.lookupGatedJSON('validate', {
      clockNumber: clockNumber
    });

    if (token !== checkToken) return;          // superseded — drop it

    if (cancelled) { setIdState(null); return; }

    if (!ok) {
      // Reached nothing. Never say "not recognized" here: telling somebody
      // their real badge number is wrong during an outage sends them to their
      // supervisor over a number that was right all along.
      const el = document.getElementById('id-error-text');
      if (message) el.textContent = message;
      else el.textContent = el.getAttribute('data-' + currentLang()) || el.getAttribute('data-en');
      setIdState('id-error');
      return;
    }

    if (data && data.found) {
      // A different badge means a different person at the same screen. Whatever
      // is half-typed in the form is theirs now, not the previous employee's.
      if (formOwner && formOwner !== clockNumber) resetRequestForm();
      formOwner = clockNumber;
      openGate(data.displayName, clockNumber);
    } else {
      setIdState('id-bad');
    }
  }

  clockInput.addEventListener('input', () => {
    // Strip anything that isn't a digit as it is typed. The flow interpolates
    // this value straight into a SharePoint OData filter, so an apostrophe
    // does not fail — it silently changes the query. The Worker rejects
    // non-digits too; this just stops the employee producing one by accident.
    const cleaned = clockInput.value.replace(/\D/g, '');
    if (cleaned !== clockInput.value) clockInput.value = cleaned;

    clockField.classList.remove('invalid');
    closeGate();
    setIdState(null);

    clearTimeout(debounceTimer);
    if (cleaned.length >= MIN_AUTO_LENGTH) {
      debounceTimer = setTimeout(() => checkClockNumber(cleaned), 500);
    }
  });

  clockInput.addEventListener('blur', () => {
    clearTimeout(debounceTimer);
    // Blur checks any non-empty value, including one shorter than the
    // auto-check floor: at that point the employee has finished typing and is
    // owed an answer either way.
    if (clockInput.value.trim() && !identity) checkClockNumber(clockInput.value);
  });

  clockInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(debounceTimer);
      checkClockNumber(clockInput.value);
    }
  });

  helpToggle.addEventListener('click', () => {
    const open = helpBox.classList.toggle('show');
    helpToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  /**
   * Shared kiosk: drop the identity after a spell of no interaction, rather
   * than leaving a name and a leave balance on screen for whoever walks up
   * next. Five minutes is long enough to fill the form out slowly.
   */
  const IDLE_MS = 5 * 60 * 1000;
  let idleTimer = null;

  function resetIdleTimer() {
    clearTimeout(idleTimer);
    if (!identity) return;
    idleTimer = setTimeout(() => {
      closeGate();
      setIdState(null);
      clockInput.value = '';
      resetRequestForm();
    }, IDLE_MS);
  }

  ['click', 'keydown', 'touchstart'].forEach(evt =>
    document.addEventListener(evt, resetIdleTimer, { passive: true })
  );

  // ── Tabs ────────────────────────────────────────────────────

  function selectTab(which) {
    const isRequest = which === 'request';
    tabRequest.setAttribute('aria-selected', isRequest ? 'true' : 'false');
    tabMine.setAttribute('aria-selected', isRequest ? 'false' : 'true');
    // Roving tabindex, per the WAI-ARIA tabs pattern: Tab reaches the active
    // tab only and then moves on into its panel; the arrow keys below switch.
    tabRequest.tabIndex = isRequest ? 0 : -1;
    tabMine.tabIndex = isRequest ? -1 : 0;
    panelRequest.hidden = !isRequest;
    panelMine.hidden = isRequest;
    if (!isRequest && !mine) loadMine();
  }

  tabRequest.addEventListener('click', () => selectTab('request'));
  tabMine.addEventListener('click', () => selectTab('mine'));

  // role="tab" promises arrow-key navigation to a screen reader user; without
  // it the second tab could only be reached by a pointer.
  function onTabKey(e) {
    const other = e.currentTarget === tabRequest ? tabMine : tabRequest;
    const target = { ArrowRight: other, ArrowLeft: other, Home: tabRequest, End: tabMine }[e.key];
    if (!target) return;
    e.preventDefault();
    selectTab(target === tabRequest ? 'request' : 'mine');
    target.focus();
  }
  tabRequest.addEventListener('keydown', onTabKey);
  tabMine.addEventListener('keydown', onTabKey);
  selectTab('request');

  // ── Tab 1: the request form ─────────────────────────────────

  function showFieldError(id, variant) {
    const el = document.getElementById(id);
    if (!el) return;
    const custom = variant ? txt(el, variant) : '';
    el.textContent = custom || el.getAttribute('data-' + currentLang()) || el.getAttribute('data-en');
  }

  // Vacation's four-hour floor is enforced here and not in the Worker: it is a
  // local HR rule from the design copy, not part of the flow's contract, and a
  // Worker that rejected a legitimate two-hour request the flow would have
  // accepted is the worse failure.
  //
  // FMLA is exempt. Intermittent FMLA is routinely taken in short blocks — an
  // hour for an appointment — and a four-hour floor would force an employee to
  // over-report protected leave to get it recorded at all. FMLA as the leave
  // type never reached the floor anyway, since it only applies to Vacation;
  // what changes here is vacation *covering* FMLA, which is the same time off
  // under a different heading.
  const VACATION_MIN_HOURS = 4;

  function coversFMLA(leaveType) {
    if (leaveType === 'FMLA') return true;
    const answer = document.querySelector('input[name="vacationCoversFMLA"]:checked');
    return !!answer && answer.value === 'Yes';
  }

  // Must match LEAVE_YEARS in worker/index.js (a test compares them). The
  // Worker is what actually enforces it; this is so an employee hears it from
  // the date picker rather than from a failed submission. Evaluated on the
  // device's clock, which on a kiosk can be off — the Worker's is what counts.
  const LEAVE_YEARS = [
    { from: '2026-01-01', to: '2026-12-31', opensOn: '2025-12-01', bookableUntil: '2027-01-15' },
    { from: '2027-01-01', to: '2027-12-31', opensOn: '2026-12-01', bookableUntil: '2028-01-15' },
  ];

  /** Today at the plant as YYYY-MM-DD, whatever time zone the device is in. */
  function plantDate(now) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(now);
  }

  /** Bookable span right now, and the years it covers (for the copy). */
  function leaveWindow() {
    const today = plantDate(new Date());
    const open = LEAVE_YEARS.filter(y => today >= y.opensOn && today <= y.bookableUntil);
    if (!open.length) return { from: '', to: '', years: [] };
    return {
      from: open[0].from,
      to: open[open.length - 1].to,
      years: open.map(y => y.from.slice(0, 4))
    };
  }

  /** "2026", or "2026 or 2027" / "2026 o 2027". */
  function yearsText(lang) {
    return leaveWindow().years.join(lang === 'es' ? ' o ' : ' or ');
  }

  // Put the current window on both pickers and into the out-of-range copy.
  // Run once at load; a page left open across midnight on 1 December picks up
  // the new year on its next load, and the Worker accepts it either way.
  (function applyLeaveWindow() {
    const win = leaveWindow();
    ['startDate', 'endDate'].forEach(id => {
      const input = document.getElementById(id);
      const err = document.getElementById(id + '-error');
      if (input) { input.min = win.from; input.max = win.to; }
      if (err) {
        err.setAttribute('data-en-year', 'Time off can only be requested for dates in ' + yearsText('en') + '.');
        err.setAttribute('data-es-year', 'El tiempo libre solo se puede solicitar para fechas de ' + yearsText('es') + '.');
      }
    });
  })();

  // Must stay in step with the Worker's own check on the timeoff-cancel route.
  // Note 4- and 5-digit references are deliberately inside it: makeRef only
  // ever mints six digits, so the shorter forms are a band that can be
  // assigned by hand without ever colliding with a real one.
  const CANCELLABLE_REF = /^TMO-\d{4,6}$/;

  // Whole hours only. Digits and nothing else, so "4.5" and "4,5" are both
  // rejected outright rather than parsed — parseFloat would read "4,5" as 4
  // and quietly book half the time off the employee meant to ask for.
  const WHOLE_HOURS = /^\d+$/;
  // Close enough to a number to be worth a specific complaint rather than the
  // generic "enter the hours" message.
  const DECIMALISH = /^\d*[.,]\d*$|^\d+[.,]\d*$/;

  /** Calendar days from start to end, counting both — the Worker's own rule. */
  function daysInclusive(start, end) {
    return Math.round((Date.parse(end + 'T00:00:00Z') - Date.parse(start + 'T00:00:00Z')) / 864e5) + 1;
  }

  function parseHours(raw) {
    const text = String(raw).trim();
    return WHOLE_HOURS.test(text) ? Number(text) : NaN;
  }

  function validateForm() {
    let valid = true;

    const leaveType = document.getElementById('leaveType').value;
    valid = PortalForm.validateField('leaveType', !!leaveType) && valid;

    const startDate = document.getElementById('startDate').value;
    const endDate   = document.getElementById('endDate').value;

    // The picker's own min/max stops most of this, but a typed date gets past
    // it in some browsers and the Worker would then reject the whole
    // submission — better to say so at the field.
    const win = leaveWindow();
    if (!startDate) {
      showFieldError('startDate-error', null);
      valid = PortalForm.validateField('startDate', false) && valid;
    } else if (startDate < win.from || startDate > win.to) {
      showFieldError('startDate-error', 'year');
      valid = PortalForm.validateField('startDate', false) && valid;
    } else {
      PortalForm.validateField('startDate', true);
    }

    if (!endDate) {
      showFieldError('endDate-error', null);
      valid = PortalForm.validateField('endDate', false) && valid;
    } else if (startDate && endDate < startDate) {
      // ISO dates sort lexicographically, so this is a correct comparison and
      // not a shortcut around parsing.
      showFieldError('endDate-error', 'order');
      valid = PortalForm.validateField('endDate', false) && valid;
    } else if (endDate < win.from || endDate > win.to) {
      showFieldError('endDate-error', 'year');
      valid = PortalForm.validateField('endDate', false) && valid;
    } else if (startDate && startDate.slice(0, 4) !== endDate.slice(0, 4)) {
      // One request draws on one year's balance — a week over New Year is two
      // requests. The Worker refuses it too (crosses_leave_year).
      showFieldError('endDate-error', 'cross');
      valid = PortalForm.validateField('endDate', false) && valid;
    } else {
      PortalForm.validateField('endDate', true);
    }

    const rawHours = document.getElementById('hours').value.trim();
    const hours = parseHours(rawHours);
    if (!(hours > 0)) {
      showFieldError('hours-error', DECIMALISH.test(rawHours) ? 'whole' : null);
      valid = PortalForm.validateField('hours', false) && valid;
    } else if (leaveType === 'Vacation' && !coversFMLA(leaveType) && hours < VACATION_MIN_HOURS) {
      showFieldError('hours-error', 'min');
      valid = PortalForm.validateField('hours', false) && valid;
    } else if (startDate && endDate && endDate >= startDate &&
               hours > daysInclusive(startDate, endDate) * 24) {
      // More hours than the dates hold — almost always 80 typed for 8.
      showFieldError('hours-error', 'range');
      valid = PortalForm.validateField('hours', false) && valid;
    } else {
      PortalForm.validateField('hours', true);
    }

    return valid;
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();

    // Belt and braces — the gate is hidden without an identity, but a stale
    // page whose identity was cleared by the idle timer must not submit as
    // nobody.
    if (!identity) {
      clockField.classList.add('invalid');
      clockInput.focus();
      return;
    }

    if (!validateForm()) return;

    // Fallback only; the flow should return the real one. Stable across
    // retries, so a resubmit after a timeout is not counted as a second
    // request — same reasoning as the maintenance form.
    const refId = PortalForm.fallbackRefId('TMO');

    // Disabled before the await, not after: on a weak plant-floor signal the
    // gap is long enough to tap twice.
    PortalForm.setSubmitting();

    const fmla = document.querySelector('input[name="vacationCoversFMLA"]:checked');

    const payload = {
      referenceId:        refId,
      clockNumber:        identity.clockNumber,
      leaveType:          document.getElementById('leaveType').value,
      startDate:          document.getElementById('startDate').value,
      endDate:            document.getElementById('endDate').value,
      hours:              parseHours(document.getElementById('hours').value),
      vacationCoversFMLA: fmla ? fmla.value : '',
      notesToManager:     document.getElementById('notesToManager').value.trim()
    };

    const { ok, referenceId, error, message, cancelled } = await PortalForm.submitJSON('timeoff', payload);

    if (!ok) {
      if (cancelled) { PortalForm.restoreSubmitButton(); return; }
      PortalForm.showSubmitError(submitErrorText(error, message, refId));
      // The flow has a row under this reference, so it is spent. Keeping it
      // made the page's own instruction — cancel it, then submit a new one —
      // impossible to follow: the "new" request went out under the same
      // reference and was refused as already submitted again, or, if it
      // matched the original, accepted as a retry of the row just cancelled.
      if (error === 'already_submitted') PortalForm.clearRefId('TMO');
      return;
    }

    PortalForm.clearRefId('TMO');
    refDisplay.textContent   = referenceId || refId;
    formCard.style.display   = 'none';
    successScr.style.display = 'block';
    // The list on the other tab is now out of date.
    mine = null;
    window.scrollTo(0, 0);
  });

  /**
   * Wording for a submission the proxy rejected on purpose.
   *
   * Running out of hours is the one rejection an employee will actually meet,
   * and it is not an error on their part — it needs to read as an answer.
   * The lead sentence is ours so it lands in the reader's language; the detail
   * after it comes from the flow, because only the flow knows which balance
   * fell short and by how much. That detail is English-only for now.
   *
   * Anything we do not recognise returns undefined, which leaves the page's
   * own bilingual banner text alone.
   */
  const SUBMIT_ERRORS = {
    // No `detail`: the built flow's message is "Not enough hours available for
    // this leave type", which restates our own sentence rather than adding the
    // numbers. Turn it back on the day the flow names the shortfall — the
    // relay is already in place, this is the only line that gates it.
    insufficient_balance: {
      en: () => 'You do not have enough hours for that request.',
      es: () => 'No tienes suficientes horas para esa solicitud.'
    },
    // The submission timed out, the row was written anyway, and something was
    // edited before retrying. The flow's own message says this well in
    // English, but the useful half is an instruction — and an instruction only
    // half the plant can read is not much use. Composed here instead, from the
    // reference the page already holds, which is the same one the flow would
    // have quoted.
    already_submitted: {
      en: ref => 'This request was already submitted as ' + ref +
        '. To change it, cancel it under My time off and submit a new one.',
      es: ref => 'Esta solicitud ya fue enviada como ' + ref +
        '. Para cambiarla, cancélala en Mi tiempo libre y envía una nueva.'
    },
    outside_leave_year: {
      en: () => 'Time off can only be requested for dates in ' + yearsText('en') + '.',
      es: () => 'El tiempo libre solo se puede solicitar para fechas de ' + yearsText('es') + '.'
    },
    crosses_leave_year: {
      en: () => 'A request cannot run from one year into the next. Submit one request per year.',
      es: () => 'Una solicitud no puede pasar de un año al siguiente. Envía una solicitud por año.'
    },
    // Only reachable from a page cached before the whole-hours rule shipped;
    // the current one blocks it before submitting.
    not_whole_hours: {
      en: () => 'Time off is requested in whole hours. Round to the nearest hour and try again.',
      es: () => 'El tiempo libre se solicita en horas completas. Redondea a la hora más cercana e inténtalo de nuevo.'
    },
    too_many_hours: {
      en: () => 'That is more hours than the dates you picked. Check the hours and try again.',
      es: () => 'Son más horas que las fechas que elegiste. Revisa las horas e inténtalo de nuevo.'
    },
    unknown_clock_number: {
      en: () => 'That time clock number was not recognized. Check your badge or see your supervisor.',
      es: () => 'Ese número de reloj checador no fue reconocido. Revisa tu credencial o consulta con tu supervisor.'
    },
    invalid_leave_type: {
      en: () => 'That time off type is not available right now. Please pick another, or see your supervisor.',
      es: () => 'Ese tipo de tiempo libre no está disponible. Elige otro o consulta con tu supervisor.'
    }
  };

  /**
   * Wording for a cancellation the proxy refused.
   *
   * request_not_found stays vague on purpose. The flow answers 404 both for a
   * reference that does not exist and for one belonging to somebody else, so
   * that walking the TMO- range teaches a stranger nothing. Copy that hinted
   * at which case occurred would give back exactly what the flow withholds.
   */
  const CANCEL_ERRORS = {
    not_cancellable: {
      detail: true,
      en: () => 'This request can no longer be canceled.',
      es: () => 'Esta solicitud ya no se puede cancelar.'
    },
    request_not_found: {
      en: () => 'That request is no longer available. Refresh your list and try again.',
      es: () => 'Esa solicitud ya no está disponible. Actualiza tu lista e inténtalo de nuevo.'
    }
  };

  function cancelErrorText(error, message) {
    const known = CANCEL_ERRORS[error];
    if (known) {
      const lead = (known[currentLang()] || known.en)();
      return known.detail && message ? lead + ' ' + message : lead;
    }
    return message || (currentLang() === 'es'
      ? 'No se pudo enviar la cancelación — verifica tu conexión e inténtalo de nuevo.'
      : 'Your cancellation could not be sent — check your connection and try again.');
  }

  function submitErrorText(error, message, refId) {
    const known = SUBMIT_ERRORS[error];
    if (!known) return message || undefined;

    const write = known[currentLang()] || known.en;
    const lead = write(refId);
    // The proxy's fallback wording is our own English sentence, so appending
    // it would say the same thing twice.
    return known.detail && message && message !== known.en(refId)
      ? lead + ' ' + message
      : lead;
  }

  function resetRequestForm() {
    // form.reset() puts the type back to the placeholder, so the question
    // belongs on screen again.
    // The pending reference belongs to the form's unsent contents, so it dies
    // with them. Leaving it alive was a real hazard on a shared kiosk: after a
    // failed submit the idle timer clears the screen, the next person fills the
    // form out, and their request reuses the previous reference — which the
    // flow treats as a duplicate of a row that may already exist, returning 200
    // and writing nothing. Their week off vanishes silently.
    //
    // Deliberately NOT called on a retry after a failure: that path must keep
    // the same reference, which is what makes the retry idempotent.
    PortalForm.clearRefId('TMO');
    form.reset();
    document.querySelectorAll('#panel-request .field').forEach(f => f.classList.remove('invalid'));
    document.getElementById('submit-error').classList.remove('show');
    PortalForm.restoreSubmitButton();
    syncFmlaQuestion();
    formCard.style.display   = 'block';
    successScr.style.display = 'none';
  }

  anotherBtn.addEventListener('click', () => {
    resetRequestForm();
    window.scrollTo(0, 0);
  });

  /**
   * "Is this vacation covering an FMLA-protected absence?" is a question about
   * vacation, so it goes away once the leave type is FMLA itself.
   *
   * The answer is cleared on the way out, not just hidden: a Yes picked before
   * switching would otherwise still be in the payload, describing FMLA leave as
   * vacation that covers FMLA. The flow's FMLA branch does not read the field
   * at all, so this is about the request being coherent rather than about what
   * SharePoint stores.
   */
  const leaveTypeSelect = document.getElementById('leaveType');

  function syncFmlaQuestion() {
    const isFmla = leaveTypeSelect.value === 'FMLA';
    form.classList.toggle('leave-fmla', isFmla);
    if (isFmla) {
      document.querySelectorAll('input[name="vacationCoversFMLA"]').forEach(r => { r.checked = false; });
    }
  }

  leaveTypeSelect.addEventListener('change', syncFmlaQuestion);
  syncFmlaQuestion();

  PortalForm.clearInvalidOnInput();

  // ── Tab 2: balance and existing requests ────────────────────

  function showMineState(which) {
    [mineLoading, mineFailed, mineEmpty].forEach(el =>
      el.classList.toggle('show', el.id === which)
    );
    mineContent.style.display = which === null ? 'block' : 'none';
  }

  async function loadMine() {
    if (!identity) return;

    const token = ++mineToken;
    showMineState('mine-loading');

    const { ok, data, message, cancelled } = await PortalForm.lookupGatedJSON('timeoff-lookup', {
      clockNumber: identity.clockNumber
    });

    if (token !== mineToken) return;
    if (cancelled) { showMineState('mine-failed'); return; }

    if (!ok || !data) {
      if (message) mineFailedText.textContent = message;
      else mineFailedText.textContent =
        mineFailedText.getAttribute('data-' + currentLang()) || mineFailedText.getAttribute('data-en');
      showMineState('mine-failed');
      return;
    }

    mine = {
      balances: Array.isArray(data.balances) ? data.balances : [],
      requests: Array.isArray(data.requests) ? data.requests : []
    };

    // The lookup returns all four balance buckets every time, zeros included,
    // so "nothing here" can no longer be inferred from the balances — an
    // employee with no requests still gets four rows. The whole-tab empty state
    // is now only for a flow that returns neither, and having no requests is
    // said inline under the balances instead.
    if (!mine.balances.length && !mine.requests.length) {
      showMineState('mine-empty');
      return;
    }

    showMineState(null);
    renderMine();
  }

  mineRetry.addEventListener('click', loadMine);

  // An explicit refresh rather than a silent refetch after a cancellation:
  // an immediate reload could race the flow's own balance restoration and
  // show a number that contradicts the confirmation just given.
  mineRefresh.addEventListener('click', () => {
    cancelSentFor = null;
    cancelSentOutcome = null;
    loadMine();
  });

  // Keyed on the lowercased status the flow returns. `denied` and `cancelled`
  // are kept alongside the current spellings: a row written before the rename,
  // or a flow edited only halfway, still renders as itself rather than
  // dropping to the neutral fallback pill.
  const STATUS_META = {
    pending:                  { cls: 'status-pending',   en: 'Pending',                 es: 'Pendiente' },
    approved:                 { cls: 'status-done',      en: 'Approved',                es: 'Aprobada' },
    rejected:                 { cls: 'status-rejected',  en: 'Rejected',                es: 'Rechazada' },
    denied:                   { cls: 'status-rejected',  en: 'Rejected',                es: 'Rechazada' },
    canceled:                 { cls: 'status-canceled',  en: 'Canceled',                es: 'Cancelada' },
    cancelled:                { cls: 'status-canceled',  en: 'Canceled',                es: 'Cancelada' },
    'cancellation requested': { cls: 'status-requested', en: 'Cancellation requested',  es: 'Cancelación solicitada' },
    // Set by E1 when the manager never answered the approval and it timed out.
    // Grey like Canceled: no hours are held, nothing to cancel, off the calendar.
    expired:                  { cls: 'status-canceled',  en: 'Expired',                 es: 'Vencida' }
  };

  function statusMeta(status) {
    return STATUS_META[String(status || '').trim().toLowerCase()] ||
      { cls: 'status-default', en: status || '—', es: status || '—' };
  }

  const LEAVE_TYPE_ES = {
    'Vacation': 'Vacaciones',
    'Floating Holiday': 'Día flotante',
    'LSK CarryOver': 'LSK acumulado',
    'Perfect Attendance Reward': 'Premio por asistencia perfecta',
    'FMLA': 'FMLA'
  };

  function leaveTypeLabel(value) {
    if (currentLang() !== 'es') return value || '—';
    return LEAVE_TYPE_ES[value] || value || '—';
  }

  function formatDate(iso) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return iso || '—';
    const d = new Date(iso + 'T00:00:00Z');
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(currentLang() === 'es' ? 'es-MX' : 'en-US', {
      day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC'
    });
  }

  function dateRange(r) {
    if (!r.endDate || r.endDate === r.startDate) return formatDate(r.startDate);
    return formatDate(r.startDate) + ' – ' + formatDate(r.endDate);
  }

  /**
   * Builds one labelled cell. Everything on this tab is built with
   * createElement and textContent rather than innerHTML: the values come back
   * from an HR list, and free text typed by a manager has no reason to be
   * parsed as HTML.
   */
  function cell(className, labelEn, labelEs, value) {
    const wrap = document.createElement('div');
    wrap.className = 'req-cell ' + className;
    const label = document.createElement('div');
    label.className = 'r-label';
    label.textContent = currentLang() === 'es' ? labelEs : labelEn;
    const val = document.createElement('div');
    val.className = 'r-value';
    val.textContent = value;
    wrap.appendChild(label);
    wrap.appendChild(val);
    return wrap;
  }

  function button(className, labelEn, labelEs, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = className;
    b.textContent = currentLang() === 'es' ? labelEs : labelEn;
    b.addEventListener('click', onClick);
    return b;
  }

  function renderBalances() {
    balanceGrid.textContent = '';
    if (!mine.balances.length) {
      const empty = document.createElement('p');
      empty.className = 'field-hint';
      empty.textContent = currentLang() === 'es'
        ? 'Tu saldo aún no está disponible.'
        : 'Your balance is not available yet.';
      balanceGrid.appendChild(empty);
      return;
    }
    // Vacation and Floating Holiday come once per year with a `year`; only the
    // years currently bookable are shown, so 2027 appears on 1 December and
    // 2026 goes once its late-filing grace ends. LSK and Attendance Reward
    // span years and have no `year` — always shown, as before.
    const openYears = leaveWindow().years;
    mine.balances
      .filter(b => !b.year || openYears.includes(String(b.year)))
      .forEach(b => {
      const card = document.createElement('div');
      card.className = 'balance-card';
      const label = document.createElement('div');
      label.className = 'b-label';
      label.textContent = leaveTypeLabel(b.leaveType) + (b.year ? ' ' + b.year : '');
      const hours = document.createElement('div');
      hours.className = 'b-hours';
      hours.textContent = b.hours === null || b.hours === undefined ? '—' : String(b.hours);
      const unit = document.createElement('span');
      unit.className = 'b-unit';
      unit.textContent = currentLang() === 'es' ? ' h' : ' hrs';
      hours.appendChild(unit);
      card.appendChild(label);
      card.appendChild(hours);
      balanceGrid.appendChild(card);
    });
  }

  // ── Calendar view ───────────────────────────────────────────
  //
  // Only requests that mean the employee is (or may be) off are drawn:
  // rejected and canceled ones stay in the list, for the record, but a
  // coloured day for them would read as time off they do not have.
  const CALENDAR_CLASSES = ['status-done', 'status-pending', 'status-requested'];
  // When two requests share a day, the one that most affects whether the
  // employee is off wins the colour.
  const CALENDAR_RANK = { 'status-done': 0, 'status-requested': 1, 'status-pending': 2 };
  const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

  function onCalendar(r) {
    return ISO_DATE.test(r.startDate || '') &&
      CALENDAR_CLASSES.includes(statusMeta(r.status).cls);
  }

  function lastDay(r) {
    return ISO_DATE.test(r.endDate || '') && r.endDate >= r.startDate ? r.endDate : r.startDate;
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function shownMonth() {
    return calMonth || plantDate(new Date()).slice(0, 7);
  }

  function shiftMonth(ym, delta) {
    const y = Number(ym.slice(0, 4));
    const m = Number(ym.slice(5, 7)) - 1 + delta;
    const d = new Date(Date.UTC(y, m, 1));
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1);
  }

  function requestsOn(iso) {
    return mine.requests.filter(r => onCalendar(r) && r.startDate <= iso && iso <= lastDay(r));
  }

  function requestsInMonth(ym) {
    const first = ym + '-01';
    const last = ym + '-31';             // string compare: any real day sorts below
    return mine.requests.filter(r => onCalendar(r) && r.startDate <= last && lastDay(r) >= first);
  }

  function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function renderCalendar() {
    const lang = currentLang() === 'es' ? 'es-MX' : 'en-US';
    const ym = shownMonth();
    const year = Number(ym.slice(0, 4));
    const month = Number(ym.slice(5, 7)) - 1;
    const today = plantDate(new Date());

    calTitle.textContent = capitalize(new Date(Date.UTC(year, month, 1))
      .toLocaleDateString(lang, { month: 'long', year: 'numeric', timeZone: 'UTC' }));

    calGrid.textContent = '';
    // Sunday first, like the plant's schedules. 2023-01-01 was a Sunday.
    for (let i = 0; i < 7; i++) {
      const dow = document.createElement('div');
      dow.className = 'cal-dow';
      dow.setAttribute('aria-hidden', 'true');
      dow.textContent = new Date(Date.UTC(2023, 0, 1 + i))
        .toLocaleDateString(lang, { weekday: 'narrow', timeZone: 'UTC' });
      calGrid.appendChild(dow);
    }

    const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
    const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    for (let i = 0; i < firstDow; i++) {
      const blank = document.createElement('div');
      blank.setAttribute('aria-hidden', 'true');
      calGrid.appendChild(blank);
    }

    for (let d = 1; d <= days; d++) {
      const iso = ym + '-' + pad2(d);
      const onDay = requestsOn(iso)
        .sort((a, b) => CALENDAR_RANK[statusMeta(a.status).cls] - CALENDAR_RANK[statusMeta(b.status).cls]);
      const dateText = new Date(iso + 'T00:00:00Z')
        .toLocaleDateString(lang, { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });

      // Only a day with time off is a button: there is nothing to show for an
      // empty day, and 30 extra tab stops would bury the list below.
      const cellEl = document.createElement(onDay.length ? 'button' : 'div');
      cellEl.className = 'cal-day';
      cellEl.textContent = String(d);
      const dow = (firstDow + d - 1) % 7;
      if (dow === 0 || dow === 6) cellEl.classList.add('cal-weekend');
      if (iso === today) cellEl.classList.add('cal-today');

      if (onDay.length) {
        const meta = statusMeta(onDay[0].status);
        cellEl.type = 'button';
        cellEl.classList.add(meta.cls);
        cellEl.setAttribute('aria-pressed', calDay === iso ? 'true' : 'false');
        cellEl.setAttribute('aria-label', dateText + ': ' + onDay.map(r =>
          leaveTypeLabel(r.leaveType) + ', ' + (currentLang() === 'es' ? statusMeta(r.status).es : statusMeta(r.status).en)
        ).join('; '));
        cellEl.addEventListener('click', () => {
          // Tapping the selected day again goes back to the whole month.
          calDay = calDay === iso ? null : iso;
          cancelOpenFor = null;
          renderRequests();
          const again = calGrid.querySelector('[data-day="' + iso + '"]');
          if (again) again.focus();
        });
        cellEl.dataset.day = iso;
      } else {
        cellEl.setAttribute('aria-label', dateText);
      }
      calGrid.appendChild(cellEl);
    }

    const es = currentLang() === 'es';
    if (calDay) {
      calHint.textContent = es
        ? 'Mostrando ' + formatDate(calDay) + '. Toca el día otra vez para ver todo el mes.'
        : 'Showing ' + formatDate(calDay) + '. Tap the day again to see the whole month.';
    } else if (requestsInMonth(ym).length) {
      calHint.textContent = es
        ? 'Toca un día de color para ver esa solicitud.'
        : 'Tap a colored day to see that request.';
    } else {
      calHint.textContent = es
        ? 'No tienes tiempo libre este mes.'
        : 'You have no time off this month.';
    }
  }

  function setView(which) {
    viewMode = which;
    viewListBtn.setAttribute('aria-pressed', which === 'list' ? 'true' : 'false');
    viewCalBtn.setAttribute('aria-pressed', which === 'cal' ? 'true' : 'false');
    calWrap.hidden = which !== 'cal';
  }

  viewListBtn.addEventListener('click', () => {
    if (viewMode === 'list') return;
    setView('list');
    calDay = null;
    cancelOpenFor = null;
    if (mine) renderRequests();
  });
  viewCalBtn.addEventListener('click', () => {
    if (viewMode === 'cal') return;
    setView('cal');
    cancelOpenFor = null;
    if (mine) renderRequests();
  });
  calPrev.addEventListener('click', () => {
    calMonth = shiftMonth(shownMonth(), -1);
    calDay = null;
    cancelOpenFor = null;
    renderRequests();
  });
  calNext.addEventListener('click', () => {
    calMonth = shiftMonth(shownMonth(), 1);
    calDay = null;
    cancelOpenFor = null;
    renderRequests();
  });

  function renderRequests() {
    reqList.textContent = '';

    if (!mine.requests.length) {
      if (viewMode === 'cal') renderCalendar();
      const empty = document.createElement('p');
      empty.className = 'field-hint';
      empty.textContent = currentLang() === 'es'
        ? 'Aún no tienes solicitudes de tiempo libre.'
        : 'You have no time off requests yet.';
      reqList.appendChild(empty);
      return;
    }

    // In the calendar view the list below it narrows to the tapped day, or to
    // the month on screen. The rows themselves are the list's rows, so cancel
    // and its confirmation behave the same in both views.
    let shown = mine.requests;
    if (viewMode === 'cal') {
      renderCalendar();
      shown = calDay ? requestsOn(calDay) : requestsInMonth(shownMonth());
    }

    shown.forEach(r => {
      const meta = statusMeta(r.status);
      const isOpen = cancelOpenFor === r.referenceId;
      // A row with no usable reference is a record, not something you can act
      // on: the cancel route rejects anything but TMO-nnnn(nn), so a button
      // here could only ever fail. The Worker returns '' rather than dropping
      // the field, so status alone does not tell you the row is actionable —
      // the requests written by the old Microsoft Form have no reference at
      // all. Keyed state (cancelOpenFor, cancelSentFor, the textarea id) is
      // keyed by reference too, so several '' rows would open as one panel.
      const cancellable = (meta.cls === 'status-pending' || meta.cls === 'status-done')
        && CANCELLABLE_REF.test(r.referenceId || '') && !isOpen;

      const row = document.createElement('div');
      row.className = 'req-row' + (isOpen ? ' selected' : '');

      const main = document.createElement('div');
      main.className = 'req-main';
      main.appendChild(cell('req-dates', 'Dates', 'Fechas', dateRange(r)));
      main.appendChild(cell('req-type', 'Type', 'Tipo', leaveTypeLabel(r.leaveType)));
      main.appendChild(cell('req-hours', 'Hours', 'Horas',
        r.hours === null || r.hours === undefined ? '—' : String(r.hours)));

      const pillWrap = document.createElement('div');
      pillWrap.className = 'req-pill';
      const pill = document.createElement('span');
      pill.className = 'status-pill ' + meta.cls;
      const dot = document.createElement('span');
      dot.className = 'dot';
      pill.appendChild(dot);
      const pillText = document.createElement('span');
      pillText.textContent = currentLang() === 'es' ? meta.es : meta.en;
      pill.appendChild(pillText);
      pillWrap.appendChild(pill);
      main.appendChild(pillWrap);

      const action = document.createElement('div');
      action.className = 'req-action';
      if (cancellable) {
        action.appendChild(button('btn btn-outline', 'Cancel request', 'Cancelar solicitud', () => {
          cancelOpenFor = r.referenceId;
          cancelSentFor = null;
          renderRequests();
        }));
      } else {
        const dash = document.createElement('span');
        dash.style.color = 'var(--gray-04)';
        dash.textContent = '—';
        action.appendChild(dash);
      }
      main.appendChild(action);
      row.appendChild(main);

      if (isOpen) row.appendChild(cancelPanel(r));
      if (cancelSentFor === r.referenceId) row.appendChild(cancelSentLine());

      reqList.appendChild(row);
    });
  }

  function cancelSentLine() {
    const done = cancelSentOutcome === 'Canceled';
    const sent = document.createElement('div');
    sent.className = 'cancel-sent' + (done ? ' cancel-done' : '');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    poly.setAttribute('points', '20 6 9 17 4 12');
    svg.appendChild(poly);
    const text = document.createElement('span');
    if (done) {
      // The balance above is now a number short of the truth, hence the nudge
      // to refresh rather than a silent refetch that could race the flow.
      text.textContent = currentLang() === 'es'
        ? 'Cancelada. Tus horas fueron devueltas — actualiza para ver tu saldo.'
        : 'Canceled. Your hours have been returned — refresh to see your balance.';
    } else {
      // The second sentence is the one that matters: until a supervisor
      // confirms, the employee is still expected to be off work.
      text.textContent = currentLang() === 'es'
        ? 'Cancelación solicitada — tu supervisor la confirmará. Este tiempo libre sigue vigente hasta entonces.'
        : 'Cancellation requested — your supervisor will confirm. This time off stays in effect until then.';
    }
    sent.appendChild(svg);
    sent.appendChild(text);
    return sent;
  }

  function cancelPanel(r) {
    const es = currentLang() === 'es';

    const panel = document.createElement('div');
    panel.className = 'cancel-panel';

    const heading = document.createElement('h3');
    heading.textContent = es ? '¿Cancelar esta solicitud?' : 'Cancel this request?';
    panel.appendChild(heading);

    const body = document.createElement('p');
    body.textContent = es
      ? 'Tu supervisor será notificado y tus horas volverán a tu saldo una vez confirmada la cancelación.'
      : 'Your supervisor will be notified and your hours will be returned to your balance once the cancellation is confirmed.';
    panel.appendChild(body);

    const areaId = 'cancel-reason-' + r.referenceId;
    const label = document.createElement('label');
    label.setAttribute('for', areaId);
    label.textContent = es ? 'Motivo de la cancelación (opcional)' : 'Reason for cancelling (optional)';
    panel.appendChild(label);

    const area = document.createElement('textarea');
    area.id = areaId;
    area.rows = 2;
    area.maxLength = 1000;
    area.placeholder = es
      ? 'Opcional — cuéntale a tu gerente qué cambió…'
      : 'Optional — let your manager know what changed…';
    panel.appendChild(area);

    const failed = document.createElement('div');
    failed.className = 'cancel-failed';
    failed.style.display = 'none';
    failed.setAttribute('role', 'alert');

    const actions = document.createElement('div');
    actions.className = 'cancel-actions';

    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'btn btn-primary';
    const confirmSpinner = document.createElement('span');
    confirmSpinner.className = 'spinner';
    const confirmText = document.createElement('span');
    confirmText.textContent = es ? 'Confirmar cancelación' : 'Confirm cancellation';
    confirm.appendChild(confirmSpinner);
    confirm.appendChild(confirmText);

    confirm.addEventListener('click', async () => {
      // Disabled before the await, like every other submit on the portal: a
      // second tap here would file a second cancellation.
      confirm.disabled = true;
      confirmSpinner.style.display = 'block';
      confirmText.textContent = es ? 'Enviando…' : 'Submitting…';
      failed.style.display = 'none';

      const token = mineToken;
      const { ok, error, message, data, cancelled } = await PortalForm.submitJSON('timeoff-cancel', {
        referenceId: r.referenceId,
        clockNumber: identity.clockNumber,
        reason:      area.value.trim()
      });

      // The screen changed hands while this was in flight; whatever came back
      // belongs to someone no longer here.
      if (token !== mineToken) return;

      if (!ok) {
        confirm.disabled = false;
        confirmSpinner.style.display = 'none';
        confirmText.textContent = es ? 'Confirmar cancelación' : 'Confirm cancellation';
        if (cancelled) return;
        failed.textContent = cancelErrorText(error, message);
        failed.style.display = 'block';
        return;
      }

      // Which outcome happened is the flow's call, not ours: cancelling time
      // that has not started yet takes effect immediately, while cancelling
      // time already taken needs a supervisor to confirm it. Assuming the
      // second — as this did before the flow could tell us — would have told
      // people their vacation was still pending when it was already gone;
      // assuming the first would tell them it was cancelled when it was not,
      // which is worse. So read it.
      const outcome = (data && data.status) || 'Cancellation requested';
      r.status = outcome;
      cancelOpenFor = null;
      cancelSentFor = r.referenceId;
      cancelSentOutcome = outcome;
      renderRequests();
    });

    actions.appendChild(confirm);
    actions.appendChild(button('btn btn-outline', 'Never mind', 'No importa', () => {
      cancelOpenFor = null;
      renderRequests();
    }));

    panel.appendChild(actions);
    panel.appendChild(failed);
    return panel;
  }

  function renderMine() {
    if (!mine) return;
    renderBalances();
    renderRequests();
  }

  // lang.js only swaps static markup; everything on the second tab and the
  // welcome line is rendered from data and has to be redrawn by hand.
  document.addEventListener('portal:langchange', () => {
    renderWelcome();
    if (mine) renderMine();
  });
})();
