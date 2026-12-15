// UI: hash router + three views (home, deck editor, study session).
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const app = $('#app');
let viewCleanup = null;

// ---------- shared helpers ----------
const RANK_LABEL = r => r ? r.charAt(0).toUpperCase() + r.slice(1) : '';

/** Scientific name with iNat-style formatting (italic at genus and below). */
function sciHtml(t) {
  const lvl = t.rankLevel ?? t.rank_level ?? 10;
  const name = lvl <= 20 ? `<i>${esc(t.name)}</i>` : esc(t.name);
  return t.rank && t.rank !== 'species' ? `${RANK_LABEL(t.rank)} ${name}` : name;
}

function nameHtml(t) {
  const common = t.commonName ?? t.preferred_common_name;
  return common
    ? `<span class="common">${esc(common)}</span> <span class="sci">${sciHtml(t)}</span>`
    : `<span class="sci only">${sciHtml(t)}</span>`;
}

/** Make sure deck taxa are cached, with ancestry (older caches lack it). Returns how many were fetched. */
async function ensureTaxa(ids, opts) {
  const missing = ids.filter(id => { const t = Store.getTaxon(id); return !t || !t.ancestors; });
  if (missing.length) Store.putTaxa(await INat.fetchTaxa(missing, opts));
  return missing.length;
}

/** Returns { added, conflicts } (conflicts: taxa already in the deck with different filters). */
async function addTaxaToDeck(deckId, ids, filters = null) {
  await ensureTaxa(ids);
  return Store.addCards(deckId, ids, filters);
}

// Names of taxa that aren't cards (an observation's species under a genus card, say), used to
// accept more-specific typed answers. Kept in the local cache, not the synced data.
const NameCache = {
  get: id => Store.getTaxon(id) || Store.getCache('tn.' + id),
  async ensure(ids) {
    const miss = ids.filter(id => !NameCache.get(id));
    if (!miss.length) return;
    for (const t of await INat.fetchTaxa(miss, { priority: false })) {
      Store.setCache('tn.' + t.id, { id: t.id, name: t.name, commonName: t.commonName, names: t.names, sciNames: t.sciNames });
    }
  },
};

const labelOf = t => t.commonName || t.name;

/**
 * The Cornell Lab's All About Birds page for a bird species, or null. Its URLs use the English name
 * ("Cooper's Hawk" → guide/Coopers_Hawk). It covers mainly North American birds, so for others
 * the page may not exist.
 */
function allAboutBirdsUrl(t) {
  if (t.iconic !== 'Aves' || t.rank !== 'species') return null;
  const en = t.enName || (Store.getSettings().locale === 'en' ? t.commonName : null);
  if (!en) return null;
  return 'https://www.allaboutbirds.org/guide/' + encodeURIComponent(en.replace(/['’]/g, '').trim().replace(/\s+/g, '_'));
}
const groupOf = t => ({
  id: t.id, names: t.names || [t.name, t.commonName], sciNames: t.sciNames || [t.name], label: labelOf(t),
});

/** Taxa more specific than the card that a photo's observation belongs to (e.g. its species, then subspecies). */
const specificIds = (taxon, photo) =>
  photo.taxon && photo.taxon.id !== taxon.id ? [...(photo.between || []), photo.taxon.id] : [];

/**
 * Input for Match.check: the card's taxon plus more-specific, excluded and broader taxa.
 * With several photos, a more specific answer only counts if it fits all of them.
 */
function answerGroups(taxon, photos, excluded, extraNames = []) {
  photos = [].concat(photos);
  const shared = specificIds(taxon, photos[0]).filter(id => photos.every(p => specificIds(taxon, p).includes(id)));
  const specific = [];
  for (const id of shared) {
    const own = photos.map(p => p.taxon).find(t => t && t.id === id);
    const t = NameCache.get(id) || own;
    if (t) specific.push(groupOf(t));
  }
  const card = groupOf(taxon);
  if (extraNames.length) card.names = [...card.names, ...extraNames]; // names the user chose to accept
  const groups = {
    card,
    specific,
    excluded: excluded.map(id => Store.getTaxon(id)).filter(Boolean).map(groupOf),
    broader: (taxon.ancestors || []).map(groupOf),
  };
  // Every other taxon we have names for (cards in any deck), so a typo-tolerant match can't
  // accept the name of a different taxon. lookupOthers adds ones from iNat when it matters.
  const known = new Set([taxon.id, ...specific.map(g => g.id), ...groups.excluded.map(g => g.id),
    ...groups.broader.map(g => g.id)]);
  groups.others = Store.allTaxa().filter(t => !known.has(t.id)).map(groupOf);
  groups.known = known;
  return groups;
}

/**
 * Taxa on iNat with a name like the typed answer, as extra `others` for Match.check. Used when an
 * answer was only accepted thanks to typo tolerance, to make sure it isn't some other taxon's name.
 */
async function lookupOthers(text, groups) {
  const res = await INat.autocompleteTaxa(text);
  return res.filter(r => !groups.known.has(r.id)).map(r => ({
    id: r.id, label: r.preferred_common_name || r.name,
    names: [r.name, r.preferred_common_name, r.matched_term].filter(Boolean), sciNames: [r.name],
  }));
}

/**
 * Photo-filter editor (place, annotations, months, dates), used for deck defaults, per-card
 * filters and the "add taxa" filters. Calls onChange(cleanFilters) on every edit.
 *   taxon: restrict annotation choices to ones that apply to it (null → all)
 *   deckFilters: when editing a card, the deck's filters (enables the "ignore deck …" options)
 */
function filterEditor(el, initial, { taxon = null, deckFilters = undefined, onChange = () => {} } = {}) {
  const f = JSON.parse(JSON.stringify(Filters.clean(initial) || {}));
  f.annos = f.annos || [];
  const deckF = deckFilters === undefined ? null : (Filters.clean(deckFilters) || {});
  const forCard = deckFilters !== undefined;
  const monthOpts = sel => `<option value="">Any</option>` +
    Filters.MONTHS.map((m, i) => `<option value="${i + 1}" ${sel === i + 1 ? 'selected' : ''}>${m}</option>`).join('');
  const deckOther = deckF && Filters.parts(Object.assign({}, deckF, { place: null }));

  el.innerHTML = `
    <div class="fe">
      <div class="fe-row"><span class="fe-lbl">Place</span>
        <div class="fe-ctl"><div class="ac"><input data-f="place" placeholder="${forCard && deckF.place ? `Deck: ${esc(deckF.place.name)}. Type to use another place` : 'Anywhere. Type to choose a place'}" autocomplete="off"></div>
        <span class="chosen" data-f="placeSel"></span>
        ${forCard && deckF.place ? `<label class="small"><input type="checkbox" data-f="noDeckPlace" ${f.noDeckPlace ? 'checked' : ''}> Ignore the deck's place (${esc(deckF.place.name)})</label>` : ''}</div></div>
      <div class="fe-row"><span class="fe-lbl">Annotations</span>
        <div class="fe-ctl"><div data-f="annos"></div>
        <button type="button" class="small" data-act="addAnno">+ Add annotation</button></div></div>
      <div class="fe-row"><span class="fe-lbl">Months</span>
        <div class="fe-ctl row tight"><select data-f="mfrom">${monthOpts(f.months && f.months.from)}</select> to
          <select data-f="mto">${monthOpts(f.months && f.months.to)}</select></div></div>
      <div class="fe-row"><span class="fe-lbl">Dates</span>
        <div class="fe-ctl row tight"><input type="date" data-f="d1" value="${esc(f.d1 || '')}"> to
          <input type="date" data-f="d2" value="${esc(f.d2 || '')}"></div></div>
      ${forCard && deckOther.length ? `<label class="small"><input type="checkbox" data-f="noDeckFilters" ${f.noDeckFilters ? 'checked' : ''}>
        Ignore the deck's other filters (${esc(deckOther.join(' · '))})</label>` : ''}
      <p class="muted small">Tip: “is not” keeps observations nobody annotated, while “is” only keeps annotated ones, which can
        cut the number of photos a lot. For example, “Alive or Dead is not Dead” loses far fewer photos than “is Alive”.</p>
    </div>`;
  const q = s => el.querySelector(`[data-f="${s}"]`);
  const emit = () => onChange(Filters.clean(f));

  const showPlace = () => {
    const sel = q('placeSel');
    sel.innerHTML = f.place ? `${esc(f.place.name)} <button type="button" class="link" title="Clear">✕</button>` : '';
    if (f.place) sel.querySelector('button').onclick = () => { f.place = null; showPlace(); emit(); };
  };
  autocomplete(q('place'), {
    fetch: INat.autocompletePlaces, render: p => esc(p.display_name),
    onPick: p => { f.place = { id: p.id, name: p.display_name }; q('place').value = ''; showPlace(); emit(); },
  });
  showPlace();

  let termList = null;
  const ancestry = taxon ? [taxon.id, ...(taxon.ancestors || []).map(a => a.id)] : null;
  function renderAnnos() {
    const box = q('annos');
    const terms = termList ? Filters.applicable(termList, ancestry) : [];
    box.innerHTML = f.annos.map((a, i) => {
      const term = terms.find(t => t.id === a.term);
      const termOpts = terms.map(t => `<option value="${t.id}" ${t.id === a.term ? 'selected' : ''}>${esc(t.label)}</option>`).join('')
        || `<option value="${a.term}">${esc((a.label || '').split(': ')[0] || 'Annotation')}</option>`;
      const vals = term ? term.values : [{ id: a.value, label: (a.label || '').split(': ')[1] || a.value }];
      return `<div class="row tight fe-anno" data-i="${i}">
        <select data-a="term">${termOpts}</select>
        <select data-a="not"><option value="">is</option><option value="1" ${a.not ? 'selected' : ''}>is not</option></select>
        <select data-a="value">${vals.map(v => `<option value="${v.id}" ${v.id === a.value ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}</select>
        <button type="button" class="link" data-a="del" title="Remove">✕</button></div>`;
    }).join('');
  }
  const labelFor = (termId, valueId) => {
    const t = termList && termList.find(x => x.id === termId);
    const v = t && t.values.find(x => x.id === valueId);
    return t && v ? `${t.label}: ${v.label}` : '';
  };
  Filters.terms().then(list => { termList = list; if (el.isConnected) renderAnnos(); })
    .catch(() => { if (el.isConnected) q('annos').innerHTML = '<span class="muted small">Couldn’t load annotation types from iNaturalist.</span>'; });
  renderAnnos();

  el.querySelector('[data-act=addAnno]').onclick = () => {
    if (!termList) return;
    const terms = Filters.applicable(termList, ancestry);
    if (!terms.length) return;
    const t = terms[0], v = t.values[0];
    f.annos.push({ term: t.id, value: v.id, not: false, label: labelFor(t.id, v.id) });
    renderAnnos(); emit();
  };
  q('annos').addEventListener('change', e => {
    const row = e.target.closest('[data-i]');
    if (!row) return;
    const a = f.annos[+row.dataset.i];
    const k = e.target.dataset.a;
    if (k === 'term') {
      a.term = +e.target.value;
      const t = Filters.applicable(termList || [], ancestry).find(x => x.id === a.term);
      a.value = t ? t.values[0].id : a.value;
    } else if (k === 'value') a.value = +e.target.value;
    else if (k === 'not') a.not = !!e.target.value;
    a.label = labelFor(a.term, a.value) || a.label;
    renderAnnos(); emit();
  });
  q('annos').addEventListener('click', e => {
    if (e.target.dataset.a !== 'del') return;
    f.annos.splice(+e.target.closest('[data-i]').dataset.i, 1);
    renderAnnos(); emit();
  });

  const months = () => {
    const from = +q('mfrom').value || 0, to = +q('mto').value || 0;
    f.months = from || to ? { from: from || to, to: to || from } : null;
    emit();
  };
  q('mfrom').onchange = months;
  q('mto').onchange = months;
  q('d1').onchange = e => { f.d1 = e.target.value || null; emit(); };
  q('d2').onchange = e => { f.d2 = e.target.value || null; emit(); };
  if (q('noDeckPlace')) q('noDeckPlace').onchange = e => { f.noDeckPlace = e.target.checked; emit(); };
  if (q('noDeckFilters')) q('noDeckFilters').onchange = e => { f.noDeckFilters = e.target.checked; emit(); };

  return { get: () => Filters.clean(f) };
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/** Generic autocomplete dropdown attached to an input. */
function autocomplete(input, { fetch, render, onPick }) {
  const list = document.createElement('div');
  list.className = 'ac-list';
  list.hidden = true;
  input.parentNode.appendChild(list);
  let seq = 0, items = [];
  const run = debounce(async () => {
    const q = input.value.trim();
    const my = ++seq;
    if (q.length < 2) { list.hidden = true; return; }
    try {
      const res = await fetch(q);
      if (my !== seq) return;
      items = res;
      list.innerHTML = res.length
        ? res.map((r, i) => `<button type="button" class="ac-item" data-i="${i}">${render(r)}</button>`).join('')
        : '<div class="ac-empty">No matches</div>';
      list.hidden = false;
    } catch (e) {
      list.innerHTML = `<div class="ac-empty">${esc(e.message)}</div>`;
      list.hidden = false;
    }
  }, 350);
  input.addEventListener('input', run);
  input.addEventListener('keydown', e => { if (e.key === 'Escape') list.hidden = true; });
  list.addEventListener('click', e => {
    const b = e.target.closest('.ac-item');
    if (!b) return;
    list.hidden = true;
    onPick(items[+b.dataset.i]);
  });
  document.addEventListener('click', e => { if (!list.contains(e.target) && e.target !== input) list.hidden = true; });
}

const taxonAcRender = t => `
  ${t.default_photo ? `<img src="${esc(t.default_photo.square_url)}" alt="">` : '<span class="noimg"></span>'}
  <span>${nameHtml(t)}<small class="muted"> · ${(t.observations_count || 0).toLocaleString()} obs</small></span>`;

/** Cards whose lookalike data matters for "Similar together": not yet started, or started today. */
function similarCandidates(deckId) {
  const st = Scheduler.states(deckId);
  const today = FSRS.dayStart(Date.now());
  return Store.deckCards(deckId).filter(c => { const s = st.get(c.taxonId); return !s || s.firstTs >= today; });
}

// Lookalike data for "Similar together" decks is fetched in the background whenever something
// changes (cards added, moved or copied, synced in from another device, a deck switched to that
// order or given another place), so it's normally ready before you study. Studying never waits
// for it: a card without data is introduced on its own.
let lookalikeTimer = null, lookalikeBusy = false;
function prefetchLookalikes() {
  clearTimeout(lookalikeTimer);
  lookalikeTimer = setTimeout(async () => {
    if (lookalikeBusy) { prefetchLookalikes(); return; }
    if (navigator.onLine === false) return;
    lookalikeBusy = true;
    try {
      for (const d of Store.listDecks()) {
        if (d.order !== 'similar') continue;
        const todo = Similar.missing(d.id, similarCandidates(d.id));
        if (todo.length) await Similar.ensure(d.id, todo).catch(() => {});
      }
    } finally { lookalikeBusy = false; }
  }, 2000);
}
Store.onChange(prefetchLookalikes);
window.addEventListener('online', prefetchLookalikes);
prefetchLookalikes();

/** Card filters that drop both the card's own and the deck's filters. */
const NO_FILTERS = { noDeckPlace: true, noDeckFilters: true };

// ---------- undo toast ----------
// Destructive actions happen at once and show "… · Undo" for a few seconds (Ctrl+Z works too).
// Undo functions restore the data; then the current view redraws itself via refreshView.
let refreshView = () => {};
let toastUndo = null, toastTimer = null;
function hideToast() {
  const el = document.getElementById('toast');
  if (el) el.hidden = true;
  toastUndo = null;
  clearTimeout(toastTimer);
}
function toast(msg, undo = null) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button data-act="undo">Undo</button>' : ''}
    <button class="link" data-act="dismiss" aria-label="Dismiss">✕</button>`;
  el.hidden = false;
  toastUndo = undo;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 8000);
  el.querySelector('[data-act=dismiss]').onclick = hideToast;
  if (undo) el.querySelector('[data-act=undo]').onclick = runUndo;
}
function runUndo() {
  const undo = toastUndo;
  hideToast();
  if (!undo) return;
  undo();
  refreshView();
  toast('Undone.');
}
document.addEventListener('keydown', e => {
  if (!toastUndo || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z' || e.shiftKey) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return; // leave text undo alone
  e.preventDefault();
  runUndo();
});
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---------- router ----------
function route() {
  if (viewCleanup) { viewCleanup(); viewCleanup = null; }
  refreshView = () => {};
  const parts = (location.hash.slice(1) || '/').split('/').filter(Boolean);
  window.scrollTo(0, 0);
  if (parts[0] === 'deck' && parts[1]) return viewDeck(parts[1]);
  if (parts[0] === 'study' && parts[1]) return viewStudy(parts[1].split(','));
  if (parts[0] === 'flagged') return viewFlagged(parts[1] || null);
  viewHome();
}
window.addEventListener('hashchange', route);

// =====================================================================
// HOME
// =====================================================================
function viewHome() {
  const decks = Store.listDecks();
  const sums = new Map(decks.map(d => [d.id, Scheduler.summary(d.id)]));
  // Decks ticked for studying together (remembered on this device only).
  const sel = new Set((Store.getCache('homeSel') || []).filter(id => sums.has(id)));
  const flaggedN = decks.reduce((n, d) => n + Store.deckCards(d.id).filter(c => c.flagged).length, 0);
  const rows = decks.map(d => {
    const s = sums.get(d.id);
    const n = s.due.length + s.newLeft;
    return `<tr>
      <td class="sel"><input type="checkbox" data-sel="${d.id}" ${sel.has(d.id) ? 'checked' : ''} aria-label="Select ${esc(d.name)}"></td>
      <td><a href="#/deck/${d.id}">${esc(d.name)}</a></td>
      <td class="num due">${s.due.length}</td><td class="num new">${s.newLeft}</td><td class="num">${s.total}</td>
      <td class="right nowrap">${n ? `<a class="button primary" href="#/study/${d.id}">Study</a>` : '<span class="muted">Done</span>'}
        <button class="small" data-dup="${d.id}" title="Copy this deck's settings and cards into a new deck (without review history)">Duplicate</button>
        <button class="small" data-delete="${d.id}" title="Delete this deck">Delete</button></td>
    </tr>`;
  }).join('');

  app.innerHTML = `
    <header class="top"><h1>iNat Spaced Repetition</h1>
      <p class="muted">Learn to identify taxa from a fresh iNaturalist photo every review.</p></header>
    <section class="panel">
      <h2>Decks</h2>
      ${decks.length ? `<table class="list"><thead><tr><th class="sel"><input type="checkbox" id="selAll" title="Select all" aria-label="Select all decks"></th>
        <th>Deck</th><th class="num">Due</th><th class="num">New</th><th class="num">Cards</th><th></th></tr></thead><tbody>${rows}</tbody></table>
        <div class="row"><button id="studySel" class="primary" disabled>Study selected</button>
          <span class="muted small" id="selInfo">Tick decks to study them together in one session.</span></div>`
        : '<p class="muted">No decks yet. Create one to get started.</p>'}
      ${flaggedN ? `<p><a href="#/flagged">⚑ Flagged cards (${flaggedN})</a></p>` : ''}
      <form id="newDeck" class="row">
        <input name="name" placeholder="New deck name, e.g. “Bay Area oaks”" required>
        <button class="primary">Create deck</button>
      </form>
    </section>
    <section class="panel" id="syncPanel">${syncPanelHtml()}</section>
    <section class="panel" id="schedPanel">${schedPanelHtml()}</section>
    <section class="panel">
      <h2>Data &amp; settings</h2>
      <p class="muted">Decks and review history are stored in this browser. Export to back up or to move to another
        device. Importing <em>merges</em> with what's here, so it never loses reviews from either side.</p>
      <div class="row">
        <button id="export">Export…</button>
        <label class="button">Import / merge…<input type="file" id="import" accept=".json,application/json" hidden></label>
        <span id="dataMsg" class="muted"></span>
      </div>
      ${storageUsageHtml()}
      <div class="row">
        <label>Common-name language
          <input id="locale" size="5" value="${esc(Store.getSettings().locale)}" title="iNaturalist locale code, e.g. en, es, fr, de"></label>
        <span class="muted small">Applies to taxa added from now on.</span>
      </div>
    </section>
    <footer class="muted small">Photos come from research-grade iNaturalist observations licensed CC0, CC BY, or CC BY-NC, credited on every card.</footer>`;

  function updateSel() {
    const btn = $('#studySel');
    if (!btn) return;
    const ids = decks.map(d => d.id).filter(id => sel.has(id));
    const due = ids.reduce((n, id) => n + sums.get(id).due.length, 0);
    const fresh = ids.reduce((n, id) => n + sums.get(id).newLeft, 0);
    btn.disabled = !ids.length || !(due + fresh);
    btn.textContent = ids.length ? `Study ${ids.length} deck${ids.length > 1 ? 's' : ''} (${due} due, ${fresh} new)` : 'Study selected';
    $('#selAll').checked = ids.length === decks.length;
    $('#selAll').indeterminate = ids.length > 0 && ids.length < decks.length;
    Store.setCache('homeSel', ids);
  }
  app.querySelectorAll('[data-sel]').forEach(c => c.onchange = () => {
    if (c.checked) sel.add(c.dataset.sel); else sel.delete(c.dataset.sel);
    updateSel();
  });
  if ($('#selAll')) $('#selAll').onchange = e => {
    for (const d of decks) { if (e.target.checked) sel.add(d.id); else sel.delete(d.id); }
    app.querySelectorAll('[data-sel]').forEach(c => { c.checked = e.target.checked; });
    updateSel();
  };
  if ($('#studySel')) $('#studySel').onclick = () => {
    location.hash = `#/study/${decks.map(d => d.id).filter(id => sel.has(id)).join(',')}`;
  };
  updateSel();

  refreshView = viewHome;
  app.querySelectorAll('[data-delete]').forEach(b => b.onclick = () => {
    const d = Store.getDeck(b.dataset.delete);
    if (!d) return;
    const n = Store.deckCards(d.id).length;
    Store.deleteDeck(d.id);
    viewHome();
    toast(`Deleted the deck “${d.name}” (${plural(n, 'card')}).`, () => Store.updateDeck(d.id, { deleted: false }));
  });
  app.querySelectorAll('[data-dup]').forEach(b => b.onclick = () => {
    const src = Store.getDeck(b.dataset.dup);
    if (!src) return;
    const copy = Store.duplicateDeck(src.id);
    viewHome();
    toast(`Made “${copy.name}”, a copy of “${src.name}” without review history.`, () => Store.deleteDeck(copy.id));
  });
  $('#newDeck').onsubmit = e => {
    e.preventDefault();
    const d = Store.createDeck(e.target.name.value.trim());
    location.hash = `#/deck/${d.id}`;
  };
  $('#export').onclick = exportBackup;
  $('#import').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const st = Store.mergeJSON(await f.text());
      viewHome();
      $('#dataMsg').textContent = `Merged: ${st.decks} new deck(s), ${st.reviews} new review(s).`;
    } catch (err) { $('#dataMsg').textContent = 'Import failed: ' + err.message; }
  };
  $('#locale').onchange = e => Store.updateSettings({ locale: e.target.value.trim() || 'en' });
  bindSyncPanel();
  bindSchedPanel();
}

