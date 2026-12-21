// Tests for the parts of the app that don't need the network or the page: the FSRS scheduler and
// optimizer, typed-answer matching, storage (including a full disk) and merging.
// Run by opening tests.html. The page title ends up as "PASS n" or "FAIL k of n".
'use strict';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function assert(cond, msg = 'assertion failed') { if (!cond) throw new Error(msg); }
function eq(a, b, msg = '') {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const near = (a, b, tol, msg = '') => assert(Math.abs(a - b) <= tol, `${msg} expected ≈${b}, got ${a}`);

/** A separate, freshly loaded Store (in its own frame, with its own fake storage). */
function freshStore(initial = {}) {
  return new Promise((resolve, reject) => {
    const f = document.createElement('iframe');
    f.hidden = true;
    window.__init = initial;
    f.srcdoc = `<script>Object.defineProperty(window, 'localStorage', { value: parent.fakeStorage(parent.__init), configurable: true });<\/script>
      <script src="js/storage.js"><\/script><script src="js/filters.js"><\/script>`;
    f.onload = () => {
      const w = f.contentWindow;
      // Top-level consts aren't window properties, so ask the frame for Store by name.
      const Store = w.eval('typeof Store === "undefined" ? null : Store');
      if (!Store) return reject(new Error('Store did not load in the test frame'));
      if (w.localStorage === window.__fake || !w.localStorage.dump) return reject(new Error('test frame is not on its own fake storage'));
      resolve({ Store, storage: w.localStorage, frame: f });
    };
    document.body.appendChild(f);
  });
}

const DAY = 86400000;
const T0 = new Date(2026, 0, 5, 12).getTime(); // noon, well away from the 4am day boundary

// =====================================================================
// FSRS
// =====================================================================
test('FSRS: first-review intervals with the default parameters', () => {
  // At 90% retention an FSRS-4.5 interval equals the stability, so these are the default w[0..3].
  eq(FSRS.review(null, 2, T0).ivlDays, 1, 'Hard');
  eq(FSRS.review(null, 3, T0).ivlDays, 4, 'Good');
  eq(FSRS.review(null, 4, T0).ivlDays, 14, 'Easy');
  const again = FSRS.review(null, 1, T0);
  eq(again.due, T0 + 60000, 'Again comes back in a minute');
  eq(again.phase, 'learning');
});

test('FSRS: target retention changes intervals', () => {
  const s = FSRS.review(FSRS.review(null, 3, T0), 3, T0 + 4 * DAY);
  const at = r => FSRS.review(s, 3, T0 + 20 * DAY, { w: FSRS.DEFAULT_W, retention: r }).ivlDays;
  assert(at(0.8) > at(0.9) && at(0.9) > at(0.95), `80%: ${at(0.8)}, 90%: ${at(0.9)}, 95%: ${at(0.95)}`);
});

test('FSRS: custom weights are used', () => {
  const w = FSRS.DEFAULT_W.slice();
  w[2] = 10;
  eq(FSRS.review(null, 3, T0, { w, retention: 0.9 }).ivlDays, 10);
});

test('FSRS: params() falls back to defaults for missing or invalid settings', () => {
  eq(FSRS.params({}).retention, 0.9);
  eq(FSRS.params({ retention: 0.5 }).retention, 0.9, 'out of range');
  eq(FSRS.params({ retention: 0.85 }).retention, 0.85);
  assert(FSRS.params({ fsrs: { w: [1, 2, 3] } }).w === FSRS.DEFAULT_W, 'wrong length');
  const bad = FSRS.DEFAULT_W.slice(); bad[4] = 50; // out of bounds
  assert(FSRS.params({ fsrs: { w: bad } }).w === FSRS.DEFAULT_W, 'out of bounds');
  const ok = FSRS.DEFAULT_W.slice(); ok[0] = 1;
  assert(FSRS.params({ fsrs: { w: ok } }).w === ok, 'valid weights kept');
});

// =====================================================================
// Typed-answer matching
// =====================================================================
const grp = (id, names, sciNames = [names[0]]) => ({ id, names, sciNames, label: names[names.length - 1] });
const tern = grp(1, ['Sterna hirundo', 'Common Tern']);
const teal = grp(2, ['Anas crecca', 'Common Teal']);
const mallard = grp(3, ['Anas platyrhynchos', 'Mallard']);
const check = (a, extra = {}) => Match.check(a, Object.assign({ card: tern }, extra)).result;

test('Match: exact, abbreviated and typo answers', () => {
  eq(check('Common Tern'), 'exact');
  eq(check('sterna hirundo'), 'exact');
  eq(check('S. hirundo'), 'exact');
  eq(check('Comon Tern'), 'close');
  eq(check('Sterna hirundu'), 'close');
  eq(check('Herring Gull'), 'wrong');
  eq(check('   '), 'empty');
});

test("Match: another taxon's exact name is never a typo (Common Teal on a Common Tern card)", () => {
  eq(check('Common Teal'), 'close', 'without knowing the teal, it looks like a typo');
  assert(Match.acceptedByTypo(Match.check('Common Teal', { card: tern })), 'so the app should look it up');
  const r = Match.check('Common Teal', { card: tern, others: [teal] });
  eq(r.result, 'other');
  eq(r.label, 'Common Teal');
});

test("Match: says which taxon's name was typed", () => {
  eq(Match.check('Common Teal', { card: tern, others: [teal] }).id, 2);
  eq(Match.check('Common Teel', { card: tern, others: [teal] }).id, 2, 'also for a typo');
  eq(Match.check('Mallard', { card: tern, excluded: [mallard] }).id, 3);
  eq(Match.check('Common Tern', { card: tern, others: [teal] }).id, undefined, 'not for the card itself');
});

test('Match: a typo closer to another taxon counts as that taxon', () => {
  eq(check('Common Teel', { others: [teal] }), 'other'); // 1 from Teal, 2 from Tern
  eq(check('Comon Tern', { others: [teal] }), 'close');  // 1 from Tern, 3 from Teal
});

test('Match: the card wins ties', () => {
  const tear = grp(9, ['Common Tear']);
  eq(check('Common Ter', { others: [tear] }), 'close'); // 1 from each
});

test('Match: specific, excluded and broader taxa', () => {
  const anas = grp(10, ['Anas', 'Dabbling ducks']);
  const sub = grp(11, ['Anas platyrhynchos platyrhynchos', 'Eurasian Mallard']);
  eq(Match.check('Eurasian Mallard', { card: mallard, specific: [sub] }).result, 'specific');
  eq(Match.check('Anas', { card: mallard, broader: [anas] }).result, 'broad');
  eq(Match.check('Mallard', { card: anas, excluded: [mallard] }).result, 'excluded');
  const r = Match.check('Eurasian Malard', { card: mallard, specific: [sub] });
  eq([r.result, r.close], ['specific', true]);
});

test('Match: names accepted for a card count as exact, and win over other taxa', () => {
  const card = Object.assign({}, tern, { names: [...tern.names, 'Mackerel gull'] });
  eq(Match.check('mackerel gull', { card }).result, 'exact');
  const gull = grp(20, ['Mackerel Gull']);
  eq(Match.check('Mackerel Gull', { card, others: [gull] }).result, 'exact');
});

test('Match: a name accepted for another card beats a typo-close name of a third taxon', () => {
  const gadwall = grp(30, ['Mareca strepera', 'Gadwall']);
  const pigeon = grp(31, ['Columba livia', 'Pigeon', 'Rock Pigeon']);
  const wigeon = grp(32, ['Mareca americana', 'American Wigeon']);
  eq(Match.check('wigeon', { card: gadwall, others: [pigeon, wigeon] }).id, 31, 'without it, one letter from "pigeon"');
  const accepted = Object.assign({}, wigeon, { names: [...wigeon.names, 'wigeon'] });
  const r = Match.check('wigeon', { card: gadwall, others: [pigeon, accepted] });
  eq([r.result, r.id], ['other', 32]);
});

// =====================================================================
// Storage
// =====================================================================
test('Storage: taxa are saved under their own key', async () => {
  const { Store, storage } = await freshStore();
  Store.putTaxa([{ id: 5, name: 'Sterna hirundo', fetchedAt: 1 }]);
  const d = storage.dump();
  assert(!('taxa' in JSON.parse(d['inatsr.data.v1'])), 'main data should not include taxa');
  eq(JSON.parse(d['inatsr.taxa.v1'])[5].name, 'Sterna hirundo');
});

test('Storage: data from older versions (taxa inside the main data) is migrated', async () => {
  const old = { version: 1, decks: {}, reviews: [{ id: 'r1', deckId: 'd', taxonId: 5, ts: 1, grade: 3 }],
    blocked: {}, taxa: { 5: { id: 5, name: 'Sterna hirundo' } }, settings: { locale: 'en', updatedAt: 0 } };
  const { Store, storage } = await freshStore({ 'inatsr.data.v1': JSON.stringify(old) });
  eq(Store.getTaxon(5).name, 'Sterna hirundo', 'taxa still readable');
  eq(Store.allReviews().length, 1);
  Store.updateSettings({ locale: 'en' }); // any save
  const d = storage.dump();
  assert(!('taxa' in JSON.parse(d['inatsr.data.v1'])), 'taxa moved out of the main data');
  eq(JSON.parse(d['inatsr.taxa.v1'])[5].name, 'Sterna hirundo');
  eq(JSON.parse(d['inatsr.data.v1']).reviews.length, 1, 'reviews kept');
});

test('Storage: when full, caches go first, and a failed save is reported, not lost', async () => {
  const { Store, storage } = await freshStore();
  const deck = Store.createDeck('Terns');
  Store.putTaxa([{ id: 5, name: 'x'.repeat(2000) }]);
  Store.setCache('pool3.a', { usedAt: 1, items: {}, pad: 'p'.repeat(5000) });
  Store.setCache('pool3.b', { usedAt: 2, items: {}, pad: 'p'.repeat(5000) });
  Store.setCache('sim.1.0', { list: [], pad: 's'.repeat(3000) });
  const problems = [];
  Store.onProblem(p => problems.push(p));

  // Room for everything but one pool: the oldest pool goes.
  storage.setQuota(storage.dump()['inatsr.data.v1'].length + 13000);
  Store.addReview({ deckId: deck.id, taxonId: 5, grade: 3 });
  let keys = Object.keys(storage.dump());
  assert(!keys.includes('inatsr.cache.pool3.a') && keys.includes('inatsr.cache.pool3.b'), 'oldest pool evicted first: ' + keys);
  assert(keys.includes('inatsr.cache.sim.1.0'), 'small caches kept while pools can go');
  eq(Store.problem(), null);

  // Room only for the main data: every cache and then the taxa have to go.
  storage.setQuota(storage.dump()['inatsr.data.v1'].length + 200);
  Store.addReview({ deckId: deck.id, taxonId: 5, grade: 3 });
  keys = Object.keys(storage.dump());
  eq(keys, ['inatsr.data.v1'], 'only the main data left');
  eq(JSON.parse(storage.dump()['inatsr.data.v1']).reviews.length, 2, 'both reviews saved');
  eq(Store.getTaxon(5).name.length, 2000, 'taxa still in memory');

  // No room at all: the review stays in memory and the problem is reported.
  storage.setQuota(10);
  Store.addReview({ deckId: deck.id, taxonId: 5, grade: 3 });
  eq(Store.problem(), 'full');
  eq(Store.allReviews().length, 3, 'kept in memory');
  eq(problems, ['full']);

  // Space again: the next save writes everything and clears the problem.
  storage.setQuota(Infinity);
  Store.addReview({ deckId: deck.id, taxonId: 5, grade: 2 });
  eq(Store.problem(), null);
  eq(JSON.parse(storage.dump()['inatsr.data.v1']).reviews.length, 4);
  assert(storage.dump()['inatsr.taxa.v1'], 'taxa written back');
});

test('Storage: merging is a union of reviews, newest card wins, and safe to repeat', async () => {
  const a = (await freshStore()).Store, b = (await freshStore()).Store;
  const deck = a.createDeck('Ducks');
  a.addCards(deck.id, [1, 2]);
  b.mergeJSON(a.exportJSON());
  a.addReview({ deckId: deck.id, taxonId: 1, grade: 3, ts: 100 });
  b.addReview({ deckId: deck.id, taxonId: 2, grade: 1, ts: 200 });
  const t = Date.now(); while (Date.now() < t + 2); // make sure the edit gets a later timestamp
  a.updateCard(deck.id, 1, { flagged: 123 });
  const st = b.mergeJSON(a.exportJSON());
  eq(st.reviews, 1);
  eq(b.allReviews().map(r => r.ts), [100, 200]);
  eq(b.getDeck(deck.id).cards[1].flagged, 123, 'newer card entry wins');
  eq(b.mergeJSON(a.exportJSON()).reviews, 0, 'second merge adds nothing');
  eq(b.allReviews().length, 2);
});

test('Storage: accepted names move and copy with a card', async () => {
  const { Store } = await freshStore();
  const a = Store.createDeck('A'), b = Store.createDeck('B'), c = Store.createDeck('C');
  Store.addCards(a.id, [5]);
  Store.updateCard(a.id, 5, { names: ['Sea swallow'], note: 'Harsh "kee-arr" call' });
  Store.transferCards(a.id, b.id, [5], { move: true });
  eq(Store.getDeck(b.id).cards[5].names, ['Sea swallow'], 'moved');
  eq(Store.getDeck(b.id).cards[5].note, 'Harsh "kee-arr" call', 'note moved');
  Store.transferCards(b.id, c.id, [5], { move: false });
  eq(Store.getDeck(c.id).cards[5].names, ['Sea swallow'], 'copied');
  eq(Store.getDeck(c.id).cards[5].note, 'Harsh "kee-arr" call', 'note copied');
});

// =====================================================================
// Scheduler (uses this page's Store, which runs on the fake storage)
// =====================================================================
test('Scheduler: a miss comes back with the same photo, then needs a fresh-photo success', () => {
  const deck = Store.createDeck('Sched test');
  Store.addCards(deck.id, [42]);
  const st = () => Scheduler.states(deck.id).get(42);
  Store.addReview({ deckId: deck.id, taxonId: 42, grade: 1, ts: T0, obsId: 1 });
  eq([st().phase, st().pendingFresh], ['learning', true]);
  eq(Scheduler.nextCard(deck.id, {}, T0 + 2 * 60000).taxonId, 42, 'due again after a minute');
  Store.addReview({ deckId: deck.id, taxonId: 42, grade: 3, ts: T0 + 120000, obsId: 1, retry: true });
  eq([st().phase, st().pendingFresh], ['learning', true], 'a right answer on the same photo is practice');
  Store.addReview({ deckId: deck.id, taxonId: 42, grade: 3, ts: T0 + 300000, obsId: 2 });
  eq([st().phase, st().pendingFresh], ['review', false], 'a fresh photo right finishes learning');
});

test('Practice: counts mix-ups of a pair both ways, only misses, not re-shows', () => {
  const deck = Store.createDeck('Practice test');
  Store.addCards(deck.id, [50, 51, 52]);
  const add = (taxonId, confusedWith, grade = 1, retry = false) =>
    Store.addReview({ deckId: deck.id, taxonId, grade, ts: T0, obsId: 1, confusedWith, retry });
  add(50, 51);
  eq(Practice.confusions(deck.id, 50, 51), 1);
  add(51, 50);
  eq(Practice.confusions(deck.id, 51, 50), 2, 'either way round');
  add(50, 51, 1, true);
  add(50, 51, 3);
  add(50, 52);
  eq(Practice.confusions(deck.id, 50, 51), 2, 're-shows, right answers and other pairs not counted');
  const other = Store.createDeck('Practice test 2');
  eq(Practice.confusions(other.id, 50, 51), 0, 'per deck');
});

test('Scheduler: the retention setting reschedules cards', () => {
  const deck = Store.createDeck('Retention test');
  Store.addCards(deck.id, [7]);
  Store.addReview({ deckId: deck.id, taxonId: 7, grade: 3, ts: T0 });
  Store.addReview({ deckId: deck.id, taxonId: 7, grade: 3, ts: T0 + 4 * DAY });
  const due = () => Scheduler.states(deck.id).get(7).due;
  const at90 = due();
  Store.updateSettings({ retention: 0.8 });
  assert(due() > at90, 'lower retention, later due date');
  Store.updateSettings({ retention: 0.9 });
  eq(due(), at90);
});

// =====================================================================
// Optimizer
// =====================================================================
/** Small deterministic random number generator, so the simulated history is the same every run. */
function rng(seed) {
  return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
}

/** Reviews of a simulated learner whose memory follows FSRS with weights `w`. */
function simulate(w, nCards, seed) {
  const rand = rng(seed);
  const p = { w, retention: 0.9 };
  const out = [];
  for (let c = 0; c < nCards; c++) {
    let t = T0 + Math.floor(rand() * 30) * DAY;
    const r0 = rand();
    let g = r0 < 0.2 ? 1 : r0 < 0.3 ? 2 : r0 < 0.9 ? 3 : 4;
    let st = null;
    while (t < T0 + 365 * DAY) {
      out.push({ deckId: 'sim', taxonId: c, ts: t, grade: g });
      st = FSRS.review(st, g, t, p);
      if (g === 1) { // relearn the same day: right on the next try
        t += 10 * 60000;
        out.push({ deckId: 'sim', taxonId: c, ts: t, grade: 3 });
        st = FSRS.review(st, 3, t, p);
      }
      const next = st.due + 3 * 3600000; // studied a few hours into the due day
      const recall = FSRS.retrievability((next - st.last) / DAY, st.s);
      const x = rand();
      g = rand() < recall ? (x < 0.15 ? 2 : x < 0.9 ? 3 : 4) : 1;
      t = next;
    }
  }
  return out;
}

test('Optimizer: the dataset skips re-shown photos, scores only later-day reviews, honors resets', () => {
  const revs = [
    { deckId: 'd', taxonId: 1, ts: T0, grade: 1 },
    { deckId: 'd', taxonId: 1, ts: T0 + 60000, grade: 3, retry: true },
    { deckId: 'd', taxonId: 1, ts: T0 + 120000, grade: 3 },
    { deckId: 'd', taxonId: 1, ts: T0 + 2 * DAY, grade: 3 },
    { deckId: 'd', taxonId: 2, ts: T0, grade: 3 },
    { deckId: 'd', taxonId: 2, ts: T0 + 3 * DAY, grade: 1 },
  ];
  const d = Optimizer.dataset(revs, (deck, taxon) => (taxon === 2 ? T0 : 0));
  eq(d.seqs.length, 1, 'card 2 has one review after its reset, so nothing to predict');
  eq(d.seqs[0].g, [1, 3, 3]);
  eq(d.seqs[0].scored, [false, false, true]);
  eq(d.n, 1);
});

test('Optimizer: fitting recovers a better model of a simulated learner', () => {
  const wTrue = FSRS.DEFAULT_W.slice();
  wTrue[2] = 8; wTrue[8] = 2.1; wTrue[11] = 1.2; // remembers better than average after Good, forgets harder
  const data = Optimizer.dataset(simulate(wTrue, 250, 7));
  assert(data.n > 1000, 'enough simulated reviews: ' + data.n);
  const lTrue = Optimizer.loss(wTrue, data), lDef = Optimizer.loss(FSRS.DEFAULT_W, data);
  assert(lTrue < lDef, `the true weights fit better than the defaults (${lTrue} vs ${lDef})`);
  const r = Optimizer.fitSync(data, { nSteps: 80 });
  assert(r.after < r.defaultLoss - 0.005, `fitted ${r.after} should beat defaults ${r.defaultLoss}`);
  assert(FSRS.validW(r.w) === r.w, 'fitted weights are within bounds');
});

// =====================================================================
// runner
// =====================================================================
(async () => {
  const out = document.getElementById('out');
  out.textContent = '';
  let failed = 0;
  for (const t of tests) {
    const line = document.createElement('div');
    try {
      await t.fn();
      line.className = 'pass';
      line.textContent = '✓ ' + t.name;
    } catch (e) {
      failed++;
      line.className = 'fail';
      line.textContent = `✗ ${t.name}\n    ${e.message}`;
      console.error(t.name, e);
    }
    out.appendChild(line);
  }
  const sum = document.createElement('p');
  sum.innerHTML = failed ? `<b class="fail">${failed} of ${tests.length} failed</b>` : `<b class="pass">All ${tests.length} passed</b>`;
  out.appendChild(sum);
  document.title = failed ? `FAIL ${failed} of ${tests.length}` : `PASS ${tests.length}`;
})();
