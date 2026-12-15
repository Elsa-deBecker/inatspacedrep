// Storage layer. EVERYTHING the app persists goes through this module, so that
// swapping localStorage for a sync backend later only means changing this file.
//
// Data model (designed to merge cleanly across devices):
//   decks:    { [deckId]: { id, name, mode, newPerDay, updatedAt, deleted?, filters?,
//                           cards: { [taxonId]: { addedAt, updatedAt, removed?, allowMultiPhoto?, filters?, flagged?,
//                                                       suspended?, resetAt?, names?, note? } } } }
//             (names: extra answers the user chose to accept for this card in typed mode;
//              note: the user's own text about the taxon, shown with the photo as a clue and in the practice game)
//             (suspended: left out of study; resetAt: reviews up to this time are ignored, i.e. progress reset)
//             (filters: photo filters, see filters.js)
//             → merged last-write-wins per deck field-group and per card.
//   reviews:  append-only log [{ id, deckId, taxonId, ts, grade, obsId, obsIds?, retry?, mode, confusedWith? }]
//             (obsIds: all photos shown, when more than one; retry: the photo was a re-show of one just missed;
//              confusedWith: in typed mode, the other card in the deck whose name was typed)
//             → merged by union on id. Card schedules are DERIVED from this log.
//   blocked:  { [obsId]: { ts } }  photos the user flagged as unusable (union-merged)
//   taxa:     { [taxonId]: taxon metadata } — a cache of iNat data, refetchable
//   settings: { locale, updatedAt }
// The taxa cache is saved under its own key (TAXA_KEY), so the review log, which is rewritten
// after every review, doesn't drag it along, and so it can be dropped if storage fills up.
// Photo pools (big, purely a cache) are kept under separate keys and never exported.
'use strict';