function exportBackup() {
  const blob = new Blob([Store.exportJSON()], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `inat-srs-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- storage ----------
const mb = chars => (chars / 1e6).toFixed(chars < 1e5 ? 2 : 1) + ' MB';

/** How full this browser's storage is. Warns well before it fills up. */
function storageUsageHtml() {
  const u = Store.usage();
  const kept = u.data + u.taxa;
  const high = kept > u.quota * 0.6;
  return `<p class="small ${high ? 'warn' : 'muted'}">Storage used: ${mb(u.total)} of about ${mb(u.quota)}
    (decks and reviews ${mb(u.data)}, taxon names ${mb(u.taxa)}, photo and map cache ${mb(u.cache)}).
    ${high ? 'Your decks and reviews are taking up most of the space this browser allows. Export a backup regularly' +
      (Sync.isConnected() ? '.' : ', or turn on sync so a copy lives in your gist.') : 'The cache is cleared automatically when space runs low.'}</p>`;
}

/** A banner across the top while saving fails because storage is full. */
function showStorageProblem(problem) {
  let el = document.getElementById('storageBanner');
  if (!problem) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'storageBanner';
    el.className = 'warn banner';
    el.setAttribute('role', 'alert');
    document.body.prepend(el);
  }
  el.innerHTML = `<b>This browser's storage is full</b>, so your latest reviews and changes aren't being saved on this device
    and would be lost if you close the page. ${Sync.isConnected() ? 'Sync is on, so they are still being copied to your gist. ' : ''}
    <button data-act="export">Export a backup</button>`;
  el.querySelector('[data-act=export]').onclick = exportBackup;
}
Store.onProblem(showStorageProblem);

// ---------- scheduling (retention, fitted FSRS weights) ----------
const RETENTIONS = [0.75, 0.8, 0.85, 0.9, 0.93, 0.95, 0.97];

function schedPanelHtml() {
  const set = Store.getSettings();
  const p = FSRS.params(set);
  const fitted = set.fsrs && FSRS.validW(set.fsrs.w) !== FSRS.DEFAULT_W ? set.fsrs : null;
  const n = Optimizer.appDataset().n;
  const model = fitted
    ? `Memory model: fitted to your reviews on ${new Date(fitted.fittedAt).toLocaleDateString()} (${plural(fitted.n, 'review')};
       prediction error ${fitted.before.toFixed(3)} → ${fitted.after.toFixed(3)}, lower is better).`
    : `Memory model: the standard FSRS parameters. ${n >= Optimizer.MIN_REVIEWS
      ? 'You have enough reviews to fit it to how you actually remember.'
      : `Once you have ${Optimizer.MIN_REVIEWS} reviews made on a later day than the card's last one (you have ${n}), you can fit it to how you actually remember.`}`;
  return `<h2>Scheduling</h2>
    <div class="row">
      <label>Target retention <select id="retention">${RETENTIONS.map(r =>
        `<option value="${r}" ${r === p.retention ? 'selected' : ''}>${Math.round(r * 100)}%</option>`).join('')}</select></label>
      <span class="muted small">How likely you should be to still know a card when it comes up. Higher means
        shorter intervals and more reviews. 90% is the usual choice.</span>
    </div>
    <p class="small">${model}</p>
    <div class="row">
      <button id="fitFsrs" ${n < Optimizer.MIN_REVIEWS ? 'disabled' : ''} title="Adjust the memory model's parameters to your own review history">Fit to my reviews</button>
      ${fitted ? '<button id="resetFsrs" class="small">Use standard parameters</button>' : ''}
      <span id="fitMsg" class="muted small"></span>
    </div>
    <p class="muted small">Both settings apply to every card at once, including ones already scheduled.</p>`;
}

function bindSchedPanel() {
  const panel = $('#schedPanel');
  if (!panel) return;
  const redraw = () => { if ($('#schedPanel')) viewHome(); };
  $('#retention', panel).onchange = e => { Store.updateSettings({ retention: +e.target.value }); redraw(); };
  const reset = $('#resetFsrs', panel);
  if (reset) reset.onclick = () => {
    const before = Store.getSettings().fsrs;
    Store.updateSettings({ fsrs: null });
    redraw();
    toast('Switched back to the standard FSRS parameters.', () => Store.updateSettings({ fsrs: before }));
  };
  $('#fitFsrs', panel).onclick = async e => {
    const btn = e.target, msg = $('#fitMsg', panel);
    btn.disabled = true;
    try {
      const current = FSRS.params(Store.getSettings()).w;
      const r = await Optimizer.fit({ current, onProgress: f => { msg.textContent = `Fitting… ${Math.round(f * 100)}%`; } });
      if (!(r.after < r.before - 0.0005)) {
        msg.textContent = 'The current parameters already fit your reviews as well as anything found, so nothing changed.';
        btn.disabled = false;
        return;
      }
      const before = Store.getSettings().fsrs || null;
      Store.updateSettings({ fsrs: { w: r.w, fittedAt: Date.now(), n: r.n, before: r.before, after: r.after } });
      redraw();
      toast(`Fitted to ${plural(r.n, 'review')}: prediction error ${r.before.toFixed(3)} → ${r.after.toFixed(3)}. Cards are rescheduled to match.`,
        () => Store.updateSettings({ fsrs: before }));
    } catch (err) {
      if ($('#schedPanel')) { msg.textContent = err.message; btn.disabled = false; }
    }
  };
}

// ---------- sync panel (home) ----------
const TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=gist&description=iNat%20SRS%20sync';

function agoText(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString();
}

function syncPanelHtml() {
  const st = Sync.status();
  if (!Sync.isConnected()) {
    return `<h2>Sync between devices</h2>
      <p class="muted">Keeps decks and reviews in sync between your devices, using a private GitHub Gist
        as storage. <a href="${TOKEN_URL}" target="_blank" rel="noopener">Create a token</a> with only the
        <b>gist</b> scope, then paste it here. Use the same token on each device.</p>
      <form id="syncConnect" class="row">
        <input name="token" type="password" placeholder="GitHub token (ghp_…)" autocomplete="off" required>
        <button class="primary">Connect</button>
      </form>`;
  }
  const line = st.state === 'syncing' ? 'Syncing…'
    : st.state === 'error' ? `<span class="error">Sync failed: ${esc(st.msg)}</span>`
    : `Last synced ${agoText(Sync.lastSync())}.`;
  const gist = Sync.gistUrl();
  return `<h2>Sync between devices</h2>
    <p class="muted">Syncs automatically when you open the app, return to it, or about 20 s after a change.</p>
    <div class="row">
      <button id="syncNow" ${st.state === 'syncing' ? 'disabled' : ''}>Sync now</button>
      <span class="muted small">${line}${gist ? ` · <a href="${gist}" target="_blank" rel="noopener">gist</a>` : ''}</span>
      <button id="syncOff" class="small">Disconnect</button>
    </div>`;
}

function bindSyncPanel() {
  const panel = $('#syncPanel');
  if (!panel) return;
  const form = $('#syncConnect', panel);
  if (form) form.onsubmit = e => { e.preventDefault(); Sync.connect(e.target.token.value); };
  const now = $('#syncNow', panel);
  if (now) now.onclick = () => Sync.syncNow();
  const off = $('#syncOff', panel);
  if (off) off.onclick = () => {
    if (confirm('Stop syncing on this device? Your data stays here and in the gist.')) Sync.disconnect();
  };
}

Sync.onStatus(st => {
  if (!$('#syncPanel')) return;
  // A finished sync may have brought in decks or reviews from the other device:
  // redraw the whole home view (due counts) unless the user is typing in it.
  const typing = document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
  if (st.state === 'idle' && !typing) return viewHome();
  $('#syncPanel').innerHTML = syncPanelHtml();
  bindSyncPanel();
});

// =====================================================================
// DECK EDITOR
// =====================================================================
function viewDeck(deckId) {
  const deck = Store.getDeck(deckId);
  if (!deck) { location.hash = '#/'; return; }

  app.innerHTML = `
    <header class="top">
      <a href="#/" class="back">← Decks</a>
      <input class="title-input" id="deckName" value="${esc(deck.name)}" aria-label="Deck name">
    </header>

    <section class="panel">
      <h2>Settings</h2>
      <div class="row">
        <label>Review mode
          <select id="mode">${ReviewModes.list().map(m =>
            `<option value="${m.id}" ${m.id === deck.mode ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>
        <label>New cards / day <input id="newPerDay" type="number" min="0" max="999" value="${deck.newPerDay}"></label>
        <label>Card order
          <select id="order">
            <option value="random" ${!deck.order || deck.order === 'random' ? 'selected' : ''}>Random</option>
            <option value="added" ${deck.order === 'added' ? 'selected' : ''}>As added</option>
            <option value="similar" ${deck.order === 'similar' ? 'selected' : ''}>Similar together</option>
          </select></label>
      </div>
      <p class="muted small" id="orderNote"></p>
      <div class="row">
        <label><input type="checkbox" id="showMap" ${deck.showMap !== false ? 'checked' : ''}>
          Show where the photo was taken (map) before revealing the answer</label>
      </div>
      <h3>Photo filters for every card <span id="deckFSum" class="muted small"></span></h3>
      <p class="muted small">Limits which observations all cards in this deck draw photos from. Individual cards can add
        their own filters on top (their place, months and dates replace these; annotations from both apply).</p>
      <div id="deckFE"></div>
    </section>

    <section class="panel">
      <h2>Add taxa</h2>
      <p class="muted small">Cards are saved to the deck as soon as you add them, and each card keeps the photo filters
        it was added with. To give different taxa different filters, add them in batches: set the filters, add a batch,
        then change the filters and add the next.</p>
      <div class="batchbox">
        <div class="batchhead">
          <span><span class="muted">Photo filters for the cards you add:</span> <b id="addFSum"></b></span>
          <span class="row tight"><button class="small" id="addFEdit">Edit</button>
            <button class="small" id="addFClear" hidden>Clear</button></span>
        </div>
        <div id="addFE" hidden></div>
      </div>
      <div class="tabs" role="tablist">
        <button class="tab active" data-tab="search">Search</button>
        <button class="tab" data-tab="paste">Paste a list</button>
        <button class="tab" data-tab="generate">Generate from iNat</button>
      </div>

      <div class="tabpane" data-pane="search">
        <div class="ac"><input id="taxonSearch" placeholder="Any taxon: species, subspecies, genus, family…" autocomplete="off"></div>
        <p class="muted small">Click a result to add it. Higher-rank cards (e.g. a genus) show photos of any member of that taxon.
          <b id="searchWith"></b></p>
      </div>

      <div class="tabpane" data-pane="paste" hidden>
        <textarea id="pasteList" rows="6" placeholder="One name per line (scientific or common)"></textarea>
        <div class="row"><button id="resolveBtn" class="primary">Look up names</button><span id="resolveMsg" class="muted"></span></div>
        <div id="resolveOut"></div>
      </div>

      <div class="tabpane" data-pane="generate" hidden>
        <p class="muted small">The most-observed species (research grade) within a taxon. Counts use the photo filters
          (the deck's plus the ones for the cards you add), so a place or months filter gives you the commonest species there and then.</p>
        <label>Within taxon<div class="ac"><input id="genTaxon" placeholder="e.g. Quercus, Aves, Asteraceae" autocomplete="off"></div>
          <span id="genTaxonSel" class="chosen"></span></label>
        <p class="muted small" id="genFSum"></p>
        <div class="row">
          <label>How many <input id="genCount" type="number" min="1" max="500" value="50"></label>
          <button id="genBtn" class="primary" disabled>Preview</button><span id="genMsg" class="muted"></span>
        </div>
        <div id="genOut"></div>
      </div>
      <div id="addMsg"></div>
      <div id="addConflict"></div>
    </section>

    <section class="panel">
      <div class="row spread"><h2>Cards <span id="cardCount" class="muted"></span></h2>
        <div class="row"><span id="flaggedLink"></span><button id="checkPhotos" title="Fetch a sample of observations for each card to see how many eligible photos exist">Check photo supply</button></div></div>
      <div id="lowNote"></div>
      <p class="muted small">Tick cards (Shift+click for a range) to flag, suspend, move, copy, reset or remove several at once.</p>
      <div id="bulkBar" class="bulkbar" hidden></div>
      <div id="cards"></div>
    </section>

    <section class="panel bottom-actions">
      <a class="button primary" id="studyBtn" href="#/study/${deck.id}">Study</a>
    </section>`;

  // --- settings ---
  $('#deckName').onchange = e => Store.updateDeck(deckId, { name: e.target.value.trim() || deck.name });
  $('#mode').onchange = e => Store.updateDeck(deckId, { mode: e.target.value });
  $('#order').onchange = e => { Store.updateDeck(deckId, { order: e.target.value }); loadLookalikes(); renderCards(); };

  // "Similar together" needs iNat's confusion data for each new card (one request per card,
  // fetched once and kept). Fetching also happens in the background (prefetchLookalikes); this
  // shows its progress under the order setting while the deck page is open.
  let lookalikeRun = 0;
  async function loadLookalikes() {
    const note = $('#orderNote');
    const run = ++lookalikeRun;
    if (Store.getDeck(deckId).order !== 'similar') { note.textContent = ''; return; }
    const explain = 'New cards that people often confuse with each other (going by iNaturalist misidentifications' +
      `${Similar.placeOf(deckId) ? ' in the deck\'s place' : ''}) are introduced on the same day. Groups are always finished, ` +
      'so a day can go up to 4 cards over or under the daily limit.';
    note.textContent = explain;
    const todo = Similar.missing(deckId, similarCandidates(deckId));
    if (!todo.length) return;
    const { failed } = await Similar.ensure(deckId, todo, (i, n) => {
      if (run === lookalikeRun && note.isConnected) note.textContent = `${explain} Finding lookalikes: ${i} of ${n}…`;
    });
    if (run !== lookalikeRun || !note.isConnected) return;
    note.textContent = explain + (failed ? ` Couldn't load lookalike data for ${failed} card${failed > 1 ? 's' : ''}; ` +
      'they count as having no lookalikes for now and will be retried.' : '');
    renderCards();
  }
  $('#showMap').onchange = e => Store.updateDeck(deckId, { showMap: e.target.checked });
  $('#newPerDay').onchange = e => Store.updateDeck(deckId, { newPerDay: Math.max(0, parseInt(e.target.value, 10) || 0) });

  // --- photo filters ---
  let addF = null;
  const filterSums = () => {
    const deckF = Store.getDeck(deckId).filters;
    const sm = Filters.summary(deckF);
    $('#deckFSum').textContent = sm ? `(${sm})` : '(none)';
    $('#addFSum').textContent = (Filters.summary(addF) || 'none') + (sm ? ', plus the deck’s' : '');
    $('#addFClear').hidden = !Filters.clean(addF);
    refreshAddButtons();
    const eff = Filters.summary(Filters.combine(deckF, addF));
    $('#genFSum').textContent = eff ? `Filters in use: ${eff}` : '';
  };
  filterEditor($('#deckFE'), deck.filters, {
    onChange: f => { Store.updateDeck(deckId, { filters: f }); filterSums(); renderCards(); },
  });
  // Rebuilt each time it's opened, so its "ignore the deck's …" options match the current deck filters.
  const showAddEditor = open => {
    $('#addFE').hidden = !open;
    $('#addFEdit').textContent = open ? 'Done' : 'Edit';
    if (open) filterEditor($('#addFE'), addF, {
      deckFilters: Store.getDeck(deckId).filters, onChange: f => { addF = f; filterSums(); },
    });
  };
  $('#addFEdit').onclick = () => showAddEditor($('#addFE').hidden);
  $('#addFClear').onclick = () => { addF = null; if (!$('#addFE').hidden) showAddEditor(true); filterSums(); };

  /** "Add N checked · <filters>" on the paste and generate tabs, so every batch shows the filters it gets. */
  function refreshAddButtons() {
    const sm = Filters.summary(addF);
    const label = n => `Add ${n} checked${sm ? ` · ${sm}` : ''}`;
    const r = $('#addResolved');
    if (r) {
      const n = $$('#resolveOut input[type=checkbox][data-i]:checked:not(:disabled)').length;
      r.textContent = label(n); r.disabled = !n;
    }
    const g = $('#genAdd');
    if (g) {
      const n = $$('#genOut .genitem input:checked:not(:disabled)').length;
      g.textContent = label(n); g.disabled = !n;
    }
    $('#searchWith').textContent = sm ? `Cards added here get these photo filters: ${sm}.` : '';
  }
  filterSums();

  // --- tabs ---
  $$('.tab').forEach(b => b.onclick = () => {
    $$('.tab').forEach(x => x.classList.toggle('active', x === b));
    $$('.tabpane').forEach(p => p.hidden = p.dataset.pane !== b.dataset.tab);
  });

  const addMsg = t => { $('#addMsg').innerHTML = t ? `<p class="muted">${esc(t)}</p>` : ''; };
  /** Confirmation after a batch, offering to start the next one with different filters. */
  function addedMsg(n) {
    const sm = Filters.summary(addF);
    $('#addMsg').innerHTML = `<div class="okbox">✓ Saved ${n} card${n > 1 ? 's' : ''} to this deck
      ${sm ? `with photo filters <b>${esc(sm)}</b>` : 'with no photo filters of their own'}.
      <div class="row"><button class="primary small" data-act="newbatch">Add another batch with different filters</button>
        <button class="small" data-act="samebatch">Keep these filters</button></div></div>`;
    $('#addMsg [data-act=newbatch]').onclick = () => {
      addF = null; filterSums(); addMsg('');
      showAddEditor(true);
      $('.batchbox').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    };
    $('#addMsg [data-act=samebatch]').onclick = () => addMsg('');
  }
  const add = async ids => {
    addMsg(ids.length > 1 ? `Adding ${ids.length}…` : 'Adding…');
    $('#addConflict').innerHTML = '';
    const { added, conflicts } = await addTaxaToDeck(deckId, ids, addF);
    if (added) addedMsg(added); else addMsg(conflicts.length ? '' : 'Already in deck.');
    renderCards();
    if (conflicts.length) showConflicts(conflicts, addF);
    if (added) loadLookalikes();
    return added;
  };
  function showConflicts(ids, filters) {
    const names = ids.map(Filters.taxonLabel).map(esc).join(', ');
    const want = Filters.summary(filters) || 'no filters of its own';
    $('#addConflict').innerHTML = `<div class="warn">${ids.length === 1 ? 'This taxon is' : `${ids.length} taxa are`} already in the deck
      with different photo filters: ${names}.<br>Change ${ids.length === 1 ? 'its' : 'their'} filters to <b>${esc(want)}</b>, or keep the current ones?
      <div class="row"><button class="primary" data-act="cupdate">Change filters</button><button data-act="ckeep">Keep current</button></div></div>`;
    $('#addConflict [data-act=cupdate]').onclick = () => {
      for (const id of ids) Store.updateCard(deckId, id, { filters: Filters.clean(filters) });
      $('#addConflict').innerHTML = '';
      addMsg(`Changed filters on ${ids.length} card${ids.length > 1 ? 's' : ''}.`);
      renderCards();
    };
    $('#addConflict [data-act=ckeep]').onclick = () => { $('#addConflict').innerHTML = ''; };
  }

  // --- search tab ---
  autocomplete($('#taxonSearch'), {
    fetch: INat.autocompleteTaxa, render: taxonAcRender,
    onPick: async t => {
      try { await add([t.id]); } catch (e) { addMsg(e.message); }
      $('#taxonSearch').value = '';
      $('#taxonSearch').focus();
    },
  });

  // --- paste tab ---
  /**
   * How confidently search results match a typed name. Confident only if exactly one result's
   * current scientific name or main common name equals it. Matches only via another name
   * (synonym, old or alternate name) and same-name taxa (e.g. Morus, a plant and a bird genus)
   * are flagged and left unticked.
   */
  function judgeMatch(line, results) {
    const n = Match.normalize(line);
    const eq = x => x && Match.normalize(x) === n;
    const primary = results.map((r, i) => eq(r.name) || eq(r.preferred_common_name) ? i : -1).filter(i => i >= 0);
    if (primary.length === 1) return { results, exact: true, sel: primary[0] };
    if (primary.length > 1) return { results, exact: false, sel: primary[0], note: `${primary.length} taxa have this name, pick one` };
    const alt = results.findIndex(r => eq(r.matched_term));
    if (alt >= 0) return { results, exact: false, sel: alt,
      note: `matched “${results[alt].matched_term}”, which iNat lists as another name (synonym, older or alternate name) for this taxon` };
    return { results, exact: false, sel: 0, note: results.length ? 'no exact match, closest results shown' : '' };
  }

  // Names already in the local taxa cache (e.g. from other decks) resolve without a request.
  // The rest are looked up one per request (iNat's rate limit), and each row appears as soon
  // as its answer arrives, so you can review matches while later ones load.
  let resolveRun = 0;
  $('#resolveBtn').onclick = async () => {
    const lines = [...new Set($('#pasteList').value.split('\n').map(s => s.trim()).filter(Boolean))];
    if (!lines.length) return;
    const run = ++resolveRun;
    const out = $('#resolveOut');
    // Only current scientific names and main common names count as confident matches. Synonyms
    // and older names (e.g. "Aythyini", which iNat merged into Anatidae) go to the network lookup,
    // where they're flagged.
    const local = new Map();
    for (const t of Store.allTaxa()) {
      for (const n of [t.name, t.commonName]) {
        if (!n) continue;
        const k = Match.normalize(n);
        if (!local.has(k)) local.set(k, t);
      }
    }
    const rows = lines.map(line => ({ line, results: null }));
    out.innerHTML = `
      <table class="list"><thead><tr><th></th><th>You wrote</th><th>Matched taxon</th></tr></thead><tbody>
      ${rows.map((r, i) => `<tr data-i="${i}"><td></td><td>${esc(r.line)}</td><td class="muted">Waiting…</td></tr>`).join('')}
      </tbody></table>
      <div class="row"><button id="addResolved" class="primary">Add checked</button></div>`;
    out.onchange = refreshAddButtons;
    const renderRow = i => {
      const r = rows[i];
      const tr = $(`tr[data-i="${i}"]`, out);
      tr.className = r.exact ? '' : 'fuzzy';
      setTimeout(refreshAddButtons);
      tr.innerHTML = `
        <td><input type="checkbox" data-i="${i}" ${r.exact ? 'checked' : ''} ${r.results.length ? '' : 'disabled'}></td>
        <td>${esc(r.line)}</td>
        <td>${r.results.length ? `<select data-i="${i}">${r.results.map((t, j) =>
            `<option value="${t.id}" ${j === r.sel ? 'selected' : ''}>${esc(t.name)}${t.preferred_common_name ? ' (' + esc(t.preferred_common_name) + ')' : ''} — ${esc(t.rank)}</option>`).join('')}</select>
            ${r.exact ? '' : `<span class="warn-inline">${esc(r.note || 'not an exact match, check this')}</span>`}`
          : '<span class="warn-inline">no match</span>'}</td>`;
    };
    $('#addResolved').onclick = async () => {
      const boxes = $$('input[type=checkbox][data-i]', out).filter(c => c.checked);
      const ids = boxes.map(c => +$(`select[data-i="${c.dataset.i}"]`, out).value);
      if (!ids.length) return;
      const stillLooking = rows.some(r => !r.results);
      try {
        await add(ids);
        if (stillLooking) { boxes.forEach(c => { c.checked = false; c.disabled = true; }); refreshAddButtons(); } // keep going with the rest
        else { resolveRun++; out.innerHTML = ''; $('#pasteList').value = ''; }
      } catch (e) { addMsg(e.message); }
    };
    // Local matches first (instant), then network lookups in order.
    const todo = [];
    rows.forEach((r, i) => {
      const t = local.get(Match.normalize(r.line));
      if (t) {
        Object.assign(r, { results: [{ id: t.id, name: t.name, preferred_common_name: t.commonName, rank: t.rank }], exact: true, sel: 0 });
        renderRow(i);
      } else todo.push(i);
    });
    for (let k = 0; k < todo.length; k++) {
      if (run !== resolveRun || !out.isConnected) return;
      const i = todo[k];
      const found = rows.length - todo.length;
      $('#resolveMsg').textContent = `Looking up ${k + 1} of ${todo.length}${found ? ` (${found} already known)` : ''}…`;
      $(`tr[data-i="${i}"] td:last-child`, out).textContent = 'Looking up…';
      let results = [];
      try { results = await INat.searchTaxa(rows[i].line); } catch (e) { /* leave empty */ }
      if (run !== resolveRun || !out.isConnected) return;
      Object.assign(rows[i], judgeMatch(rows[i].line, results));
      renderRow(i);
    }
    if (run === resolveRun) $('#resolveMsg').textContent = '';
  };

  // --- generate tab ---
  const gen = { taxon: null };
  const genReady = () => { $('#genBtn').disabled = !gen.taxon; };
  const chosen = (el, html, clear) => {
    el.innerHTML = html ? `${html} <button type="button" class="link">✕</button>` : '';
    if (html) $('button', el).onclick = clear;
  };
  autocomplete($('#genTaxon'), {
    fetch: INat.autocompleteTaxa, render: taxonAcRender,
    onPick: t => {
      gen.taxon = t; $('#genTaxon').value = '';
      chosen($('#genTaxonSel'), nameHtml(t), () => { gen.taxon = null; chosen($('#genTaxonSel')); genReady(); });
      genReady();
    },
  });
  $('#genBtn').onclick = async () => {
    const count = Math.min(500, Math.max(1, parseInt($('#genCount').value, 10) || 50));
    $('#genMsg').textContent = 'Fetching…';
    let res;
    const { params } = Filters.query(Filters.combine(Store.getDeck(deckId).filters, addF));
    try { res = await INat.speciesCounts({ taxonId: gen.taxon.id, count, params }); }
    catch (e) { $('#genMsg').textContent = e.message; return; }
    $('#genMsg').textContent = `${res.length} species`;
    const inDeck = new Set(Store.deckCards(deckId).map(c => c.taxonId));
    const out = $('#genOut');
    out.innerHTML = `
      <div class="row"><label><input type="checkbox" id="genAll" checked> Select all</label></div>
      <div class="genlist">${res.map(r => `
        <label class="genitem ${inDeck.has(r.taxon.id) ? 'muted' : ''}">
          <input type="checkbox" value="${r.taxon.id}" ${inDeck.has(r.taxon.id) ? 'disabled' : 'checked'}>
          ${r.taxon.default_photo ? `<img src="${esc(r.taxon.default_photo.square_url)}" alt="">` : '<span class="noimg"></span>'}
          <span>${nameHtml(r.taxon)}<small class="muted"> · ${r.count.toLocaleString()} obs${inDeck.has(r.taxon.id) ? ' · in deck' : ''}</small></span>
        </label>`).join('')}</div>
      <div class="row"><button id="genAdd" class="primary">Add checked</button></div>`;
    out.onchange = refreshAddButtons;
    refreshAddButtons();
    $('#genAll').onchange = e => $$('.genitem input:not(:disabled)', out).forEach(c => { c.checked = e.target.checked; });
    $('#genAdd').onclick = async () => {
      const ids = $$('.genitem input:checked:not(:disabled)', out).map(c => +c.value);
      try { await add(ids); out.innerHTML = ''; $('#genMsg').textContent = ''; }
      catch (e) { addMsg(e.message); }
    };
  };

  // --- card list ---
  const cardSpec = c => Filters.spec(deckId, c);

  /** Filter + exclusion lines shown under a card's name (here and on the answer side). */
  function cardFilterHtml(c, spec = cardSpec(c)) {
    const lines = [];
    const sm = Filters.summary(spec.eff);
    if (sm) lines.push(`<div class="small fsum">Photos: ${esc(sm)}</div>`);
    if (spec.excluded.length) lines.push(`<div class="small fsum">Excluding ${spec.excluded.map(Filters.taxonLabel).map(esc).join(', ')}</div>`);
    return lines.join('');
  }

  /** For a not-yet-started card in a lookalike group: which cards it's introduced with. */
  function groupHtml(c, st, plan) {
    if (st || !plan.groupOf) return '';
    const g = plan.groupOf.get(c.taxonId);
    if (!g || g.length < 2) return '';
    const others = g.filter(id => id !== c.taxonId).map(Filters.taxonLabel).map(esc).join(', ');
    return `<div class="small fsum">New together with ${others}</div>`;
  }

  // --- selection & bulk actions ---
  const selected = new Set();
  let lastClicked = null;
  refreshView = () => { if ($('#cards')) renderCards(); };

  /** Run a change on some cards, redraw, and offer to undo it. */
  function undoable(ids, msg, change, extraUndo = () => {}) {
    const snap = Store.snapshotCards(deckId, ids);
    change();
    renderCards();
    toast(msg, () => { Store.restoreCards(snap); extraUndo(); });
  }
  const nameOf = id => labelOf(Store.getTaxon(id) || { name: `Taxon ${id}` });
  const what = ids => ids.length === 1 ? `“${nameOf(ids[0])}”` : plural(ids.length, 'card');

  function renderBulkBar() {
    const bar = $('#bulkBar');
    const ids = [...selected];
    const all = Store.deckCards(deckId);
    if (selAllBox()) {
      selAllBox().checked = ids.length > 0 && ids.length === all.length;
      selAllBox().indeterminate = ids.length > 0 && ids.length < all.length;
    }
    if (!ids.length) { bar.hidden = true; bar.innerHTML = ''; return; }
    const sel = all.filter(c => selected.has(c.taxonId));
    const others = Store.listDecks().filter(d => d.id !== deckId);
    bar.hidden = false;
    bar.innerHTML = `
      <div class="row tight">
        <b>${ids.length} selected</b>
        ${sel.some(c => !c.flagged) ? '<button class="small" data-bulk="flag">⚑ Flag</button>' : ''}
        ${sel.some(c => c.flagged) ? '<button class="small" data-bulk="unflag">Unflag</button>' : ''}
        ${sel.some(c => !c.suspended) ? '<button class="small" data-bulk="suspend" title="Keep in the deck but leave out of study">Suspend</button>' : ''}
        ${sel.some(c => c.suspended) ? '<button class="small" data-bulk="unsuspend">Unsuspend</button>' : ''}
        <button class="small" data-bulk="filters">Set filters…</button>
        <button class="small" data-bulk="reset" title="Forget the review history so the cards start over as new">Reset progress</button>
        <button class="small danger" data-bulk="remove">Remove</button>
        <button class="link small" data-bulk="clear">Clear selection</button>
      </div>
      <div class="row tight">
        <select data-bulk="target" aria-label="Deck to move or copy to">
          <option value="">Move or copy to…</option>
          ${others.map(d => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}
          <option value="__new">New deck…</option>
        </select>
        <button class="small" data-bulk="move" title="Move to that deck, with review history">Move</button>
        <button class="small" data-bulk="copy" title="Copy to that deck, starting fresh">Copy</button>
      </div>
      <div id="bulkFE"></div>`;
  }
  const selAllBox = () => $('#cardSelAll');

  function bulkAction(act) {
    const ids = [...selected];
    if (!ids.length) return;
    const n = what(ids);
    switch (act) {
      case 'clear': selected.clear(); renderCards(); break;
      case 'flag': undoable(ids, `Flagged ${n}.`, () => Store.updateCards(deckId, ids, { flagged: Date.now() })); break;
      case 'unflag': undoable(ids, `Unflagged ${n}.`, () => Store.updateCards(deckId, ids, { flagged: null })); break;
      case 'suspend': undoable(ids, `Suspended ${n}. ${ids.length === 1 ? 'It stays' : 'They stay'} in the deck but won't come up in study.`,
        () => Store.updateCards(deckId, ids, { suspended: Date.now() })); break;
      case 'unsuspend': undoable(ids, `Unsuspended ${n}.`, () => Store.updateCards(deckId, ids, { suspended: null })); break;
      case 'reset': undoable(ids, `Reset progress on ${n}; ${ids.length === 1 ? 'it starts' : 'they start'} over as new.`,
        () => Store.updateCards(deckId, ids, { resetAt: Date.now() })); break;
      case 'remove':
        undoable(ids, `Removed ${n} from the deck.`, () => { Store.updateCards(deckId, ids, { removed: true }); selected.clear(); });
        break;
      case 'filters': openBulkFilters(ids); break;
      case 'move': case 'copy': transfer(ids, act === 'move'); break;
    }
  }

  function openBulkFilters(ids) {
    const host = $('#bulkFE');
    if (host.innerHTML) { host.innerHTML = ''; return; }
    host.innerHTML = `<div class="fe-host"></div>
      <div class="row"><button class="primary small" data-bulk="fsave">Set these filters on ${plural(ids.length, 'card')}</button>
        <button class="small" data-bulk="fclear">Clear the filters of ${plural(ids.length, 'card')}</button>
        <button class="small" data-bulk="fcancel">Cancel</button></div>`;
    const ed = filterEditor($('.fe-host', host), null, { deckFilters: Store.getDeck(deckId).filters });
    host.onclick = e => {
      const act = e.target.dataset.bulk;
      if (act === 'fsave') undoable(ids, `Set photo filters on ${what(ids)}.`, () => Store.updateCards(deckId, ids, { filters: ed.get() }));
      else if (act === 'fclear') undoable(ids, `Cleared the photo filters of ${what(ids)}.`, () => Store.updateCards(deckId, ids, { filters: null }));
      else if (act === 'fcancel') host.innerHTML = '';
    };
  }

  function transfer(ids, move) {
    let target = $('[data-bulk=target]').value;
    if (!target) { toast('Choose a deck to move or copy to first.'); $('[data-bulk=target]').focus(); return; }
    let created = null;
    if (target === '__new') {
      const name = (prompt('Name for the new deck') || '').trim();
      if (!name) return;
      created = Store.createDeck(name);
      target = created.id;
    }
    const snap = [...Store.snapshotCards(deckId, ids), ...Store.snapshotCards(target, ids)];
    const { done, skipped } = Store.transferCards(deckId, target, ids, { move });
    const to = Store.getDeck(target).name;
    if (move) done.forEach(id => selected.delete(id));
    renderCards();
    const msg = (done.length ? `${move ? 'Moved' : 'Copied'} ${what(done)} to “${to}”.` : `Nothing ${move ? 'moved' : 'copied'}.`) +
      (skipped.length ? ` ${plural(skipped.length, 'card')} ${skipped.length === 1 ? 'was' : 'were'} already there and left as ${skipped.length === 1 ? 'it was' : 'they were'}.` : '');
    toast(msg, done.length || created ? () => { Store.restoreCards(snap); if (created) Store.deleteDeck(created.id); } : null);
  }

  $('#bulkBar').addEventListener('click', e => {
    const act = e.target.dataset.bulk;
    if (act && e.target.tagName === 'BUTTON' && !e.target.closest('#bulkFE')) bulkAction(act);
  });

  function renderCards() {
    const cards = Store.deckCards(deckId).sort((a, b) => a.addedAt - b.addedAt);
    for (const id of [...selected]) if (!cards.some(c => c.taxonId === id)) selected.delete(id);
    const states = Scheduler.states(deckId);
    const plan = Scheduler.summary(deckId);
    const similarOn = Store.getDeck(deckId).order === 'similar';
    const now = Date.now();
    $('#cardCount').textContent = `(${cards.length})`;
    const flagged = cards.filter(c => c.flagged).length;
    $('#flaggedLink').innerHTML = flagged ? `<a class="button small" href="#/flagged/${deckId}">⚑ Flagged (${flagged})</a>` : '';
    let lowCount = 0;
    const rows = cards.map(c => {
      const t = Store.getTaxon(c.taxonId) || { id: c.taxonId, name: `Taxon ${c.taxonId}` };
      const st = states.get(c.taxonId);
      const status = c.suspended ? '<span class="muted">Suspended</span>'
        : !st ? '<span class="new">New</span>'
        : st.due <= now ? '<span class="due">Due</span>'
        : `<span class="muted">in ${FSRS.formatDelay(st.due, now)}</span>`;
      const spec = cardSpec(c);
      const info = Photos.cachedInfo(spec);
      const low = info && info.low;
      if (low) lowCount++;
      const photos = !info ? '<span class="muted">—</span>'
        : `<span class="${low ? 'warn-inline' : ''}" title="${info.complete ? 'exact count' : 'estimated from a sample'}">${low ? '⚠ ' : ''}${info.complete ? '' : '~'}${info.estimate.toLocaleString()}</span>`;
      const own = Filters.clean(c.filters);
      return `<tr data-id="${c.taxonId}" class="${c.suspended ? 'suspended' : ''} ${selected.has(c.taxonId) ? 'selected' : ''}">
        <td class="sel"><input type="checkbox" data-act="sel" ${selected.has(c.taxonId) ? 'checked' : ''} aria-label="Select ${esc(labelOf(t))}"></td>
        <td class="thumb">${t.thumb ? `<img src="${esc(t.thumb)}" alt="">` : ''}</td>
        <td class="name">${nameHtml(t)}${t.family ? `<div class="muted small">${esc(t.family)}</div>` : ''}${cardFilterHtml(c, spec)}${similarOn ? groupHtml(c, st, plan) : ''}${noteHtml(c.note, 'small')}</td>
        <td>${status}</td>
        <td class="num">${photos}</td>
        <td class="opts"><label class="small" title="Also use observations with more than one photo (first eligible photo is shown)">
          <input type="checkbox" data-act="multi" ${c.allowMultiPhoto ? 'checked' : ''}> multi-photo obs</label>
          <button class="small" data-act="filters" title="Photo filters for this card">Filters${own ? ' ●' : ''}</button>
          <button class="small" data-act="note" title="Your own note about this taxon, shown with the photo as an extra clue when you study it">Note${c.note ? ' ●' : ''}</button></td>
        <td class="right nowrap"><button class="small flagbtn ${c.flagged ? 'on' : ''}" data-act="flag"
            title="${c.flagged ? 'Flagged. Click to unflag' : 'Flag this card'}" aria-pressed="${!!c.flagged}">${c.flagged ? '⚑' : '⚐'}</button>
          <a class="button small" target="_blank" rel="noopener" href="https://www.inaturalist.org/taxa/${c.taxonId}">iNat ↗</a>
          <button class="small" data-act="remove" title="Remove from deck">✕</button></td>
      </tr>`;
    }).join('');
    $('#cards').innerHTML = cards.length
      ? `<table class="list cards"><thead><tr><th class="sel"><input type="checkbox" id="cardSelAll" aria-label="Select all cards"></th><th></th><th>Taxon</th><th>Status</th><th class="num">Eligible photos</th><th>Photos</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
      : '<p class="muted">No cards yet. Add some taxa above.</p>';
    $('#lowNote').innerHTML = lowCount ? `<div class="warn">${lowCount} card${lowCount > 1 ? 's have' : ' has'} fewer than
      ${Photos.LOW_THRESHOLD} eligible observations, so you'll see repeats. Including multi-photo observations or
      loosening a card's filters helps.
      <button id="broadenAll">Include multi-photo observations where it helps</button></div>` : '';
    if (lowCount) $('#broadenAll').onclick = () => {
      for (const c of Store.deckCards(deckId)) {
        const info = Photos.cachedInfo(cardSpec(c));
        if (info && info.low && !c.allowMultiPhoto) Store.updateCard(deckId, c.taxonId, { allowMultiPhoto: true });
      }
      renderCards();
    };
    renderBulkBar();
    if (selAllBox()) selAllBox().onchange = e => {
      for (const c of cards) { if (e.target.checked) selected.add(c.taxonId); else selected.delete(c.taxonId); }
      renderCards();
    };
    const s = plan;
    const n = s.due.length + s.newLeft;
    $('#studyBtn').textContent = n ? `Study (${s.due.length} due, ${s.newLeft} new)` : 'Study';
  }

  function openCardFilters(row, id) {
    const open = row.nextElementSibling;
    $$('.fe-tr', $('#cards')).forEach(r => r.remove());
    if (open && open.classList.contains('fe-tr') && !open.classList.contains('note-tr')) return;
    const card = Store.deckCards(deckId).find(c => c.taxonId === id);
    const tr = document.createElement('tr');
    tr.className = 'fe-tr';
    tr.innerHTML = `<td colspan="7"><div class="fe-host"></div>
      <div class="row"><button class="primary" data-act="fsave">Save filters</button>
        <button data-act="fclear">Clear this card's filters</button><button data-act="fcancel">Cancel</button></div></td>`;
    row.after(tr);
    const ed = filterEditor($('.fe-host', tr), card.filters, {
      taxon: Store.getTaxon(id), deckFilters: Store.getDeck(deckId).filters,
    });
    tr.addEventListener('click', e => {
      const act = e.target.dataset.act;
      if (act === 'fsave') { Store.updateCard(deckId, id, { filters: ed.get() }); renderCards(); }
      else if (act === 'fclear') { Store.updateCard(deckId, id, { filters: null }); renderCards(); }
      else if (act === 'fcancel') tr.remove();
    });
  }

  /** Editor for a card's note, in a row under the card (like its filters). */
  function openCardNote(row, id) {
    const open = row.nextElementSibling;
    $$('.fe-tr', $('#cards')).forEach(r => r.remove());
    if (open && open.classList.contains('note-tr')) return;
    const card = Store.deckCards(deckId).find(c => c.taxonId === id);
    const tr = document.createElement('tr');
    tr.className = 'fe-tr note-tr';
    tr.innerHTML = `<td colspan="7">
      <label class="small">Note for ${esc(nameOf(id))}: a clue the photo may not give (voice, behavior, habitat, range…).
        Shown with the photo while you identify it, and in the practice game's comparison.
        <textarea rows="3" maxlength="2000"></textarea></label>
      <div class="row"><button class="primary" data-act="nsave">Save note</button><button data-act="ncancel">Cancel</button></div></td>`;
    row.after(tr);
    const box = $('textarea', tr);
    box.value = card.note || '';
    box.focus();
    const save = () => {
      const note = cleanNote(box.value);
      if (note === card.note) return tr.remove();
      undoable([id], note ? `Saved the note for “${nameOf(id)}”.` : `Removed the note for “${nameOf(id)}”.`,
        () => Store.updateCard(deckId, id, { note }));
    };
    tr.addEventListener('click', e => {
      if (e.target.dataset.act === 'nsave') save();
      else if (e.target.dataset.act === 'ncancel') tr.remove();
    });
    box.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
      else if (e.key === 'Escape') tr.remove();
    });
  }

  $('#cards').addEventListener('click', e => {
    const row = e.target.closest('tr[data-id]');
    if (!row) return;
    const id = +row.dataset.id;
    if (e.target.dataset.act === 'sel') {
      // Shift+click selects the range from the last ticked row.
      const ids = $$('tr[data-id]', $('#cards')).map(r => +r.dataset.id);
      const range = e.shiftKey && lastClicked !== null && ids.includes(lastClicked)
        ? ids.slice(Math.min(ids.indexOf(lastClicked), ids.indexOf(id)), Math.max(ids.indexOf(lastClicked), ids.indexOf(id)) + 1)
        : [id];
      for (const x of range) { if (e.target.checked) selected.add(x); else selected.delete(x); }
      lastClicked = id;
      $$('tr[data-id]', $('#cards')).forEach(r => {
        const on = selected.has(+r.dataset.id);
        r.classList.toggle('selected', on);
        $('[data-act=sel]', r).checked = on;
      });
      renderBulkBar();
    }
    else if (e.target.dataset.act === 'remove') {
      undoable([id], `Removed “${nameOf(id)}” from the deck.`, () => Store.removeCard(deckId, id));
    }
    else if (e.target.dataset.act === 'flag') {
      const c = Store.deckCards(deckId).find(x => x.taxonId === id);
      Store.updateCard(deckId, id, { flagged: c && c.flagged ? null : Date.now() });
      renderCards();
    }
    else if (e.target.dataset.act === 'filters') openCardFilters(row, id);
    else if (e.target.dataset.act === 'note') openCardNote(row, id);
  });
  $('#cards').addEventListener('change', e => {
    const row = e.target.closest('tr[data-id]');
    if (row && e.target.dataset.act === 'multi') {
      Store.updateCard(deckId, +row.dataset.id, { allowMultiPhoto: e.target.checked });
      renderCards();
    }
  });

  let checking = false;
  $('#checkPhotos').onclick = async () => {
    if (checking) return;
    checking = true;
    const btn = $('#checkPhotos');
    const todo = Store.deckCards(deckId).filter(c => !Photos.cachedInfo(cardSpec(c)));
    for (let i = 0; i < todo.length; i++) {
      if (!document.body.contains(btn)) break; // navigated away
      btn.textContent = `Checking ${i + 1} / ${todo.length}…`;
      try { await Photos.warm(cardSpec(todo[i])); } catch (e) { /* skip */ }
      renderCards();
    }
    btn.textContent = 'Check photo supply';
    checking = false;
  };

  renderCards();
  loadLookalikes();
  // Older cached taxa lack ancestry, which exclusions need: fetch it quietly, then redraw.
  ensureTaxa(Store.deckCards(deckId).map(c => c.taxonId), { priority: false })
    .then(n => { if (n && $('#cards') && !$('.fe-tr')) renderCards(); }).catch(() => {});
}

// =====================================================================
// FLAGGED CARDS
// =====================================================================
function viewFlagged(onlyDeck) {
  const decks = Store.listDecks().filter(d => !onlyDeck || d.id === onlyDeck);
  const items = [];
  for (const d of decks) for (const c of Store.deckCards(d.id)) if (c.flagged) items.push({ deck: d, card: c });
  items.sort((a, b) => b.card.flagged - a.card.flagged);
  const one = onlyDeck && decks[0];
  const rows = items.map(({ deck, card }) => {
    const t = Store.getTaxon(card.taxonId) || { id: card.taxonId, name: `Taxon ${card.taxonId}` };
    return `<tr data-deck="${deck.id}" data-id="${card.taxonId}">
      <td class="thumb">${t.thumb ? `<img src="${esc(t.thumb)}" alt="">` : ''}</td>
      <td>${nameHtml(t)}${one ? '' : `<div class="small"><a href="#/deck/${deck.id}">${esc(deck.name)}</a></div>`}</td>
      <td class="muted small nowrap">${new Date(card.flagged).toLocaleDateString()}</td>
      <td class="right nowrap"><a class="button small" target="_blank" rel="noopener" href="https://www.inaturalist.org/taxa/${card.taxonId}">iNat ↗</a>
        <button class="small" data-act="unflag">Unflag</button></td></tr>`;
  }).join('');
  app.innerHTML = `
    <header class="top">
      <a href="${one ? `#/deck/${one.id}` : '#/'}" class="back">← ${one ? esc(one.name) : 'Decks'}</a>
      <h1>⚑ Flagged cards${one ? ` in ${esc(one.name)}` : ''}</h1>
    </header>
    <section class="panel">
      ${items.length ? `<table class="list flaggedlist"><thead><tr><th></th><th>Taxon</th><th>Flagged</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
        : '<p class="muted">No flagged cards. Flag a card from the study screen or the deck page.</p>'}
      ${one ? '<p class="small"><a href="#/flagged">All flagged cards</a></p>' : ''}
    </section>`;
  app.querySelectorAll('[data-act=unflag]').forEach(b => b.onclick = () => {
    const tr = b.closest('tr');
    Store.updateCard(tr.dataset.deck, +tr.dataset.id, { flagged: null });
    viewFlagged(onlyDeck);
  });
}

// =====================================================================
// STUDY SESSION (one deck, or several studied together)
// =====================================================================
/**
 * Shown with the answer when you've typed one card's name for another's and it's not the first
 * time: play the practice game for those two? Keyboard: Enter (or Y) plays, Esc (or N) doesn't.
 * Resolves true to play.
 */
function askPractice(labelA, labelB, times) {
  return new Promise(resolve => {
    const dlg = document.createElement('dialog');
    dlg.className = 'dialog';
    dlg.innerHTML = `<form method="dialog">
      <p>You've mixed up <b>${esc(labelA)}</b> and <b>${esc(labelB)}</b> ${times} times.</p>
      <p>Practice telling them apart?</p>
      <p class="muted small">A few minutes with photos of both. It doesn't affect the cards' schedules, and you grade
        this card afterwards.</p>
      <div class="row"><button value="yes" class="primary" autofocus>Practice <kbd>Enter</kbd></button>
        <button value="no">Not now <kbd>Esc</kbd></button></div></form>`;
    document.body.appendChild(dlg);
    const opened = Date.now();
    let done = false;
    const finish = yes => {
      if (done) return;
      if (yes && Date.now() - opened < 300) return; // Enter still held from typing the answer
      done = true;
      if (dlg.open) dlg.close();
      dlg.remove();
      resolve(yes);
    };
    dlg.querySelectorAll('button[value]').forEach(b => b.onclick = e => { e.preventDefault(); finish(b.value === 'yes'); });
    dlg.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'y') { e.preventDefault(); finish(true); }
      else if (k === 'n') { e.preventDefault(); finish(false); }
    });
    dlg.addEventListener('close', () => finish(false)); // Esc, or leaving the page
    dlg.showModal();
  });
}

