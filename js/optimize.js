// Fits the FSRS memory model to the user's own review history ("Fit to my reviews" on the home page).
//
// The model predicts, for every review made on a later day than the card's previous one, how
// likely you were to remember it. Fitting adjusts the 17 FSRS weights to make those predictions
// match what actually happened (graded Hard/Good/Easy = remembered, Again = forgot), measured by
// log loss. It replays reviews exactly as the scheduler does (FSRS.memory), skipping re-shown
// photos ("retry" reviews), which the scheduler treats as practice too.
//
// No autodiff here: gradients come from finite differences, and Adam does the descent. A small
// pull toward the default weights keeps a modest history from overfitting.
'use strict';

const Optimizer = (() => {
  const MIN_REVIEWS = 400;    // scored reviews needed before fitting is offered
  const MAX_REVIEWS = 20000;  // fit on the most recently studied cards, up to about this many reviews
  const STEPS = 160;
  const LR = 0.03, LR_END = 0.002;
  const REG = 20;             // strength of the pull toward the defaults (divided by the number of reviews)
  const DAY = 86400000;

  const W0 = FSRS.DEFAULT_W, BOUNDS = FSRS.BOUNDS;
  const stepScale = W0.map((d, i) => Math.max(Math.abs(d), (BOUNDS[i][1] - BOUNDS[i][0]) / 100));
  const regScale = BOUNDS.map(([lo, hi]) => (hi - lo) / 10);
  const clampW = w => w.map((x, i) => Math.min(BOUNDS[i][1], Math.max(BOUNDS[i][0], x)));

  /**
   * Turn a review log into per-card sequences for fitting.
   * reviews: [{ deckId, taxonId, ts, grade, retry? }]; resetAt(deckId, taxonId): ignore reviews up to this time.
   * Returns { seqs: [{ g, e, scored }], n } where e[i] is days since the card's previous review
   * and scored[i] says whether review i is predicted (it's on a later day than the previous one).
   */
  function dataset(reviews, resetAt = () => 0) {
    const byCard = new Map();
    for (const r of reviews) {
      if (r.retry || !(r.grade >= 1 && r.grade <= 4)) continue;
      if (r.ts <= resetAt(r.deckId, r.taxonId)) continue;
      const k = r.deckId + ':' + r.taxonId;
      if (!byCard.has(k)) byCard.set(k, []);
      byCard.get(k).push(r);
    }
    const cards = [...byCard.values()].map(list => list.sort((a, b) => a.ts - b.ts))
      .sort((a, b) => b[b.length - 1].ts - a[a.length - 1].ts); // most recently studied first
    const seqs = [];
    let n = 0, total = 0;
    for (const list of cards) {
      if (total >= MAX_REVIEWS) break;
      total += list.length;
      const g = [], e = [], scored = [];
      list.forEach((r, i) => {
        const prev = i ? list[i - 1].ts : r.ts;
        g.push(r.grade);
        e.push(Math.max(0, (r.ts - prev) / DAY));
        const s = i > 0 && FSRS.dayStart(r.ts) > FSRS.dayStart(prev);
        scored.push(s);
        if (s) n++;
      });
      if (list.length > 1) seqs.push({ g, e, scored });
    }
    return { seqs, n };
  }

  /** The app's own reviews, as a dataset. */
  function appDataset() {
    const resetAt = (deckId, taxonId) => {
      const d = Store.getDeck(deckId);
      return (d && d.cards[taxonId] && d.cards[taxonId].resetAt) || 0;
    };
    return dataset(Store.allReviews(), resetAt);
  }

  /** Mean log loss of the model's recall predictions with weights w (lower is better). */
  function loss(w, data) {
    let sum = 0, n = 0;
    for (const { g, e, scored } of data.seqs) {
      let st = null;
      for (let i = 0; i < g.length; i++) {
        if (st && scored[i]) {
          const r = Math.min(1 - 1e-6, Math.max(1e-6, FSRS.retrievability(e[i], st.s)));
          sum -= g[i] > 1 ? Math.log(r) : Math.log(1 - r);
          n++;
        }
        st = FSRS.memory(w, st, g[i], e[i]);
      }
    }
    return n ? sum / n : NaN;
  }

  function objective(w, data) {
    let pen = 0;
    for (let i = 0; i < w.length; i++) pen += ((w[i] - W0[i]) / regScale[i]) ** 2;
    return loss(w, data) + REG / Math.max(1, data.n) * pen;
  }

  /** The fitting loop, one yield per step (so the async version can let the page breathe). */
  function* steps(data, start = W0, nSteps = STEPS) {
    let w = clampW(start.slice());
    const m = new Array(17).fill(0), v = new Array(17).fill(0);
    const b1 = 0.9, b2 = 0.999;
    let best = w, bestF = objective(w, data);
    for (let t = 1; t <= nSteps; t++) {
      const lr = LR_END + (LR - LR_END) * 0.5 * (1 + Math.cos(Math.PI * (t - 1) / nSteps));
      const grad = w.map((x, i) => {
        const h = 1e-3 * stepScale[i];
        const up = w.slice(), dn = w.slice();
        up[i] = x + h; dn[i] = x - h;
        return (objective(up, data) - objective(dn, data)) / (2 * h) * stepScale[i];
      });
      w = clampW(w.map((x, i) => {
        m[i] = b1 * m[i] + (1 - b1) * grad[i];
        v[i] = b2 * v[i] + (1 - b2) * grad[i] ** 2;
        const mh = m[i] / (1 - b1 ** t), vh = v[i] / (1 - b2 ** t);
        return x - lr * stepScale[i] * mh / (Math.sqrt(vh) + 1e-8);
      }));
      const f = objective(w, data);
      if (f < bestF) { bestF = f; best = w; }
      yield t / nSteps;
    }
    return best;
  }

  function result(data, w, current) {
    const round = x => Math.round(x * 10000) / 10000;
    return { w: w.map(round), n: data.n, before: loss(current, data), after: loss(w, data),
      defaultLoss: loss(W0, data) };
  }

  /** Fit without yielding (tests, small data). */
  function fitSync(data, { current = W0, nSteps = STEPS } = {}) {
    const it = steps(data, current, nSteps);
    let r;
    do r = it.next(); while (!r.done);
    return result(data, r.value, current);
  }

  /**
   * Fit to the user's reviews, yielding to the page between steps. onProgress(0..1).
   * Returns { w, n, before, after, defaultLoss }; before is the loss with the current weights.
   */
  async function fit({ current = W0, onProgress = () => {} } = {}) {
    const data = appDataset();
    if (data.n < MIN_REVIEWS) throw new Error(`Needs at least ${MIN_REVIEWS} reviews made on a later day than the card's previous review (you have ${data.n}).`);
    const it = steps(data, current);
    let r;
    for (;;) {
      r = it.next();
      if (r.done) break;
      onProgress(r.value);
      await new Promise(res => setTimeout(res, 0));
    }
    return result(data, r.value, current);
  }

  return { fit, fitSync, dataset, appDataset, loss, MIN_REVIEWS };
})();
