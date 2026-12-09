// Derives card schedules from the review log and decides what to show next.
'use strict';

const Scheduler = (() => {
  const LEARN_AHEAD_MS = 20 * 60 * 1000;
  const RETRY_MS = 60 * 1000; // after a re-shown (missed) photo, a fresh photo follows this soon

  /**
   * Apply one review to a card's state.
   * After a miss, the card comes back with the same photo (a "retry"). Retries are practice:
   * they don't change the memory model, and the card stays in learning, due again in a minute.
   * The card only leaves learning once you identify it correctly the first time you see a new
   * photo (pendingFresh tracks that a fresh-photo success is still owed).
   */
  function applyReview(prev, r, p = FSRS.params(Store.getSettings())) {
    let next;
    if (prev && r.retry) {
      next = Object.assign({}, prev, { due: r.ts + RETRY_MS, phase: 'learning', reps: prev.reps + 1, pendingFresh: true });
    } else {
      next = FSRS.review(prev, r.grade, r.ts, p);
      next.pendingFresh = r.grade === 1;
    }
    next.firstTs = prev ? prev.firstTs : r.ts;
    next.lastReview = r;
    return next;
  }

  /**
   * taxonId → FSRS state (plus firstTs, lastReview, pendingFresh), replayed from the deck's review log.
   * Reviews from before a card's progress reset (card.resetAt) are ignored.
   */
  function states(deckId) {
    const map = new Map();
    const deck = Store.getDeck(deckId);
    const resetAt = id => (deck && deck.cards[id] && deck.cards[id].resetAt) || 0;
    const revs = Store.reviewsFor(deckId).filter(r => r.ts > resetAt(r.taxonId)).sort((a, b) => a.ts - b.ts);
    const p = FSRS.params(Store.getSettings()); // the user's retention and (if fitted) their own FSRS weights
    for (const r of revs) map.set(r.taxonId, applyReview(map.get(r.taxonId) || null, r, p));
    return map;
  }

  /** Deterministic pseudo-random rank: shuffles cards differently each day, but stably within a day. */
  function dailyRank(taxonId, day) {
    let h = (taxonId * 2654435761 ^ Math.floor(day / 3600000)) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
    return (h ^ (h >>> 16)) >>> 0;
  }

  const SIMILAR_SLACK = 4; // a day's new cards may land this far over or under the limit

  /**
   * "Similar together": order new cards in lookalike groups and decide how many to introduce
   * today. A group started today is always finished. Other groups are added whole, in daily
   * random order, until the day reaches the limit, skipping groups that would overshoot by more
   * than SIMILAR_SLACK. If that leaves the day more than SIMILAR_SLACK short, the group that
   * lands closest to the limit is added. Returns { fresh, newLeft, groupOf }.
   */
  function planSimilar(deckId, cards, st, today, limit, rank) {
    const introducedToday = cards.filter(c => { const s = st.get(c.taxonId); return s && s.firstTs >= today; });
    const freshCards = cards.filter(c => !st.get(c.taxonId));
    const byId = new Map(cards.map(c => [c.taxonId, c]));
    const startedToday = new Set(introducedToday.map(c => c.taxonId));
    const groups = Similar.groups(deckId, [...introducedToday, ...freshCards].map(c => c.taxonId));

    const groupOf = new Map();
    const mandatory = [], open = [];
    for (const g of groups) {
      for (const id of g) groupOf.set(id, g);
      const freshPart = g.filter(id => !st.get(id)).map(id => byId.get(id)).sort((a, b) => rank(a) - rank(b));
      if (!freshPart.length) continue;
      (g.some(id => startedToday.has(id)) ? mandatory : open).push(freshPart);
    }
    open.sort((a, b) => rank(a[0]) - rank(b[0]));

    let total = introducedToday.length + mandatory.reduce((n, g) => n + g.length, 0);
    const chosen = new Set();
    if (limit > 0) {
      for (const g of open) {
        if (total >= limit) break;
        if (total + g.length <= limit + SIMILAR_SLACK) { chosen.add(g); total += g.length; }
      }
      const rest = open.filter(g => !chosen.has(g));
      if (rest.length && (total < limit - SIMILAR_SLACK || total === 0)) {
        const best = rest.reduce((b, g) => Math.abs(total + g.length - limit) < Math.abs(total + b.length - limit) ? g : b);
        // Take it if it brings the day closer to the limit, or if nothing would be introduced otherwise.
        if (Math.abs(total + best.length - limit) < limit - total || total === 0) chosen.add(best);
      }
    }
    const today_ = [...mandatory.flat(), ...open.filter(g => chosen.has(g)).flat()];
    const later = open.filter(g => !chosen.has(g)).flat();
    return { fresh: [...today_, ...later], newLeft: today_.length, groupOf };
  }

  function summary(deckId, now = Date.now()) {
    const deck = Store.getDeck(deckId);
    const random = !deck || deck.order !== 'added';
    const today = FSRS.dayStart(now);
    const rank = c => dailyRank(c.taxonId, today);
    const all = Store.deckCards(deckId);
    const cards = all.filter(c => !c.suspended); // suspended cards stay in the deck but never come up
    const st = states(deckId);
    let introducedToday = 0;
    for (const s of st.values()) if (s.firstTs >= today) introducedToday++;

    const learning = [], due = [], soon = [], fresh = [];
    for (const c of cards) {
      const s = st.get(c.taxonId);
      if (!s) fresh.push(c);
      else if (s.due <= now) (s.phase === 'learning' ? learning : due).push(Object.assign({ state: s }, c));
      else if (s.phase === 'learning' && s.due <= now + LEARN_AHEAD_MS) soon.push(Object.assign({ state: s }, c));
    }
    learning.sort((a, b) => a.state.due - b.state.due);
    soon.sort((a, b) => a.state.due - b.state.due);
    if (random) {
      due.sort((a, b) => rank(a) - rank(b));
      fresh.sort((a, b) => rank(a) - rank(b));
    } else {
      due.sort((a, b) => a.state.due - b.state.due);
      fresh.sort((a, b) => a.addedAt - b.addedAt || a.taxonId - b.taxonId);
    }
    const limit = deck ? deck.newPerDay : 20;
    let newLeft = Math.min(fresh.length, Math.max(0, limit - introducedToday));
    let freshOrdered = fresh, groupOf = null;
    if (deck && deck.order === 'similar') {
      ({ fresh: freshOrdered, newLeft, groupOf } = planSimilar(deckId, cards, st, today, limit, rank));
    }
    // `due` in the returned summary includes learning cards (they come first).
    return { due: [...learning, ...due], learning, reviews: due, soon, fresh: freshOrdered, newLeft, groupOf,
      states: st, total: all.length, suspended: all.length - cards.length };
  }

  // ---------- choosing cards (one or several decks) ----------
  // A study session can span several decks. Cards are identified by key "deckId:taxonId",
  // since the same taxon can be a separate card in two decks.
  const keyOf = c => `${c.deckId}:${c.taxonId}`;

  /** Round-robin merge, so each deck's own order is kept and decks take turns. */
  function interleave(lists) {
    const out = [];
    for (let i = 0; lists.some(l => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
    return out;
  }

  /** The session queues for a set of decks. Every card gets its deckId. */
  function queues(deckIds, skip, now) {
    const learning = [], reviews = [], soon = [], fresh = [];
    for (const deckId of deckIds) {
      const s = summary(deckId, now);
      const tag = c => Object.assign({ deckId }, c);
      const keep = c => !skip.has(keyOf(c));
      learning.push(...s.learning.map(tag).filter(keep));
      soon.push(...s.soon.map(tag).filter(keep));
      reviews.push(s.reviews.map(tag).filter(keep));
      fresh.push(s.fresh.map(tag).filter(keep).slice(0, s.newLeft));
    }
    learning.sort((a, b) => a.state.due - b.state.due);
    soon.sort((a, b) => a.state.due - b.state.due);
    return { learning, reviews: interleave(reviews), soon, fresh: interleave(fresh) };
  }

  const deckList = d => Array.isArray(d) ? d : [d];

  /**
   * Next card to study (with its deckId), or null.
   * deckIds: one deck id or an array of them.
   * avoid: key ("deckId:taxonId") just shown (not repeated back-to-back if there's an alternative).
   * skip: Set of keys to leave out for this session.
   */
  function nextCard(deckIds, { avoid = null, skip = new Set() } = {}, now = Date.now()) {
    const { learning, reviews, soon, fresh: freshAvail } = queues(deckList(deckIds), skip, now);

    // Failed cards that are due again come first.
    const lists = [learning];
    if (reviews.length && freshAvail.length) {
      // Mix new cards in among reviews proportionally.
      const pNew = freshAvail.length / (freshAvail.length + reviews.length);
      lists.push(...(Math.random() < pNew ? [freshAvail, reviews] : [reviews, freshAvail]));
    } else {
      lists.push(reviews, freshAvail);
    }
    lists.push(soon);
    const nonEmpty = lists.filter(l => l.length);
    for (const l of nonEmpty) {
      const c = l.find(x => keyOf(x) !== avoid);
      if (c) return c;
    }
    return nonEmpty.length ? nonEmpty[0][0] : null;
  }

  /**
   * Is this card a legitimate thing to show right now? Used to decide whether a card that was
   * prepared in advance can be shown. False if some *other* failed card is waiting, so those
   * still take priority.
   */
  function isAvailable(deckIds, key, { skip = new Set() } = {}, now = Date.now()) {
    if (skip.has(key)) return false;
    const q = queues(deckList(deckIds), skip, now);
    const is = c => keyOf(c) === key;
    if (q.learning.length && !q.learning.some(is)) return false;
    return q.learning.some(is) || q.reviews.some(is) || q.fresh.some(is);
  }

  /** For each grade, a label of when the card would be due next. retry: the photo is a re-show of a missed one. */
  function preview(deckId, taxonId, { retry = false } = {}, now = Date.now()) {
    const st = states(deckId).get(taxonId) || null;
    return [1, 2, 3, 4].map(grade => FSRS.formatDelay(applyReview(st, { grade, ts: now, retry }).due, now));
  }

  return { states, summary, nextCard, isAvailable, preview, keyOf };
})();