const INTRO_PHOTOS = 4; // photos shown together the first time a card is introduced
const GRADE_LABELS = ['Again', 'Hard', 'Good', 'Easy'];

/**
 * Modal shown when a photo is marked bad after the answer was revealed: should the review that
 * just happened count? Resolves true to erase it (nothing is recorded).
 */
function askEraseReview() {
  return new Promise(resolve => {
    const dlg = document.createElement('dialog');
    dlg.className = 'dialog';
    dlg.innerHTML = `<form method="dialog">
      <p><b>Photo hidden.</b> It won't be shown again.</p>
      <p>Erase this review? It won't count, and the card comes back within a few minutes with a different photo.
        Or keep it and grade the card as usual.</p>
      <div class="row"><button value="erase" class="primary">Erase this review</button>
        <button value="keep" autofocus>Keep it and grade</button></div></form>`;
    document.body.appendChild(dlg);
    let done = false;
    const finish = erase => {
      if (done) return;
      done = true;
      if (dlg.open) dlg.close();
      dlg.remove();
      resolve(erase);
    };
    dlg.querySelectorAll('button[value]').forEach(b => b.onclick = e => { e.preventDefault(); finish(b.value === 'erase'); });
    dlg.addEventListener('close', () => finish(false)); // Esc, or leaving the page
    dlg.showModal();
  });
}