const Store = (() => {
  const KEY = 'inatsr.data.v1';
  const TAXA_KEY = 'inatsr.taxa.v1';
  const CACHE_PREFIX = 'inatsr.cache.';
  const QUOTA_CHARS = 5e6; // browsers allow roughly 5 million characters of localStorage per site
  const listeners = new Set();
  const problemListeners = new Set();
  let taxaDirty = false;   // the taxa cache changed since it was last written
  let problem = null;      // null, or 'full' when the main data couldn't be saved

  const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
    : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2));

  function emptyData() {
    return { version: 1, decks: {}, reviews: [], blocked: {}, taxa: {},
      settings: { locale: 'en', updatedAt: 0 } };
  }

  function load() {
    const d = emptyData();
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) Object.assign(d, JSON.parse(raw));
    } catch (e) { console.error('Failed to load data', e); }
    if (!d.taxa) d.taxa = {};
    // Older versions kept the taxa inside the main data: write them out to their own key next save.
    if (Object.keys(d.taxa).length) taxaDirty = true;
    try {
      const raw = localStorage.getItem(TAXA_KEY);
      if (raw) Object.assign(d.taxa, JSON.parse(raw));
    } catch (e) { console.error('Failed to load taxa', e); }
    return d;
  }

  let data = load();

  function setProblem(p) {
    if (p === problem) return;
    problem = p;
    problemListeners.forEach(fn => fn(problem));
  }

  /**
   * Write the main data (decks, reviews, settings), freeing space as needed: first old photo
   * pools, then the rest of the cache, then the taxa cache. All of those can be fetched again
   * from iNat; reviews can't. Returns false if it still doesn't fit.
   */
  function writeMain(raw) {
    try { setRoomy(KEY, raw); return true; } catch { /* still full */ }
    clearPhotoCaches('');
    try { localStorage.setItem(KEY, raw); return true; } catch { /* still full */ }
    localStorage.removeItem(TAXA_KEY);
    taxaDirty = true;
    try { localStorage.setItem(KEY, raw); return true; } catch { return false; }
  }

  function save() {
    // JSON.stringify leaves out undefined values, so this is the data without the taxa.
    const ok = writeMain(JSON.stringify(Object.assign({}, data, { taxa: undefined })));
    if (taxaDirty) {
      try { setRoomy(TAXA_KEY, JSON.stringify(data.taxa)); taxaDirty = false; }
      catch { /* no room: they're refetched if needed, and we try again on the next save */ }
    }
    // When the main data doesn't fit, the change still lives in memory (and is synced if sync
    // is on), but it would be lost on reload: the UI warns about this.
    if (!ok) console.error('Storage is full: could not save data');
    setProblem(ok ? null : 'full');
    listeners.forEach(fn => fn());
  }

  /** Characters used in localStorage: { data, taxa, cache, total, quota }. */
  function usage() {
    const u = { data: 0, taxa: 0, cache: 0, total: 0, quota: QUOTA_CHARS };
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const n = k.length + (localStorage.getItem(k) || '').length;
      u.total += n;
      if (k === KEY) u.data += n;
      else if (k === TAXA_KEY) u.taxa += n;
      else if (k.startsWith(CACHE_PREFIX)) u.cache += n;
    }
    return u;
  }

  // ---------- decks & cards ----------
  function listDecks() {
    return Object.values(data.decks).filter(d => !d.deleted)
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  const getDeck = id => (data.decks[id] && !data.decks[id].deleted) ? data.decks[id] : null;

  function createDeck(name) {
    const now = Date.now();
    const deck = { id: uuid(), name, mode: 'self', newPerDay: 20, showMap: true, order: 'random',
      createdAt: now, updatedAt: now, cards: {} };
    data.decks[deck.id] = deck;
    save();
    return deck;
  }

  function updateDeck(id, patch) {
    const d = data.decks[id];
    Object.assign(d, patch, { updatedAt: Date.now() });
    save();
  }

  const deleteDeck = id => updateDeck(id, { deleted: true });

  /** Active (non-removed) card entries of a deck as [{taxonId, ...entry}]. */
  function deckCards(deckId) {
    const d = getDeck(deckId);
    if (!d) return [];
    return Object.entries(d.cards).filter(([, c]) => !c.removed)
      .map(([taxonId, c]) => Object.assign({ taxonId: Number(taxonId) }, c));
  }

  /**
   * Add cards with the given photo filters. Taxa already in the deck are left alone; those whose
   * current filters differ are returned as `conflicts` so the UI can ask what to do.
   */
  function addCards(deckId, taxonIds, filters = null) {
    const d = data.decks[deckId];
    const now = Date.now();
    let added = 0;
    const conflicts = [];
    for (const id of taxonIds) {
      const c = d.cards[id];
      if (c && !c.removed) {
        if (!Filters.same(c.filters, filters)) conflicts.push(Number(id));
        continue;
      }
      d.cards[id] = { addedAt: now, updatedAt: now, allowMultiPhoto: c ? !!c.allowMultiPhoto : false };
      if (c && c.resetAt) d.cards[id].resetAt = c.resetAt; // a re-added card keeps its earlier reset
      if (Filters.clean(filters)) d.cards[id].filters = Filters.clean(filters);
      added++;
    }
    if (added) save();
    return { added, conflicts };
  }

  function updateCard(deckId, taxonId, patch) {
    const c = data.decks[deckId].cards[taxonId];
    Object.assign(c, patch, { updatedAt: Date.now() });
    save();
  }
  const removeCard = (deckId, taxonId) => updateCard(deckId, taxonId, { removed: true });

  /** Same patch on several cards, saved once. */
  function updateCards(deckId, taxonIds, patch) {
    const d = data.decks[deckId];
    const now = Date.now();
    for (const id of taxonIds) if (d.cards[id]) Object.assign(d.cards[id], patch, { updatedAt: now });
    save();
  }

  // ---------- undo support ----------
  /** Copies of card entries as they are now (entry null if the deck has no such card), for restoreCards. */
  function snapshotCards(deckId, taxonIds) {
    const d = data.decks[deckId];
    return taxonIds.map(id => ({ deckId, taxonId: Number(id),
      entry: d && d.cards[id] ? JSON.parse(JSON.stringify(d.cards[id])) : null }));
  }
  /** Put cards back the way a snapshot recorded them (newer timestamp, so the restore wins when syncing). */
  function restoreCards(snaps) {
    const now = Date.now();
    for (const { deckId, taxonId, entry } of snaps) {
      const d = data.decks[deckId];
      if (!d) continue;
      if (entry) d.cards[taxonId] = Object.assign({}, entry, { updatedAt: now });
      else if (d.cards[taxonId]) d.cards[taxonId] = Object.assign({}, d.cards[taxonId], { removed: true, updatedAt: now });
    }
    save();
  }

  /** Card settings that travel with a card when it's moved, copied or duplicated. */
  const portable = c => {
    const out = { allowMultiPhoto: !!c.allowMultiPhoto };
    for (const k of ['filters', 'suspended', 'flagged', 'names', 'note']) if (c[k]) out[k] = JSON.parse(JSON.stringify(c[k]));
    return out;
  };

  /**
   * Move or copy cards to another deck. Moving brings the card's review history (copied into the
   * target deck) and removes it from the source; copying starts it fresh. Cards already in the
   * target deck are skipped. Returns { done, skipped } (taxon ids).
   */
  function transferCards(fromId, toId, taxonIds, { move }) {
    const from = data.decks[fromId], to = data.decks[toId];
    const now = Date.now();
    const done = [], skipped = [];
    for (const id of taxonIds) {
      const src = from.cards[id];
      if (!src || src.removed) continue;
      if (to.cards[id] && !to.cards[id].removed) { skipped.push(Number(id)); continue; }
      const card = Object.assign({ addedAt: now, updatedAt: now }, portable(src));
      if (move) {
        const have = new Set(data.reviews.filter(r => r.deckId === toId && r.taxonId === Number(id)).map(r => r.ts));
        for (const r of data.reviews.filter(r => r.deckId === fromId && r.taxonId === Number(id) && r.ts > (src.resetAt || 0))) {
          if (!have.has(r.ts)) data.reviews.push(Object.assign({}, r, { id: uuid(), deckId: toId }));
        }
        from.cards[id] = Object.assign({}, src, { removed: true, updatedAt: now });
      } else {
        card.resetAt = now; // a fresh start, even if the target deck once had this card
      }
      to.cards[id] = card;
      done.push(Number(id));
    }
    data.reviews.sort((a, b) => a.ts - b.ts);
    save();
    return { done, skipped };
  }

  /** New deck with the same settings and cards (card settings kept, no review history, no flags). */
  function duplicateDeck(id) {
    const src = data.decks[id];
    const now = Date.now();
    const copy = JSON.parse(JSON.stringify(src));
    Object.assign(copy, { id: uuid(), name: `${src.name} (copy)`, createdAt: now, updatedAt: now, cards: {} });
    delete copy.deleted;
    for (const [tid, c] of Object.entries(src.cards)) {
      if (c.removed) continue;
      const card = Object.assign({ addedAt: c.addedAt || now, updatedAt: now }, portable(c));
      delete card.flagged;
      copy.cards[tid] = card;
    }
    data.decks[copy.id] = copy;
    save();
    return copy;
  }

  // ---------- reviews ----------
  function addReview(r) {
    const rec = Object.assign({ id: uuid(), ts: Date.now() }, r);
    data.reviews.push(rec);
    save();
    return rec;
  }
  const reviewsFor = deckId => data.reviews.filter(r => r.deckId === deckId);
  const allReviews = () => data.reviews;

  // ---------- blocked photos ----------
  function blockObservation(obsId) { data.blocked[obsId] = { ts: Date.now() }; save(); }
  const isBlocked = obsId => !!data.blocked[obsId];

  // ---------- taxa cache ----------
  const getTaxon = id => data.taxa[id] || null;
  const allTaxa = () => Object.values(data.taxa);
  function putTaxa(list) { for (const t of list) data.taxa[t.id] = t; taxaDirty = true; save(); }

  // ---------- settings ----------
  const getSettings = () => data.settings;
  function updateSettings(patch) { Object.assign(data.settings, patch, { updatedAt: Date.now() }); save(); }

  // ---------- photo pool cache (not synced) ----------
  function getCache(key) {
    try { const raw = localStorage.getItem(CACHE_PREFIX + key); return raw ? JSON.parse(raw) : null; }
    catch { return null; }
  }
  function setCache(key, value) {
    try { setRoomy(CACHE_PREFIX + key, JSON.stringify(value)); } catch { /* still no room: give up quietly */ }
  }

  /**
   * When storage is full, make room by deleting the least recently used photo pool. Pools are
   * the bulk of what's stored but cheap to rebuild (one request the next time that card comes
   * up). Everything else in the cache (lookalike data, places, maps, names) is small and slower
   * to rebuild, so it's never deleted to make room. Returns false if there's no pool left.
   */
  function evictOldestPool() {
    let oldest = null, oldestTs = Infinity;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(CACHE_PREFIX + 'pool')) continue;
      // Read the timestamp without parsing the whole pool (they can be ~100 KB each).
      const raw = localStorage.getItem(k) || '';
      const m = raw.match(/"usedAt":(\d+)/) || raw.match(/"createdAt":(\d+)/);
      const ts = m ? +m[1] : 0;
      if (ts < oldestTs) { oldestTs = ts; oldest = k; }
    }
    if (!oldest) return false;
    localStorage.removeItem(oldest);
    return true;
  }

  /** localStorage.setItem that deletes old photo pools, one at a time, until the value fits. Throws if it never does. */
  function setRoomy(k, raw) {
    for (;;) {
      try { localStorage.setItem(k, raw); return; }
      catch (e) { if (!evictOldestPool()) throw e; }
    }
  }
  function clearPhotoCaches(prefix = '') {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith(CACHE_PREFIX + prefix)) localStorage.removeItem(k);
    }
  }
  // Drop pools in older formats ("pool." lacked locations, "pool2." lacked filters and
  // the ancestry needed to accept more-specific answers). They're refetched as needed.
  try { clearPhotoCaches('pool.'); clearPhotoCaches('pool2.'); } catch { /* ignore */ }

  // ---------- export / import / merge ----------
  function exportJSON() {
    return JSON.stringify(Object.assign({ exportedAt: new Date().toISOString() }, data), null, 1);
  }

  /** Merge another device's export into ours. Safe to run repeatedly. */
  function mergeJSON(text) {
    const other = JSON.parse(text);
    if (!other || other.version !== 1) throw new Error('Not a recognized export file.');
    const stats = { decks: 0, reviews: 0 };

    for (const [id, od] of Object.entries(other.decks || {})) {
      const mine = data.decks[id];
      if (!mine) { data.decks[id] = od; stats.decks++; continue; }
      const cards = Object.assign({}, mine.cards);
      for (const [tid, oc] of Object.entries(od.cards || {})) {
        if (!cards[tid] || (oc.updatedAt || 0) > (cards[tid].updatedAt || 0)) cards[tid] = oc;
      }
      const winner = (od.updatedAt || 0) > (mine.updatedAt || 0) ? od : mine;
      data.decks[id] = Object.assign({}, winner, { cards });
    }

    const have = new Set(data.reviews.map(r => r.id));
    for (const r of other.reviews || []) {
      if (!have.has(r.id)) { data.reviews.push(r); stats.reviews++; }
    }
    data.reviews.sort((a, b) => a.ts - b.ts);

    Object.assign(data.blocked, other.blocked || {});
    for (const [id, t] of Object.entries(other.taxa || {})) {
      if (!data.taxa[id] || (t.fetchedAt || 0) > (data.taxa[id].fetchedAt || 0)) { data.taxa[id] = t; taxaDirty = true; }
    }
    if ((other.settings?.updatedAt || 0) > (data.settings.updatedAt || 0)) data.settings = other.settings;
    save();
    return stats;
  }

  const onChange = fn => { listeners.add(fn); return () => listeners.delete(fn); };

  return {
    listDecks, getDeck, createDeck, updateDeck, deleteDeck,
    deckCards, addCards, updateCard, updateCards, removeCard,
    snapshotCards, restoreCards, transferCards, duplicateDeck,
    addReview, reviewsFor, allReviews,
    blockObservation, isBlocked,
    getTaxon, allTaxa, putTaxa, getSettings, updateSettings,
    getCache, setCache, clearPhotoCaches,
    exportJSON, mergeJSON, onChange, usage,
    problem: () => problem,
    onProblem: fn => { problemListeners.add(fn); return () => problemListeners.delete(fn); },
  };
})();
