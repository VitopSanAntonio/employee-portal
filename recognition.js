/* ── 300 Degrees: floating flame + recognition form ─────────────────
   One file, dropped onto a page with recognition.css. It needs
   form-utils.js (PortalForm) for the proxy calls and lang.js for the
   saved language; load it after both.

   What it adds: a floating flame badge, a recognition panel that opens
   from it, and the celebration that plays only once the proxy confirms
   the save. It touches nothing else on the page.

   Rules carried over from the paper program (Quarterly Peer to Peer
   Recognition Bonus Program, 2024):
     - the certificate needs what they did AND how it helped
     - one raffle slip per person named, so several names = several slips
   The Spanish strings are drafts pending HR's approval.

   Shared kiosk: the clock number and the form are wiped after a
   successful send and after five idle minutes, the same as time off.
──────────────────────────────────────────────────────────────────── */

(function () {
  'use strict';

  if (window.Recognition300 || !document.body) return;

  // Must match RECOGNITION_CATEGORIES in worker/index.js and the flow's
  // Category choice column exactly — see the note there.
  const CATEGORIES = [
    { value: 'Going above and beyond', en: 'Going above and beyond', es: 'Fue más allá de lo esperado' },
    { value: 'Helped with',            en: 'Helped with…',           es: 'Me ayudó con…' },
    { value: 'Great Idea',             en: 'Great idea',             es: 'Gran idea' },
    { value: 'Needed help and',        en: 'Needed help and…',       es: 'Necesitaba ayuda y…' },
  ];

  const MAX_NOMINEES = 10;
  const IDLE_MS = 5 * 60 * 1000;
  const MIN_AUTO_LENGTH = 3;

  const T = {
    en: {
      badge: '300 Degrees: recognize a coworker',
      title: 'Recognize a coworker',
      sub: '300 Degrees · {q} raffle',
      close: 'Close',
      clock: 'Your time clock number',
      clockHelp: 'Printed on your timeclock card.',
      checking: 'Checking…',
      as: '✓ Submitting as {name}',
      unknown: 'That number was not recognized. Check your card or see your supervisor.',
      noCheck: "We couldn't check that number right now. Try again in a moment.",
      who: 'Who are you recognizing?',
      whoHelp: 'Add each person. Everyone you name gets their own raffle slip.',
      whoPh: 'First name and last initial',
      add: 'Add',
      remove: 'Remove {name}',
      cat: 'Category',
      what: 'What did they do?',
      whatPh: 'They stayed late to help clear the jam on line 2.',
      how: 'How did it help the team or the company?',
      howPh: 'Line 2 was back up before the next shift.',
      date: 'Date: {d}, added automatically.',
      send: 'Send recognition 🔥',
      sending: 'Saving…',
      eClock: 'Enter your time clock number and wait for your name to appear.',
      eWho: 'Add at least one coworker.',
      eCat: 'Choose a category.',
      eWhat: 'Add a few words about what they did.',
      eHow: 'Say how it helped.',
      eSave: "We couldn't save this. Nothing was sent, and your text is still here. Try again.",
      toast: "You just made someone's day! 🔥",
      toastSub: 'In the {q} raffle · {ref}',
    },
    es: {
      badge: '300 Grados: reconoce a un compañero',
      title: 'Reconoce a un compañero',
      sub: '300 Grados · rifa del {q}',
      close: 'Cerrar',
      clock: 'Tu número de reloj checador',
      clockHelp: 'Está impreso en tu tarjeta de reloj checador.',
      checking: 'Verificando…',
      as: '✓ Enviando como {name}',
      unknown: 'Ese número no fue reconocido. Revisa tu tarjeta o consulta con tu supervisor.',
      noCheck: 'No pudimos verificar ese número en este momento. Inténtalo de nuevo.',
      who: '¿A quién reconoces?',
      whoHelp: 'Agrega a cada persona. Cada persona que nombres recibe su propio boleto para la rifa.',
      whoPh: 'Nombre e inicial del apellido',
      add: 'Agregar',
      remove: 'Quitar a {name}',
      cat: 'Categoría',
      what: '¿Qué hizo?',
      whatPh: 'Se quedó tarde para ayudar a destrabar la línea 2.',
      how: '¿Cómo ayudó al equipo o a la empresa?',
      howPh: 'La línea 2 volvió a funcionar antes del siguiente turno.',
      date: 'Fecha: {d}, se agrega automáticamente.',
      send: 'Enviar reconocimiento 🔥',
      sending: 'Guardando…',
      eClock: 'Ingresa tu número de reloj checador y espera a que aparezca tu nombre.',
      eWho: 'Agrega al menos a un compañero.',
      eCat: 'Elige una categoría.',
      eWhat: 'Escribe unas palabras sobre lo que hizo.',
      eHow: 'Di cómo ayudó.',
      eSave: 'No pudimos guardarlo. No se envió nada y tu texto sigue aquí. Inténtalo de nuevo.',
      toast: '¡Acabas de alegrarle el día a alguien! 🔥',
      toastSub: 'En la rifa del {q} · {ref}',
    },
  };

  const store = () => window.PortalStorage || { get() { return null; } };
  const lang = () => (store().get('portalLang') === 'es' ? 'es' : 'en');
  const t = (key, vars) => {
    let s = (T[lang()] && T[lang()][key]) || T.en[key];
    if (vars) for (const k of Object.keys(vars)) s = s.replace('{' + k + '}', vars[k]);
    return s;
  };

  /** Plant time: a nomination at 11pm on 31 March belongs to Q1 in San Antonio. */
  function plantNow() {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago', year: 'numeric', month: 'numeric', day: 'numeric',
    }).formatToParts(new Date());
    const get = type => Number(parts.find(p => p.type === type).value);
    return { y: get('year'), m: get('month'), d: get('day') };
  }
  function quarterLabel() {
    const n = plantNow();
    return 'Q' + (Math.floor((n.m - 1) / 3) + 1) + ' ' + n.y;
  }
  function todayLabel() {
    const n = plantNow();
    return new Date(n.y, n.m - 1, n.d).toLocaleDateString(lang() === 'es' ? 'es-MX' : 'en-US',
      { month: 'long', day: 'numeric', year: 'numeric' });
  }

  // ── Markup ─────────────────────────────────────────────────

  const FLAME_PATH = 'M20 2C23 11 33 17 34 31C35 44 28 53 20 53C11 53 5 45 6 33C7 25 11 21 13 14C15 20 17 22 19 23C18 15 18 8 20 2Z';
  const FLAME_MID  = 'M20 16C22 23 29 27 29 37C29 46 25 51 20 51C15 51 11 46 11 39C11 33 14 30 16 26C17 30 18 31 19.5 32C19 26 19 21 20 16Z';
  const FLAME_CORE = 'M20 30C21.5 35 25 37 25 42C25 47 22.5 50 20 50C17.5 50 15 47 15 43C15 39 18 36 20 30Z';
  let gradId = 0;
  const gid = () => 'rcg-g' + (++gradId);

  // The three flame shapes, sharing gradient ids made by the caller. Each
  // sways on its own cycle in recognition.css.
  function flamePaths(a, b) {
    return '<path class="rcg-o" fill="url(#' + a + ')" d="' + FLAME_PATH + '"/>' +
      '<path class="rcg-x" fill="#FFD36B" d="' + FLAME_PATH + '"/>' +
      '<path class="rcg-m" fill="url(#' + b + ')" d="' + FLAME_MID + '"/>' +
      '<path class="rcg-c" fill="#FFF1C2" d="' + FLAME_CORE + '"/>';
  }
  function flameDefs(a, b) {
    return '<linearGradient id="' + a + '" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#E8341C"/><stop offset="1" stop-color="#FF7A1A"/></linearGradient>' +
      '<linearGradient id="' + b + '" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#FF8A1F"/><stop offset="1" stop-color="#FFB43C"/></linearGradient>';
  }

  /** The small flame in the panel header. */
  function flameSVG(width) {
    const a = gid(), b = gid();
    return '<svg class="rcg-flame" width="' + width + '" height="' + Math.round(width * 1.4) + '" viewBox="0 0 40 56" aria-hidden="true" focusable="false">' +
      '<defs>' + flameDefs(a, b) + '</defs>' + flamePaths(a, b) + '</svg>';
  }

  /**
   * The badge: a dark molten medallion. Lava rim with drips that stretch and
   * let a drop fall now and then, faint cracks that glow, the flame above a
   * glowing 300°, smoke curling off the top and a few sparks.
   *
   * Drawn in a 100 × 112 box: the disc is r=40 at (50, 48), and the extra
   * height at the bottom is room for the drips. Every moving part animates
   * transform or opacity only.
   */
  function medallionSVG() {
    const disc = gid(), lava = gid(), txt = gid(), a = gid(), b = gid();
    // [x, y where it leaves the rim, length]
    const drips = [[20, 72, 9], [31, 80, 13], [47, 86, 17], [63, 84, 11], [78, 74, 8]];
    const sparks = [[12, 30, 1.2, 0], [89, 22, 1, .6], [91, 52, 1.1, 1.3], [8, 60, .9, 1.9], [72, 6, 1, 2.4], [26, 8, .8, .9]];
    return '<svg class="rcg-medal" viewBox="0 0 100 112" aria-hidden="true" focusable="false">' +
      '<defs>' +
        '<radialGradient id="' + disc + '" cx=".5" cy=".38" r=".62"><stop offset="0" stop-color="#4A3340"/><stop offset=".6" stop-color="#261D2C"/><stop offset="1" stop-color="#15121C"/></radialGradient>' +
        '<linearGradient id="' + lava + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFC23C"/><stop offset=".45" stop-color="#FF7A1A"/><stop offset="1" stop-color="#D9360F"/></linearGradient>' +
        '<linearGradient id="' + txt + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFF3C4"/><stop offset=".5" stop-color="#FFC23C"/><stop offset="1" stop-color="#FF8A1F"/></linearGradient>' +
        flameDefs(a, b) +
      '</defs>' +
      '<g class="rcg-smoke" fill="none" stroke="#C9C3CC" stroke-width="2.4" stroke-linecap="round">' +
        '<path class="rcg-s1" d="M43 12C39 7 47 3 43 -4"/><path class="rcg-s2" d="M58 11C62 5 54 1 58 -6"/></g>' +
      '<circle cx="50" cy="48" r="40" fill="url(#' + disc + ')"/>' +
      '<path class="rcg-crack" fill="none" stroke="#FF7A1A" stroke-width="1" stroke-linecap="round" d="M13 40l7 3l3 -4M86 34l-6 4l2 5M17 58l5 -1M83 58l-5 -2l-2 4"/>' +
      drips.map(([x, y, len], i) =>
        '<path class="rcg-drip" style="--d:' + (i * 0.55) + 's" fill="url(#' + lava + ')" d="M' + (x - 3.2) + ' ' + y +
        'L' + (x + 3.2) + ' ' + y + 'L' + (x + 1.9) + ' ' + (y + len) + 'A2.6 2.6 0 1 1 ' + (x - 1.9) + ' ' + (y + len) + 'Z"/>').join('') +
      '<circle class="rcg-drop" cx="47" cy="106" r="1.9" fill="#FF8A1F"/>' +
      '<circle class="rcg-drop rcg-drop2" cx="31" cy="97" r="1.6" fill="#FF8A1F"/>' +
      '<circle cx="50" cy="48" r="40" fill="none" stroke="url(#' + lava + ')" stroke-width="6"/>' +
      // Molten lumps on the rim, so it reads as poured rather than drawn.
      [[24, 20, 4], [70, 13, 3.4], [89, 40, 3], [12, 54, 3.2], [83, 70, 2.8]].map(([x, y, r]) =>
        '<circle cx="' + x + '" cy="' + y + '" r="' + r + '" fill="url(#' + lava + ')"/>').join('') +
      '<circle class="rcg-rimx" cx="50" cy="48" r="40" fill="none" stroke="#FFE7A3" stroke-width="6"/>' +
      '<path d="M20 25A37 37 0 0 1 62 11" fill="none" stroke="#FFE7A3" stroke-width="1.3" stroke-linecap="round" opacity=".8"/>' +
      // Two groups: the outer places the flame, the inner is free for the
      // celebration's CSS transform, which would otherwise replace the placement.
      '<g transform="translate(33 8) scale(.85)"><g class="rcg-flame">' + flamePaths(a, b) + '</g></g>' +
      '<text x="50" y="77" text-anchor="middle" font-family="Figtree, system-ui, sans-serif" font-size="19" font-weight="800" fill="none" stroke="#FF7A1A" stroke-width="3.2" opacity=".35">300°</text>' +
      '<text x="50" y="77" text-anchor="middle" font-family="Figtree, system-ui, sans-serif" font-size="19" font-weight="800" fill="url(#' + txt + ')">300°</text>' +
      sparks.map(([x, y, r, d]) => '<circle class="rcg-spark" style="--d:' + d + 's" cx="' + x + '" cy="' + y + '" r="' + r + '" fill="#FFC23C"/>').join('') +
    '</svg>';
  }

  const root = document.createElement('div');
  root.className = 'rcg-root';
  root.innerHTML =
    '<button type="button" class="rcg-badge" id="rcg-badge" aria-haspopup="dialog" aria-controls="rcg-panel">' +
      '<span class="rcg-glow"></span>' + medallionSVG() +
      '<span class="rcg-ring"></span>' +
      [-34, -20, -8, 6, 18, 30, 40].map((x, i) => '<span class="rcg-ember" style="--x:' + x + 'px;--d:' + (i * 0.07) + 's"></span>').join('') +
    '</button>' +
    '<div class="rcg-toast" id="rcg-toast" role="status" aria-live="polite"></div>' +
    '<div class="rcg-scrim" id="rcg-scrim"></div>' +
    '<div class="rcg-panel" id="rcg-panel" role="dialog" aria-modal="true" aria-labelledby="rcg-title">' +
      '<div class="rcg-head">' + flameSVG(22) +
        '<div><h2 class="rcg-title" id="rcg-title"></h2><span class="rcg-sub" id="rcg-sub"></span></div>' +
        '<button type="button" class="rcg-close" id="rcg-close">×</button></div>' +
      '<form class="rcg-form" id="rcg-form" novalidate>' +
        '<div><label class="rcg-label" for="rcg-clock" data-t="clock"></label>' +
          '<input type="text" id="rcg-clock" inputmode="numeric" autocomplete="off" maxlength="10" aria-describedby="rcg-clock-help rcg-id">' +
          '<div class="rcg-help" id="rcg-clock-help" data-t="clockHelp"></div>' +
          '<div class="rcg-id" id="rcg-id" aria-live="polite"></div></div>' +
        '<div><label class="rcg-label" for="rcg-name" data-t="who"></label>' +
          '<div class="rcg-add"><input type="text" id="rcg-name" maxlength="80" autocomplete="off" aria-describedby="rcg-who-help" data-tp="whoPh">' +
          '<button type="button" id="rcg-add" data-t="add"></button></div>' +
          '<div class="rcg-help" id="rcg-who-help" data-t="whoHelp"></div>' +
          '<ul class="rcg-chips" id="rcg-chips"></ul></div>' +
        '<fieldset class="rcg-cats"><legend class="rcg-label" data-t="cat"></legend>' +
          CATEGORIES.map((c, i) => '<label class="rcg-cat"><input type="radio" name="rcg-cat" value="' + c.value + '" id="rcg-cat-' + i + '"><span data-cat="' + i + '"></span></label>').join('') +
        '</fieldset>' +
        '<div><label class="rcg-label" for="rcg-what" data-t="what"></label>' +
          '<textarea id="rcg-what" maxlength="1000" data-tp="whatPh"></textarea></div>' +
        '<div><label class="rcg-label" for="rcg-how" data-t="how"></label>' +
          '<input type="text" id="rcg-how" maxlength="300" data-tp="howPh"></div>' +
        '<div class="rcg-meta" id="rcg-date"></div>' +
        '<p class="rcg-error" id="rcg-error" role="alert"></p>' +
        '<button type="submit" class="rcg-send" id="rcg-send"></button>' +
      '</form>' +
    '</div>';
  document.body.appendChild(root);

  const $ = id => document.getElementById(id);
  const badge = $('rcg-badge'), panel = $('rcg-panel'), form = $('rcg-form');
  const clockInput = $('rcg-clock'), idLine = $('rcg-id'), nameInput = $('rcg-name');
  const chips = $('rcg-chips'), errorLine = $('rcg-error'), sendBtn = $('rcg-send'), toast = $('rcg-toast');

  let nominees = [];
  let identity = null;           // { clockNumber, displayName }
  let busy = false;
  let returnFocusTo = null;

  function paintText() {
    root.querySelectorAll('[data-t]').forEach(el => { el.textContent = t(el.getAttribute('data-t')); });
    root.querySelectorAll('[data-tp]').forEach(el => { el.placeholder = t(el.getAttribute('data-tp')); });
    root.querySelectorAll('[data-cat]').forEach(el => { el.textContent = CATEGORIES[+el.getAttribute('data-cat')][lang()]; });
    badge.setAttribute('aria-label', t('badge'));
    $('rcg-close').setAttribute('aria-label', t('close'));
    $('rcg-title').textContent = t('title');
    $('rcg-sub').textContent = t('sub', { q: quarterLabel() });
    $('rcg-date').textContent = t('date', { d: todayLabel() });
    if (!busy) sendBtn.textContent = t('send');
    if (identity) idLine.textContent = t('as', { name: identity.displayName });
    renderChips();
  }

  function renderChips() {
    chips.textContent = '';
    nominees.forEach((name, i) => {
      const li = document.createElement('li');
      li.appendChild(document.createTextNode(name));
      const x = document.createElement('button');
      x.type = 'button';
      x.textContent = '×';
      x.setAttribute('aria-label', t('remove', { name: name }));
      x.addEventListener('click', () => { nominees.splice(i, 1); renderChips(); nameInput.focus(); });
      li.appendChild(x);
      chips.appendChild(li);
    });
  }

  function addNominee() {
    const name = nameInput.value.replace(/\s+/g, ' ').trim();
    if (!name) return false;
    const dup = nominees.some(n => n.toLowerCase() === name.toLowerCase());
    if (!dup && nominees.length < MAX_NOMINEES) nominees.push(name);
    nameInput.value = '';
    renderChips();
    return true;
  }

  // ── Open / close ───────────────────────────────────────────

  function isOpen() { return root.classList.contains('rcg-open'); }

  function open() {
    if (isOpen()) return;
    returnFocusTo = document.activeElement;
    paintText();
    root.classList.add('rcg-open');
    resetIdle();
    setTimeout(() => (identity ? nameInput : clockInput).focus({ preventScroll: true }), 60);
  }

  function close() {
    if (!isOpen()) return;
    root.classList.remove('rcg-open');
    const back = returnFocusTo && document.contains(returnFocusTo) ? returnFocusTo : badge;
    back.focus({ preventScroll: true });
  }

  badge.addEventListener('click', open);
  $('rcg-close').addEventListener('click', close);
  $('rcg-scrim').addEventListener('click', close);
  document.addEventListener('keydown', e => {
    if (!isOpen()) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key === 'Tab') {
      // Keep focus inside the dialog while it is open.
      const f = [...panel.querySelectorAll('button, input, textarea')].filter(el => !el.disabled);
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

  // A QR poster or a link can open the form directly: page.html#recognize
  function openFromHash() { if (location.hash === '#recognize') open(); }
  window.addEventListener('hashchange', openFromHash);

  // ── Who is submitting ──────────────────────────────────────
  // The same roster check time off uses. Only the newest answer may paint.

  let checkToken = 0;
  let debounce = null;

  function setId(cls, text) {
    idLine.className = 'rcg-id' + (cls ? ' ' + cls : '');
    idLine.textContent = text || '';
  }

  async function checkClock(value) {
    const clockNumber = value.trim();
    identity = null;
    if (!/^\d{1,10}$/.test(clockNumber)) { setId(null, ''); return; }
    const token = ++checkToken;
    setId(null, t('checking'));
    const res = await window.PortalForm.lookupGatedJSON('validate', { clockNumber: clockNumber });
    if (token !== checkToken) return;
    if (res.cancelled) { setId(null, ''); return; }
    if (!res.ok) { setId('rcg-bad', res.message || t('noCheck')); return; }
    if (res.data && res.data.found) {
      identity = { clockNumber: clockNumber, displayName: String(res.data.displayName || clockNumber) };
      setId('rcg-good', t('as', { name: identity.displayName }));
    } else {
      setId('rcg-bad', t('unknown'));
    }
  }

  clockInput.addEventListener('input', () => {
    const cleaned = clockInput.value.replace(/\D/g, '');
    if (cleaned !== clockInput.value) clockInput.value = cleaned;
    identity = null;
    checkToken++;
    setId(null, '');
    clearTimeout(debounce);
    if (cleaned.length >= MIN_AUTO_LENGTH) debounce = setTimeout(() => checkClock(cleaned), 500);
  });
  clockInput.addEventListener('blur', () => {
    clearTimeout(debounce);
    if (clockInput.value.trim() && !identity) checkClock(clockInput.value);
  });

  // ── Names ──────────────────────────────────────────────────

  $('rcg-add').addEventListener('click', () => { addNominee(); nameInput.focus(); });
  nameInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addNominee(); }
  });

  // ── Submit ─────────────────────────────────────────────────

  function selectedCategory() {
    const r = form.querySelector('input[name="rcg-cat"]:checked');
    return r ? r.value : '';
  }

  function fail(key, focusEl) {
    errorLine.textContent = t(key);
    if (focusEl) focusEl.focus();
    return false;
  }

  function validate() {
    addNominee();               // a name typed but not added still counts
    if (!identity) return fail('eClock', clockInput);
    if (!nominees.length) return fail('eWho', nameInput);
    if (!selectedCategory()) return fail('eCat', form.querySelector('input[name="rcg-cat"]'));
    if ($('rcg-what').value.trim().length < 10) return fail('eWhat', $('rcg-what'));
    if ($('rcg-how').value.trim().length < 5) return fail('eHow', $('rcg-how'));
    errorLine.textContent = '';
    return true;
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (busy || !validate()) return;

    busy = true;
    sendBtn.disabled = true;
    sendBtn.textContent = t('sending');

    const refId = window.PortalForm.fallbackRefId('REC');
    const result = await window.PortalForm.submitJSON('recognition', {
      referenceId: refId,
      clockNumber: identity.clockNumber,
      nominees:    nominees.map(name => ({ name: name })),
      category:    selectedCategory(),
      description: $('rcg-what').value.trim(),
      benefit:     $('rcg-how').value.trim(),
      lang:        lang(),
    });

    busy = false;
    sendBtn.disabled = false;
    sendBtn.textContent = t('send');

    if (result.cancelled) return;
    if (!result.ok) {
      // Everything stays on screen, and nothing celebrates.
      // A 400 carries the proxy's English text, so known codes get the page's
      // own bilingual wording. Offline and rate-limit messages from
      // form-utils.js are already in the right language.
      if (result.error === 'unknown_clock_number') errorLine.textContent = t('unknown');
      else if (result.error) errorLine.textContent = t('eSave');
      else errorLine.textContent = result.message || t('eSave');
      return;
    }

    window.PortalForm.clearRefId('REC');
    const ref = result.referenceId || refId;
    clearForm();
    close();
    celebrate(ref);
  });

  function clearForm() {
    form.reset();
    nominees = [];
    identity = null;
    checkToken++;
    setId(null, '');
    errorLine.textContent = '';
    renderChips();
  }

  // ── The moment ─────────────────────────────────────────────

  let celebrateTimer = null, toastTimer = null;

  function celebrate(ref) {
    badge.classList.remove('rcg-celebrate');
    void badge.offsetWidth;                      // restart the animation
    badge.classList.add('rcg-celebrate');
    toast.textContent = t('toast');
    const small = document.createElement('small');
    small.textContent = t('toastSub', { q: quarterLabel(), ref: ref });
    toast.appendChild(small);
    toast.classList.add('rcg-on');
    clearTimeout(celebrateTimer);
    clearTimeout(toastTimer);
    celebrateTimer = setTimeout(() => badge.classList.remove('rcg-celebrate'), 4500);
    toastTimer = setTimeout(() => toast.classList.remove('rcg-on'), 6500);
  }

  // ── Shared kiosk: forget the person after five idle minutes ──

  let idleTimer = null;
  function resetIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { clearForm(); close(); }, IDLE_MS);
  }
  panel.addEventListener('input', resetIdle);
  panel.addEventListener('click', resetIdle);

  // ── Staying out of the way ─────────────────────────────────

  const phone = window.matchMedia('(max-width: 600px)');
  let submitInView = false;

  function updateAway() {
    const announce = document.getElementById('announce');
    const announcing = !!announce && !announce.hidden;
    badge.classList.toggle('rcg-away', announcing || (phone.matches && submitInView));
    const banner = document.getElementById('pwa-install-banner');
    badge.classList.toggle('rcg-lift', !!banner && banner.classList.contains('banner-visible'));
  }

  // On a phone the orb sits in the bottom-right corner, which is exactly where
  // a form's full-width Submit button ends up. It steps aside while one shows.
  const submit = document.getElementById('submit-btn');
  if (submit && 'IntersectionObserver' in window) {
    const io = new window.IntersectionObserver(entries => {
      submitInView = entries.some(en => en.isIntersecting);
      updateAway();
    });
    io.observe(submit);
  }
  ['announce', 'pwa-install-banner'].forEach(id => {
    const el = document.getElementById(id);
    if (el) new MutationObserver(updateAway).observe(el, { attributes: true, attributeFilter: ['hidden', 'class'] });
  });
  if (phone.addEventListener) phone.addEventListener('change', updateAway);
  updateAway();

  document.addEventListener('portal:langchange', paintText);
  paintText();
  openFromHash();

  window.Recognition300 = { open: open, close: close, celebrate: celebrate };
})();