/**
 * After you grade a typed answer as right that the card had rejected: accept that name for this
 * card from now on? Keyboard: Enter (or Y) accepts, Esc (or N) doesn't. Resolves true to accept.
 */
function askAcceptName(text, cardLabel, answer) {
  const why = {
    other: answer.label && `iNaturalist uses this name for ${esc(answer.label)}.`,
    excluded: answer.label && `${esc(answer.label)} has its own card in this deck.`,
    broad: answer.label && `It's the name of ${esc(answer.label)}, a broader group.`,
  }[answer.result];
  return new Promise(resolve => {
    const dlg = document.createElement('dialog');
    dlg.className = 'dialog';
    dlg.innerHTML = `<form method="dialog">
      <p>Accept “<b>${esc(text)}</b>” as a name for <b>${esc(cardLabel)}</b> from now on?</p>
      ${why ? `<p class="muted small">Note: ${why}</p>` : ''}
      <p class="muted small">Only for this card in this deck. You can remove it later under <i>Edit card</i>.</p>
      <div class="row"><button value="yes" class="primary" autofocus>Accept it <kbd>Enter</kbd></button>
        <button value="no">No <kbd>Esc</kbd></button></div></form>`;
    document.body.appendChild(dlg);
    let done = false;
    const finish = yes => {
      if (done) return;
      done = true;
      if (dlg.open) dlg.close();
      dlg.remove();
      resolve(yes);
    };
    dlg.querySelectorAll('button[value]').forEach(b => b.onclick = e => { e.preventDefault(); finish(b.value === 'yes'); });
    dlg.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'y') { e.preventDefault(); finish(true); }
      else if (k === 'n') { e.preventDefault(); finish(false); }
    });
    dlg.addEventListener('close', () => finish(false)); // Esc, or leaving the page
    dlg.showModal();
  });
}

