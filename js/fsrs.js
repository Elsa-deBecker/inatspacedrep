// FSRS-4.5 scheduler (pure functions, no storage).
// Reference: https://github.com/open-spaced-repetition/fsrs4anki/wiki/The-Algorithm
'use strict';

const FSRS = (() => {
  // Default FSRS-4.5 parameters. A user's own fitted parameters (see optimize.js) can replace them.
  const DEFAULT_W = [0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.031,
    1.6474, 0.1367, 1.0461, 2.1072, 0.0793, 0.3246, 1.587, 0.2272, 2.8755];
  const DEFAULT_RETENTION = 0.9;
  // Allowed range of each parameter (as in the FSRS-4.5 optimizer), so fitting can't go wild.
  const BOUNDS = [[0.1, 100], [0.1, 100], [0.1, 100], [0.1, 100], [1, 10], [0.1, 5], [0.1, 5], [0, 0.5],
    [0, 3], [0.1, 0.8], [0.01, 2.5], [0.5, 5], [0.01, 0.2], [0.01, 0.9], [0.01, 2], [0, 1], [1, 6]];
  const DECAY = -0.5;
  const FACTOR = 19 / 81;
  const DAY = 86400000;
  const LEARN_AGAIN_MS = 60 * 1000;      // "Again" on a card you've never gotten right → 1 minute
  const RELEARN_AGAIN_MS = 5 * 60 * 1000; // "Again" on a card you'd learned (a lapse) → 5 minutes
  const DAY_ROLLOVER_HOURS = 4;        // like Anki: a new "day" starts at 4am
  const MAX_IVL_DAYS = 36500;

  /** A usable weight vector: w if it's 17 finite numbers within bounds, else the defaults. */
  function validW(w) {
    return Array.isArray(w) && w.length === 17 &&
      w.every((x, i) => Number.isFinite(x) && x >= BOUNDS[i][0] && x <= BOUNDS[i][1]) ? w : DEFAULT_W;
  }
  /** Scheduling parameters { w, retention } from the user's settings (missing or invalid → defaults). */
  function params(settings = {}) {
    const r = settings.retention;
    return {
      w: validW(settings.fsrs && settings.fsrs.w),
      retention: Number.isFinite(r) && r >= 0.7 && r <= 0.99 ? r : DEFAULT_RETENTION,
    };
  }
  const DEFAULTS = { w: DEFAULT_W, retention: DEFAULT_RETENTION };

  const clampD = d => Math.min(10, Math.max(1, d));
  const retrievability = (elapsedDays, s) => Math.pow(1 + FACTOR * elapsedDays / s, DECAY);
  const initD = (W, g) => clampD(W[4] - (g - 3) * W[5]);
  const initS = (W, g) => Math.max(0.1, W[g - 1]);
  const nextD = (W, d, g) => clampD(W[7] * initD(W, 4) + (1 - W[7]) * (d - W[6] * (g - 3)));

  function recallS(W, d, s, r, g) {
    const hard = g === 2 ? W[15] : 1;
    const easy = g === 4 ? W[16] : 1;
    return s * (1 + Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) *
      (Math.exp(W[10] * (1 - r)) - 1) * hard * easy);
  }
  function forgetS(W, d, s, r) {
    return Math.min(s, W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp(W[14] * (1 - r)));
  }
  const intervalDays = (s, retention) => s / FACTOR * (Math.pow(retention, 1 / DECAY) - 1);

  /**
   * The memory part of a review: new stability s and difficulty d. prev is null for a card's
   * first review. Shared by the scheduler and the optimizer so both use exactly the same model.
   */
  function memory(W, prev, grade, elapsedDays) {
    let s, d;
    if (!prev) {
      s = initS(W, grade);
      d = initD(W, grade);
    } else {
      const r = retrievability(elapsedDays, prev.s);
      d = nextD(W, prev.d, grade);
      s = grade === 1 ? forgetS(W, prev.d, prev.s, r) : recallS(W, prev.d, prev.s, r, grade);
    }
    return { s: Math.max(0.01, s), d };
  }

  /** Timestamp of the start of the scheduling day containing ts. */
  function dayStart(ts) {
    const off = DAY_ROLLOVER_HOURS * 3600000;
    const d = new Date(ts - off);
    d.setHours(0, 0, 0, 0);
    return d.getTime() + off;
  }

  /**
   * Apply one review. state is null for a never-reviewed card.
   * grade: 1=Again 2=Hard 3=Good 4=Easy. p: { w, retention } (see params). Returns a new state object.
   */
  function review(state, grade, now, p = DEFAULTS) {
    const { s, d } = memory(p.w, state, grade, state ? Math.max(0, (now - state.last) / DAY) : 0);
    let due, ivlDays;
    const wasGraduated = !!(state && state.graduated);
    if (grade === 1) {
      due = now + (wasGraduated ? RELEARN_AGAIN_MS : LEARN_AGAIN_MS);
      ivlDays = 0;
    } else {
      ivlDays = Math.min(MAX_IVL_DAYS, Math.max(1, Math.round(intervalDays(s, p.retention))));
      due = dayStart(now) + ivlDays * DAY;
    }
    return {
      s, d, last: now, due, ivlDays,
      reps: (state ? state.reps : 0) + 1,
      lapses: (state ? state.lapses : 0) + (grade === 1 && wasGraduated ? 1 : 0),
      graduated: wasGraduated || grade > 1,
      phase: grade === 1 ? 'learning' : 'review',
    };
  }

  /** Human-friendly label for when a card would next be due. */
  function formatDelay(due, now) {
    const ms = due - now;
    if (ms < 3600000) return Math.max(1, Math.round(ms / 60000)) + 'm';
    const days = Math.round((due - dayStart(now)) / DAY);
    if (days < 1) return Math.round(ms / 3600000) + 'h';
    if (days < 31) return days + 'd';
    if (days < 365) return (days / 30).toFixed(1).replace(/\.0$/, '') + 'mo';
    return (days / 365).toFixed(1).replace(/\.0$/, '') + 'y';
  }

  return { review, memory, retrievability, dayStart, formatDelay, params, validW,
    DAY, DEFAULT_W, DEFAULT_RETENTION, BOUNDS };
})();