/** A card's note as stored: trimmed, or undefined when empty. */
const cleanNote = text => String(text || '').trim() || undefined;
/** A card's note for display (nothing if it has none). */
const noteHtml = (note, cls = '') => note ? `<div class="cardnote ${cls}">${esc(note)}</div>` : '';

/** Add a name to a card's accepted names (if it isn't one already). Returns true if added. */
function acceptNameForCard(deckId, taxonId, text) {
  const card = Store.getDeck(deckId).cards[taxonId];
  const names = (card && card.names) || [];
  if (!card || names.some(n => Match.normalize(n) === Match.normalize(text))) return false;
  Store.updateCard(deckId, taxonId, { names: [...names, text] });
  return true;
}

function viewStudy(requested) {
  const deckIds = requested.filter(id => Store.getDeck(id));
  if (!deckIds.length) { location.hash = '#/'; return; }
  const multi = deckIds.length > 1;
  const modeOf = deckId => ReviewModes.get(Store.getDeck(deckId).mode);
  const skip = new Set(); // keys ("deckId:taxonId") skipped for this session
  // Cards whose review was erased (bad photo) wait a random 0–5 minutes before coming back, so
  // you can't tell which card is next. key → time it's available again. Not saved: session only.
  const held = new Map();
  const HOLD_MS = 5 * 60000;
  /** skip, plus the cards still held back. */
  function unavailable() {
    const s = new Set(skip), now = Date.now();
    for (const [k, until] of held) { if (until <= now) held.delete(k); else s.add(k); }
    return s;
  }
  // cur: { card (with deckId), deckId, key, mode, showMap, taxon, spec, photos, photo (= photos[0]), info,
  //        repeat, retry, intro, pendingFresh, revealed, revealedAt, suggested }
  let cur = null;
  let pending = null;  // { key, promise } — the likely next card, prepared in the background
  let token = 0;       // guards against stale async loads
  let reviewed = 0;
  let mapCleanups = [];

  const names = deckIds.map(id => esc(Store.getDeck(id).name));
  app.innerHTML = `
    <div class="study">
      <header class="studybar">
        ${multi ? `<span><a href="#/" class="back">← Decks</a> <span class="muted small">Studying ${names.join(', ')}</span></span>`
          : `<a href="#/deck/${deckIds[0]}" class="back">← ${names[0]}</a>`}
        <span id="counts" class="muted"></span>
      </header>
      <div id="stage"></div>
    </div>`;
  const stage = $('#stage');
  const LOADING = '<div class="loading">Finding a photo…</div>';

  function clearMaps() {
    for (const f of mapCleanups) { try { f(); } catch { /* ignore */ } }
    mapCleanups = [];
  }

  function updateCounts() {
    let due = 0, fresh = 0, soon = 0;
    for (const id of deckIds) { const s = Scheduler.summary(id); due += s.due.length; fresh += s.newLeft; soon += s.soon.length; }
    $('#counts').innerHTML = `<span class="due">${due} due</span> · <span class="new">${fresh} new</span>` +
      (soon ? ` · ${soon} learning` : '') + ` · ${reviewed} done` +
      (navigator.onLine ? '' : ' · <span title="Showing photos saved on this device">offline</span>');
  }

  const freshCard = c => Object.assign({ deckId: c.deckId },
    Store.deckCards(c.deckId).find(x => x.taxonId === c.taxonId) || c);

  /**
   * Everything needed to show a card: taxon, photo(s) (downloads started), and map data.
   * A card's first showing uses INTRO_PHOTOS photos. If the last review was "Again", the same
   * photo(s) are shown again (a "retry").
   */
  async function prepare(card) {
    const deckId = card.deckId;
    const mode = modeOf(deckId);
    const showMap = Store.getDeck(deckId).showMap !== false;
    await ensureTaxa([card.taxonId]);
    const taxon = Store.getTaxon(card.taxonId);
    const spec = Filters.spec(deckId, card);
    const st = Scheduler.states(deckId).get(card.taxonId) || null;
    const intro = !st;
    let photos = [], info = null, repeat = false, retry = false;
    const last = st && st.lastReview;
    if (last && last.grade === 1 && last.obsId) {
      const got = await Promise.all((last.obsIds || [last.obsId]).map(o => Photos.byObs(spec, o).catch(() => null)));
      photos = got.filter(Boolean);
      if (photos.length) { retry = true; info = Photos.cachedInfo(spec); }
    }
    if (!photos.length) ({ photos, info, repeat } = await Photos.next(spec, { count: intro ? INTRO_PHOTOS : 1 }));
    const photo = photos[0] || null;
    if (photo) {
      photos.forEach(p => Photos.preload(p.url));
      Maps.prefetch(card.taxonId, photo, showMap && photos.length === 1); // fire and forget
      // Typed mode accepts more-specific answers (the species of a subspecies, etc.): get their names.
      const ids = [...new Set(photos.flatMap(p => specificIds(taxon, p)))];
      if (mode.id === 'typed' && ids.length) await NameCache.ensure(ids).catch(() => {});
    }
    return { card, deckId, key: Scheduler.keyOf(card), mode, showMap, taxon, spec, photos, photo, info, repeat,
      retry, intro, pendingFresh: !!(st && st.pendingFresh) && !retry };
  }

  /** Predict the next card and prepare it while the user looks at the current one. */
  function prepareNext() {
    if (!cur) return;
    const curKey = cur.key;
    const next = Scheduler.nextCard(deckIds, { avoid: curKey, skip: unavailable() });
    if (!next || Scheduler.keyOf(next) === curKey) { pending = null; return; }
    const key = Scheduler.keyOf(next);
    const promise = prepare(next).catch(() => null);
    pending = { key, promise };
    // Then warm the photo pool of the card after that, so it's quick too.
    promise.then(() => {
      const after = Scheduler.nextCard(deckIds, { skip: new Set([...unavailable(), key, curKey]) });
      if (after) ensureTaxa([after.taxonId]).then(() => Photos.warm(Filters.spec(after.deckId, after))).catch(() => {});
    });
  }

  async function loadNext(avoid = null) {
    const my = ++token;
    clearMaps();
    updateCounts();
    stage.onclick = null;
    let prepared = null;
    const p = pending;
    pending = null;
    if (p && p.key !== avoid && Scheduler.isAvailable(deckIds, p.key, { skip: unavailable() })) {
      stage.innerHTML = LOADING; // only visible if preparation hasn't finished yet
      prepared = await p.promise;
      if (my !== token) return;
    }
    if (!prepared) {
      let card = Scheduler.nextCard(deckIds, { avoid, skip: unavailable() });
      // Only held-back cards left: no point waiting, show them now.
      if (!card && held.size) { held.clear(); card = Scheduler.nextCard(deckIds, { avoid, skip }); }
      if (!card) return renderDone();
      return loadCard(card, my);
    }
    show(prepared);
  }

  /** Prepare a specific card and show it (also used to redo the current card after erasing a review). */
  async function loadCard(card, my = ++token) {
    clearMaps();
    stage.innerHTML = LOADING;
    let prepared;
    try { prepared = await prepare(card); }
    catch (e) {
      if (my !== token) return;
      stage.innerHTML = `<div class="panel"><p>${navigator.onLine ? `Couldn't load from iNaturalist: ${esc(e.message)}` : esc(e.message)}</p>
        <div class="row"><button class="primary" id="retry">Retry</button>
          <button id="skipErr">Skip this card for now</button></div></div>`;
      $('#retry').onclick = () => loadCard(card);
      $('#skipErr').onclick = () => { skip.add(Scheduler.keyOf(card)); loadNext(Scheduler.keyOf(card)); };
      return;
    }
    if (my === token) show(prepared);
  }

  function show(prepared) {
    prepared.card = freshCard(prepared.card);
    if (!prepared.photo) return renderNoPhoto(prepared.card, prepared.taxon, prepared.info);
    cur = Object.assign(prepared, { revealed: false });
    renderCard();
    prepareNext();
  }

  function setImage(img, photo) {
    if (Photos.isLoaded(photo.url) || !navigator.onLine) { // offline, only the saved (large) image is there
      img.src = photo.url;
    } else {
      // Not downloaded yet: show the smaller version immediately, swap in the large one when ready.
      img.src = photo.url.replace('/large.', '/medium.');
      Photos.preload(photo.url).then(ok => { if (ok && img.isConnected) img.src = photo.url; });
    }
  }

  const obsLink = (p, text) => `<a target="_blank" rel="noopener" href="https://www.inaturalist.org/observations/${p.obsId}"
    title="Opens the observation on iNaturalist (shows its identification)">${text}</a>`;

  /** Each new card starts at the top of the page, so the whole photo is in view. */
  const toTop = () => window.scrollTo({ top: 0, behavior: 'instant' });

  function renderCard() {
    clearMaps();
    toTop();
    stage.onclick = null;
    const { photos, photo, info, card, spec } = cur;
    const several = photos.length > 1;
    const withMap = cur.showMap && !several && photo.lat != null && Maps.available();
    const warnings = [];
    const filtered = !!Filters.clean(spec.eff);
    if (info && info.low && (!card.allowMultiPhoto || filtered)) {
      warnings.push(`<div class="warn" id="lowWarn">Only ${info.complete ? '' : 'about '}${info.estimate} eligible
        observation${info.estimate === 1 ? '' : 's'} ${filtered ? 'match this card’s photo filters' : 'exist for this taxon'}, so you'll see repeats.
        ${card.allowMultiPhoto ? '' : '<button data-act="broaden">Include multi-photo observations</button>'}
        ${filtered ? '<button data-act="unfilter">Remove photo filters for this card</button>' : ''}</div>`);
    }
    if (cur.retry) warnings.push(`<div class="note">${several ? 'Same photos' : 'Same photo'} as last time, since you missed ${several ? 'them' : 'it'}.</div>`);
    else if (cur.pendingFresh) warnings.push(`<div class="note">New photo. Identify this one correctly to finish learning this card for now.</div>`);
    else if (cur.intro && several) warnings.push(`<div class="note">New card: ${photos.length} photos of the same taxon.</div>`);
    else if (cur.repeat) warnings.push(`<div class="note">You've seen every available photo of this taxon; this one is a repeat.</div>`);

    const photoHtml = several
      ? `<div class="photo-grid">${photos.map((p, i) => `
          <figure class="photo">
            <div class="photo-box"><img data-i="${i}" alt="Photo ${i + 1} to identify"></div>
            <figcaption class="attrib">Photo ${esc(p.attribution)} · ${obsLink(p, 'observation ↗')} ·
              <button class="link small" data-act="badphoto" data-i="${i}" title="Hide this observation forever">bad photo</button></figcaption>
          </figure>`).join('')}</div>`
      : `<figure class="photo">
          <div class="photo-box"><img data-i="0" alt="Photo to identify"></div>
          <figcaption class="attrib">Photo ${esc(photo.attribution)} · ${obsLink(photo, 'observation on iNaturalist ↗')}</figcaption>
        </figure>`;

    stage.innerHTML = `
      ${photoHtml}
      ${warnings.join('')}
      <div id="cardNote">${noteHtml(card.note)}</div>
      <div class="qrow ${withMap ? 'with-map' : ''}">
        ${withMap ? '<div class="qmap-wrap"><div id="qmap" class="qmap"></div><div class="map-caption muted small"></div></div>' : ''}
        <div id="prompt" class="prompt"></div>
      </div>
      <div id="answer" class="answer" hidden></div>
      <div class="tools">
        ${several ? '' : '<button class="small" data-act="badphoto" data-i="0" title="Hide this observation forever (e.g. photo is unclear, shows a label, wrong subject)">Bad photo, don’t show again</button>'}
        <button class="small" data-act="skipcard">Skip this card for now</button>
        ${flagBtnHtml()}
        <button class="small" data-act="editcard" title="Change this card's photo filters without leaving the session">Edit card</button>
        <button class="small" data-act="removecard">Remove from deck</button>
      </div>
      <div id="editCard" class="panel editcard" hidden></div>`;

    $$('img[data-i]', stage).forEach(img => {
      const i = +img.dataset.i;
      img.onerror = () => {
        if (!navigator.onLine) return; // offline: not the photo's fault, so don't hide it forever
        Store.blockObservation(photos[i].obsId); replacePhoto(i);
      };
      setImage(img, photos[i]);
    });

    if (withMap) mapCleanups.push(Maps.questionMap($('#qmap'), photo));
    cur.mode.mount($('#prompt'), modeCtx());
  }

  const flagBtnHtml = () => cur.card.flagged
    ? '<button class="small flagbtn on" data-act="flag" title="Click to unflag" aria-pressed="true">⚑ Flagged</button>'
    : '<button class="small flagbtn" data-act="flag" title="Mark this card to look at later (see Flagged cards on the home page)" aria-pressed="false">⚐ Flag card</button>';

  function modeCtx() {
    return { taxon: cur.taxon, photo: cur.photo, photos: cur.photos, deckId: cur.deckId, escape: esc, reveal,
      answerGroups: answerGroups(cur.taxon, cur.photos, cur.spec.excluded, cur.card.names || []), lookupOthers };
  }

  /** Swap one photo of the current card for a different one (e.g. after flagging a bad one). */
  function replacePhoto(slot) {
    const c = cur;
    if (!c) return;
    const my = ++token;
    clearMaps();
    stage.innerHTML = '<div class="loading">Finding another photo…</div>';
    Photos.next(c.spec, { exclude: new Set(c.photos.map(p => p.obsId)) })
      .then(res => {
        if (my !== token) return;
        const photos = c.photos.slice();
        if (res.photo) photos[slot] = res.photo; else photos.splice(slot, 1);
        if (!photos.length) return renderNoPhoto(c.card, c.taxon, res.info);
        Photos.preload(photos[0].url);
        // A single missed photo that's replaced is no longer a retry; a set that keeps others still is.
        Object.assign(c, { photos, photo: photos[0], info: res.info, repeat: slot === 0 ? res.repeat : c.repeat,
          retry: c.retry && photos.length > 1, revealed: false });
        cur = c;
        renderCard();
      })
      .catch(e => { if (my === token) stage.innerHTML = `<div class="panel">${esc(e.message)}</div>`; });
  }

  /**
   * "Bad photo": hide it. Before the answer is revealed, just swap in another photo. After it's
   * revealed (you've guessed and seen the answer), ask whether that review should count: erasing
   * records nothing and moves on (the card comes back 0–5 minutes later); keeping leaves the grade buttons up.
   */
  async function badPhoto(slot) {
    const c = cur;
    Store.blockObservation(c.photos[slot].obsId);
    if (!c.revealed) return replacePhoto(slot);
    const erase = await askEraseReview();
    if (cur !== c || !erase) return; // navigated away meanwhile, or keeping it: grade as usual
    held.set(c.key, Date.now() + Math.random() * HOLD_MS);
    cur = null;
    loadNext(c.key);
  }

  function reveal({ suggested = null, feedbackHtml = '', answer = null } = {}) {
    if (cur.revealed) return;
    cur.revealed = true;
    cur.answer = answer;
    cur.revealedAt = Date.now();
    cur.suggested = suggested;
    const { taxon: t, photo, photos } = cur;
    const several = photos.length > 1;
    const obsTaxa = [...new Map(photos.filter(p => p.taxon && p.taxon.id !== t.id).map(p => [p.taxon.id, p.taxon])).values()];
    const previews = Scheduler.preview(cur.deckId, t.id, { retry: cur.retry });
    // Typed the name of another card in this deck: remember it with the review, and if these two
    // have been mixed up before, offer the practice game.
    cur.confusedWith = null;
    cur.practiceWith = null;
    const other = answer && answer.id && answer.id !== t.id && ['other', 'excluded'].includes(answer.result) ? answer.id : null;
    if (other && Store.getTaxon(other) && Store.deckCards(cur.deckId).some(c => c.taxonId === other)) {
      cur.confusedWith = other;
      const times = Practice.confusions(cur.deckId, t.id, other) + (cur.retry ? 0 : 1);
      if (times >= 2) cur.practiceWith = { id: other, times };
    }
    $('#prompt').querySelectorAll('button').forEach(b => { b.disabled = true; });
    // The answer takes the place of the prompt (and the small question map: the answer map below
    // shows the same location), so the name and grade buttons sit right under the photo.
    $('.qrow', stage).hidden = true;
    const ans = $('#answer');
    ans.hidden = false;
    ans.innerHTML = `
      ${feedbackHtml}
      ${cur.practiceWith ? `<div class="practice-offer small">You've mixed up ${esc(labelOf(t))} and
        ${esc(labelOf(Store.getTaxon(cur.practiceWith.id)))} ${cur.practiceWith.times} times.
        <button class="small" data-act="practice">Practice telling them apart <kbd>P</kbd></button></div>` : ''}
      <div class="reveal-name">${nameHtml(t)}</div>
      <div class="grades">${GRADE_LABELS.map((l, i) => `
        <button class="grade g${i + 1} ${suggested === i + 1 ? 'suggested' : ''}" data-grade="${i + 1}">
          <span>${l}</span><small>${previews[i]}</small><kbd>${i + 1}</kbd></button>`).join('')}</div>
      <div id="noteLink">${noteLinkHtml()}</div>
      <div class="details">
      <div class="muted small">${[t.order, t.family].filter(Boolean).map(esc).join(' › ')}</div>
      ${multi ? `<div class="muted small">Deck: ${esc(Store.getDeck(cur.deckId).name)}</div>` : ''}
      ${cur.spec.excluded.length ? `<div class="small fsum">Excluding ${cur.spec.excluded.map(Filters.taxonLabel).map(esc).join(', ')}
        (${cur.spec.excluded.length === 1 ? 'it has its' : 'they have their'} own card${cur.spec.excluded.length === 1 ? '' : 's'})</div>` : ''}
      ${Filters.summary(cur.spec.eff) ? `<div class="small fsum">Photos: ${esc(Filters.summary(cur.spec.eff))}</div>` : ''}
      ${obsTaxa.length ? `<div class="small">${several ? 'Observations include' : 'This observation'}: ${obsTaxa.map(o => nameHtml({ name: o.name, commonName: o.commonName })).join(', ')}</div>` : ''}
      <div class="links small">
        ${several ? '' : `<a target="_blank" rel="noopener" href="https://www.inaturalist.org/observations/${photo.obsId}">Observation ↗</a>`}
        <a target="_blank" rel="noopener" href="https://www.inaturalist.org/taxa/${t.id}">Taxon page ↗</a>
        ${allAboutBirdsUrl(t) ? `<a target="_blank" rel="noopener" href="${esc(allAboutBirdsUrl(t))}"
          title="This species on the Cornell Lab of Ornithology's All About Birds (mainly North American birds)">All About Birds ↗</a>` : ''}
        ${!several && photo.observedOn ? `<span class="muted">Observed ${esc(photo.observedOn)}</span>` : ''}
      </div>
      ${cur.retry ? '<p class="muted small">Getting this right brings the card back with a new photo in about a minute.</p>' : ''}
      </div>
      ${Maps.available() ? `<div class="amap-wrap"><div id="amap" class="amap"></div>
        <div class="map-legend small muted"></div></div>` : ''}`;
    // A first showing (several photos) gets iNat's plain taxon map; otherwise the photo's location is marked too.
    if (Maps.available()) mapCleanups.push(Maps.answerMap($('#amap'), t, several ? [] : photos));
    const focusBtn = $(`.grade[data-grade="${suggested || 3}"]`, ans);
    if (focusBtn) focusBtn.focus({ preventScroll: true });
    // Normally the buttons already fit on screen; in a very small window, scroll just enough to show them.
    $('.grades', ans).scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    // Offer the practice game in a popup. Said no: the button by the answer (or P) still opens it.
    if (cur.practiceWith) {
      const c = cur;
      askPractice(labelOf(t), labelOf(Store.getTaxon(c.practiceWith.id)), c.practiceWith.times).then(yes => {
        if (cur !== c) return;
        c.revealedAt = Date.now(); // the key that closed the popup doesn't also grade
        if (yes) practice();
      });
    }
  }

  /** Under the answer: a way to write or change the card's note (the note itself is by the photo). */
  const noteLinkHtml = () => `<button class="link small" data-act="editcard" data-focus="note">${cur.card.note ? 'Edit note' : '+ Add a note'}</button>`;

  function grade(g) {
    if (!cur || !cur.revealed) return;
    const rec = { deckId: cur.deckId, taxonId: cur.card.taxonId, grade: g, obsId: cur.photo.obsId, mode: cur.mode.id };
    if (cur.photos.length > 1) rec.obsIds = cur.photos.map(p => p.obsId);
    if (cur.retry) rec.retry = true;
    if (cur.confusedWith) rec.confusedWith = cur.confusedWith;
    Store.addReview(rec);
    reviewed++;
    const c = cur;
    cur = null;
    // Graded as right a typed name the card rejected: offer to accept that name from now on.
    if (g > 1 && c.answer && c.answer.rejected && c.answer.text) {
      const my = token;
      askAcceptName(c.answer.text, labelOf(c.taxon), c.answer).then(yes => {
        if (yes) {
          const snap = Store.snapshotCards(c.deckId, [c.card.taxonId]);
          if (acceptNameForCard(c.deckId, c.card.taxonId, c.answer.text)) {
            toast(`“${c.answer.text}” now counts as correct for “${labelOf(c.taxon)}”.`, () => Store.restoreCards(snap));
          }
        }
        if (my === token) loadNext(c.key);
      });
      return;
    }
    loadNext(c.key);
  }

  function renderNoPhoto(card, taxon, info) {
    cur = null;
    clearMaps();
    toTop();
    const deckId = card.deckId;
    const filtered = !!Filters.clean(Filters.spec(deckId, card).eff);
    stage.innerHTML = `<div class="panel">
      <p>No eligible photos found for ${taxon ? nameHtml(taxon) : 'this taxon'}
        ${card.allowMultiPhoto ? '' : 'among research-grade, single-photo observations with a CC0/CC BY/CC BY-NC license'}${filtered ? ' that match its photo filters' : ''}.</p>
      <div class="row">
        ${card.allowMultiPhoto ? '' : '<button class="primary" data-act="broaden-now">Include multi-photo observations</button>'}
        ${filtered ? '<button class="primary" data-act="unfilter-now">Remove photo filters for this card</button>' : ''}
        <button data-act="skip-now">Skip for this session</button>
        <button data-act="remove-now">Remove from deck</button>
      </div></div>`;
    stage.onclick = e => {
      const act = e.target.dataset.act;
      if (act === 'broaden-now') Store.updateCard(deckId, card.taxonId, { allowMultiPhoto: true });
      else if (act === 'unfilter-now') Store.updateCard(deckId, card.taxonId, { filters: NO_FILTERS });
      else if (act === 'skip-now') skip.add(Scheduler.keyOf(card));
      else if (act === 'remove-now') Store.removeCard(deckId, card.taxonId);
      else return;
      stage.onclick = null;
      loadNext();
    };
  }

  function renderDone() {
    cur = null;
    clearMaps();
    toTop();
    let nextDue = Infinity;
    const waiting = new Map(); // deckId → new cards held back by the daily limit
    for (const id of deckIds) {
      const st = Scheduler.states(id);
      const s = Scheduler.summary(id);
      for (const c of Store.deckCards(id)) { const x = st.get(c.taxonId); if (x && x.due < nextDue) nextDue = x.due; }
      if (s.fresh.length > s.newLeft) waiting.set(id, s.fresh.length - s.newLeft);
    }
    const more = [...waiting.values()].reduce((a, b) => a + b, 0);
    const take = Math.min(10, more);
    stage.innerHTML = `<div class="panel done">
      <h2>All done for now 🎉</h2>
      <p>${reviewed} review${reviewed === 1 ? '' : 's'} this session.</p>
      ${nextDue < Infinity ? `<p class="muted">Next card is due in ${FSRS.formatDelay(nextDue, Date.now())}.</p>` : ''}
      ${more > 0 ? `<p class="muted">${more} new card${more === 1 ? '' : 's'} waiting (daily limit reached).
        <button data-act="morenew">Study ${take} more new</button></p>` : ''}
      ${skip.size ? `<p class="muted">${skip.size} card(s) skipped this session.</p>` : ''}
      <a class="button primary" href="${multi ? '#/' : `#/deck/${deckIds[0]}`}">Back to ${multi ? 'decks' : 'deck'}</a></div>`;
    const b = $('[data-act=morenew]', stage);
    if (b) b.onclick = () => {
      // Share the extra new cards out between the decks that have some waiting, in turn.
      const add = new Map();
      for (let left = take; left > 0;) {
        for (const [id, n] of waiting) {
          if (left > 0 && (add.get(id) || 0) < n) { add.set(id, (add.get(id) || 0) + 1); left--; }
        }
      }
      for (const [id, n] of add) Store.updateDeck(id, { newPerDay: Store.getDeck(id).newPerDay + n });
      loadNext();
    };
  }

  /** One of a first showing's photos, full screen. Click, tap or Esc closes it. */
  /** The practice game for the card on screen and the one whose name you typed. Grade the card after. */
  function practice() {
    const c = cur;
    if (!c || !c.practiceWith) return;
    Practice.open(c.deckId, c.card.taxonId, c.practiceWith.id).then(() => {
      if (cur === c) c.revealedAt = Date.now(); // the key that closed the game doesn't also grade
    });
  }

  function showFullPhoto(img) {
    const dlg = document.createElement('dialog');
    dlg.className = 'lightbox';
    const big = document.createElement('img');
    big.src = img.currentSrc || img.src;
    big.alt = img.alt;
    dlg.appendChild(big);
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    dlg.onclick = () => dlg.close();
    dlg.showModal();
  }

  // --- event wiring ---
  stage.addEventListener('click', e => {
    const gridImg = e.target.closest('.photo-grid img');
    if (gridImg && cur) return showFullPhoto(gridImg);
    const btn = e.target.closest('button');
    if (!btn || !cur) return;
    if (btn.dataset.grade) return grade(+btn.dataset.grade);
    switch (btn.dataset.act) {
      case 'broaden':
        Store.updateCard(cur.deckId, cur.card.taxonId, { allowMultiPhoto: true });
        cur.card.allowMultiPhoto = true;
        $('#lowWarn').innerHTML = 'Done. Multi-photo observations will be included from the next review of this card.';
        break;
      case 'unfilter':
        Store.updateCard(cur.deckId, cur.card.taxonId, { filters: NO_FILTERS });
        $('#lowWarn').innerHTML = 'Done. This card ignores photo filters from its next review (it still excludes taxa that have their own cards).';
        break;
      case 'badphoto':
        badPhoto(+btn.dataset.i || 0);
        break;
      case 'practice':
        practice();
        break;
      case 'skipcard':
        skip.add(cur.key);
        loadNext(cur.key);
        break;
      case 'flag':
        cur.card.flagged = cur.card.flagged ? null : Date.now();
        Store.updateCard(cur.deckId, cur.card.taxonId, { flagged: cur.card.flagged });
        btn.outerHTML = flagBtnHtml();
        break;
      case 'editcard':
        toggleEditCard(btn.dataset.focus === 'note');
        break;
      case 'removecard': {
        const c = cur;
        const snap = Store.snapshotCards(c.deckId, [c.card.taxonId]);
        Store.removeCard(c.deckId, c.card.taxonId);
        toast(`Removed “${labelOf(c.taxon)}” from “${Store.getDeck(c.deckId).name}”.`, () => Store.restoreCards(snap));
        loadNext(c.key);
        break;
      }
    }
  });

  /** Inline editor for the current card: its note, photo filters and multi-photo observations. */
  function toggleEditCard(toNote = false) {
    const box = $('#editCard');
    if (!box.hidden && toNote) { $('[data-edit=note]', box).focus(); return; }
    if (!box.hidden) { box.hidden = true; box.innerHTML = ''; return; }
    const c = cur;
    const card = freshCard(c.card);
    box.hidden = false;
    box.innerHTML = `<h3>Edit “${esc(labelOf(c.taxon))}”</h3>
      <label class="small">Note: a clue the photo may not give (voice, behavior, habitat, range…).
        Shown with the photo while you identify it, and in the practice game's comparison.
        <textarea rows="3" maxlength="2000" data-edit="note"></textarea></label>
      <div class="fe-host"></div>
      <label class="small"><input type="checkbox" data-edit="multi" ${card.allowMultiPhoto ? 'checked' : ''}>
        Also use observations with more than one photo</label>
      <div class="small" data-edit="names"></div>
      <div class="row"><button class="primary small" data-edit="save">Save</button>
        <button class="small" data-edit="cancel">Cancel</button></div>
      <p class="muted small">Changes to photos apply from this card's next review.</p>`;
    $('[data-edit=note]', box).value = card.note || '';
    if (toNote) { $('[data-edit=note]', box).focus(); box.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
    // Names you chose to accept for this card when typing (removable here).
    const names = (card.names || []).slice();
    const drawNames = () => {
      $('[data-edit=names]', box).innerHTML = names.length ? `Also accepted when typing: ${names.map((n, i) =>
        `<span class="nowrap">“${esc(n)}” <button type="button" class="link" data-edit="rmname" data-i="${i}"
          aria-label="Stop accepting ${esc(n)}" title="Stop accepting this name">✕</button></span>`).join(', ')}` : '';
    };
    drawNames();
    const ed = filterEditor($('.fe-host', box), card.filters, {
      taxon: c.taxon, deckFilters: Store.getDeck(c.deckId).filters,
    });
    box.onclick = e => {
      const act = e.target.dataset.edit;
      if (act === 'cancel') { box.hidden = true; box.innerHTML = ''; }
      else if (act === 'rmname') { names.splice(+e.target.dataset.i, 1); drawNames(); }
      else if (act === 'save') {
        const snap = Store.snapshotCards(c.deckId, [card.taxonId]);
        const multi = $('[data-edit=multi]', box).checked;
        const note = cleanNote($('[data-edit=note]', box).value);
        Store.updateCard(c.deckId, card.taxonId, { filters: ed.get(), allowMultiPhoto: multi,
          names: names.length ? names : undefined, note });
        c.card.allowMultiPhoto = multi;
        c.card.names = names.length ? names : undefined;
        c.card.note = note;
        box.hidden = true; box.innerHTML = '';
        const showNote = () => {
          if (cur !== c || !$('#cardNote')) return;
          $('#cardNote').innerHTML = noteHtml(c.card.note);
          if ($('#noteLink')) $('#noteLink').innerHTML = noteLinkHtml();
        };
        showNote();
        toast(`Saved changes to “${labelOf(c.taxon)}”. Changes to photos apply from its next review.`, () => {
          Store.restoreCards(snap);
          c.card.note = (freshCard(c.card) || {}).note;
          showNote();
        });
      }
    };
  }

  function onKey(e) {
    if (!cur || e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.querySelector('dialog[open]')) return; // the dialog handles its own keys
    if (e.target.closest && e.target.closest('#editCard')) return; // typing or clicking in the card editor
    const inField = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
    if (!cur.revealed) {
      if (!inField && cur.mode.onKey && cur.mode.onKey(e, modeCtx())) e.preventDefault();
      return;
    }
    if (Date.now() - cur.revealedAt < 250) return; // avoid double-Enter accidents
    if ((e.key === 'p' || e.key === 'P') && cur.practiceWith) { e.preventDefault(); practice(); }
    else if (/^[1-4]$/.test(e.key)) { e.preventDefault(); grade(+e.key); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); grade(cur.suggested || 3); }
  }
  document.addEventListener('keydown', onKey);
  refreshView = () => updateCounts();
  viewCleanup = () => {
    document.removeEventListener('keydown', onKey);
    token++; cur = null; clearMaps();
    $$('dialog.dialog, dialog.lightbox, dialog.practice').forEach(d => d.close());
  };

  // Exclusions need every card's ancestry; older cached taxa lack it (fetched once, then synced).
  // Lookalike data isn't waited for (see prefetchLookalikes).
  const startToken = token;
  stage.innerHTML = LOADING;
  (async () => {
    await ensureTaxa(deckIds.flatMap(id => Store.deckCards(id).map(c => c.taxonId))).catch(() => {});
    if (token === startToken) loadNext();
  })();
}

route();
showStorageProblem(Store.problem());

// Offline support and "install as an app" (needs https or localhost, so not when opened from disk).
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  navigator.serviceWorker.register('sw.js').catch(e => console.warn('Offline support unavailable:', e));
}
