// Practice game for two cards in a deck that you keep mixing up. In typed mode, when you type
// one card's name for the other and that's happened before, the answer screen offers it.
// Three steps:
//   1. Compare: a few photos of each, side by side, labeled, with the cards' notes.
//   2. Sort: a grid of unlabeled photos of both; label each one, then check them all. Any wrong,
//      and it's another grid with new photos, until you get a whole grid right.
//   3. Quiz: one photo at a time until you get STREAK right in a row (or MAX_QUIZ photos).
// The step names at the top go to any step at any time (back to the comparison, say); a grid or
// quiz you left is still there when you come back.
// Nothing is recorded: it doesn't affect the cards' schedules.
// Keyboard: 1 and 2 pick a taxon, Enter goes on, arrow keys move around the grid, Esc closes.
'use strict';

const Practice = (() => {
  const COMPARE = 3;   // photos of each taxon side by side
  const GRID = 4;      // photos of each taxon in the sorting grid
  const GRIDS = 3;     // grids' worth of photos fetched (more grids than that reuse photos)
  const QUIZ = 12;     // more photos of each taxon for the quiz (they repeat if it runs longer)
  const STREAK = 8;    // the quiz ends after this many right in a row…
  const MAX_QUIZ = 40; // …or after this many photos
  const NEXT_MS = 700; // after a right answer, the next photo comes up by itself

  /** Times one of these two cards was answered with the other's name (graded Again; re-shows don't count). */
  function confusions(deckId, a, b) {
    return Store.reviewsFor(deckId).filter(r => r.grade === 1 && !r.retry &&
      ((r.taxonId === a && r.confusedWith === b) || (r.taxonId === b && r.confusedWith === a))).length;
  }

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  const medium = url => url.replace('/large.', '/medium.');

  function enlarge(url) {
    const box = document.createElement('dialog');
    box.className = 'lightbox';
    const img = document.createElement('img');
    img.src = url;
    box.appendChild(img);
    document.body.appendChild(box);
    box.addEventListener('close', () => box.remove());
    box.onclick = () => box.close();
    box.showModal();
  }

  /** Opens the game for cards idA (1) and idB (2) of a deck. Resolves when it's closed. */
  function open(deckId, idA, idB) {
    return new Promise(resolve => {
      const taxa = [Store.getTaxon(idA), Store.getTaxon(idB)];
      const label = k => esc(labelOf(taxa[k]));
      const dlg = document.createElement('dialog');
      dlg.className = 'practice';
      dlg.innerHTML = `
        <header>
          <span><b>${label(0)}</b> <span class="muted">or</span> <b>${label(1)}</b>?</span>
          <span class="steps small"></span>
          <button class="small" data-act="close" title="Back to the card (Esc)">✕</button>
        </header>
        <div class="pr-body"><div class="loading">Loading photos…</div></div>`;
      document.body.appendChild(dlg);
      const main = dlg.querySelector('.pr-body');
      // One pane per step, kept while you look at another step: { el, onKey, resume, done, last }.
      const panes = [];
      let at = -1;
      let timer = null;
      dlg.addEventListener('keydown', e => {
        if (e.key === 'Escape' || e.ctrlKey || e.metaKey || e.altKey) return; // Esc closes the dialog
        e.stopPropagation(); // keys never reach the study screen behind (Enter there would grade the card)
        if (panes[at] && panes[at].onKey(e)) e.preventDefault();
      });
      dlg.addEventListener('close', () => { clearTimeout(timer); dlg.remove(); resolve(); });
      dlg.querySelector('[data-act=close]').onclick = () => dlg.close();
      // Clicking a photo enlarges it.
      main.addEventListener('click', e => {
        const img = e.target.closest('img[data-full]');
        if (img) enlarge(img.dataset.full);
      });
      main.addEventListener('focusin', e => { if (panes[at]) panes[at].last = e.target; });
      dlg.querySelector('.steps').addEventListener('click', e => {
        const b = e.target.closest('button[data-step]');
        if (b) goTo(+b.dataset.step);
      });
      dlg.showModal();

      const focus = el => el && el.focus({ preventScroll: true });
      /** Shows step i's pane (hiding the others) and marks it in the header. */
      function show(i) {
        at = i;
        panes.forEach((p, j) => { if (p) p.el.hidden = j !== i; });
        dlg.querySelector('.steps').innerHTML = ['Compare', 'Sort', 'Quiz'].map((s, j) =>
          `<button class="link${j === i ? ' cur' : ''}" data-step="${j}"${j === i ? ' aria-current="step"' : ''}>${s}</button>`).join(' · ');
      }
      /** A new, empty pane for step i, replacing the one it had, and shown. */
      function pane(i) {
        if (panes[i]) panes[i].el.remove();
        const el = document.createElement('div');
        main.appendChild(el);
        panes[i] = { el, onKey: () => false };
        show(i);
        return panes[i];
      }
      /** Goes to step i: back to where you left it, or from its start if it's new or finished. */
      function goTo(i) {
        if (!sets) return; // photos still loading
        clearTimeout(timer);
        const p = panes[i];
        if (!p || p.done) return [compare, sort, quiz][i]();
        show(i);
        if (p.resume && p.resume()) return;
        focus(p.last && p.last.isConnected && !p.last.disabled ? p.last : p.el.querySelector('.pr-tile, button:not(:disabled)'));
      }
      const credit = p => `<div class="attrib">Photo ${esc(p.attribution)}</div>`;
      const pickButtons = (cls = '') => [0, 1].map(k =>
        `<button class="${cls}" data-k="${k}"><kbd>${k + 1}</kbd> ${label(k)}</button>`).join('');

      const specOf = id => {
        const card = Store.deckCards(deckId).find(c => c.taxonId === id) || { taxonId: id };
        return Filters.spec(deckId, Object.assign({ deckId }, card));
      };
      const noteOf = k => (Store.deckCards(deckId).find(c => c.taxonId === taxa[k].id) || {}).note;
      let sets;
      Promise.all([idA, idB].map(id => Photos.sample(specOf(id), COMPARE + GRID * GRIDS + QUIZ)))
        .then(lists => {
          if (!dlg.open) return;
          const short = [0, 1].filter(k => lists[k].length < 2);
          if (short.length) {
            main.innerHTML = `<p>Not enough photos of ${short.map(label).join(' or ')} to practice with.</p>`;
            return;
          }
          // Photos after the compare ones go to the grids, then to the quiz.
          sets = lists.map(l => {
            const rest = l.length > COMPARE ? l.slice(COMPARE) : l.slice();
            return { compare: l.slice(0, COMPARE), rest, gridQueue: rest.slice(), inGrids: new Set() };
          });
          sets.forEach(s => [...s.compare, ...s.rest.slice(0, GRID)].forEach(p => Photos.preload(medium(p.url))));
          main.innerHTML = '';
          compare();
        })
        .catch(e => { if (dlg.open) main.innerHTML = `<p>${esc(e.message)}</p>`; });

      // ---------- 1. compare ----------
      function compare() {
        const me = pane(0), body = me.el;
        body.innerHTML = `
          <p class="muted small">Look for what tells them apart. Click a photo to enlarge it.</p>
          <div class="pr-cols">${[0, 1].map(k => `
            <div class="pr-col"><h3>${label(k)} <span class="muted small sci">${esc(taxa[k].name)}</span></h3>
              ${noteOf(k) ? `<div class="cardnote small">${esc(noteOf(k))}</div>` : ''}
              ${sets[k].compare.map(p => `<figure><img src="${esc(medium(p.url))}" data-full="${esc(p.url)}" alt="${label(k)}">
                ${credit(p)}</figure>`).join('')}</div>`).join('')}</div>
          <div class="row"><button class="primary" data-act="next">Next: sort photos <kbd>Enter</kbd></button></div>`;
        body.querySelector('[data-act=next]').onclick = () => goTo(1);
        me.onKey = e => { if (e.key !== 'Enter') return false; goTo(1); return true; };
        focus(body.querySelector('[data-act=next]'));
      }

      // ---------- 2. sort a grid ----------
      /** The next GRID photos of a taxon for a grid: ones not in a grid yet, then (if they run out) any again. */
      function gridPhotos(k) {
        const s = sets[k], out = [];
        while (out.length < Math.min(GRID, s.rest.length)) {
          if (!s.gridQueue.length) s.gridQueue = shuffle(s.rest.filter(p => !out.includes(p)));
          const p = s.gridQueue.shift();
          if (!out.includes(p)) out.push(p);
        }
        const reused = out.some(p => s.inGrids.has(p));
        out.forEach(p => s.inGrids.add(p));
        // Start loading the next grid's photos.
        s.gridQueue.slice(0, GRID).forEach(p => Photos.preload(medium(p.url)));
        return { photos: out, reused };
      }

      function sort(round = 1) {
        const me = pane(1), body = me.el;
        const got = [0, 1].map(gridPhotos);
        const tiles = shuffle([0, 1].flatMap(k => got[k].photos.map(p => ({ p, k }))));
        const intro = round === 1 ? '' : `<b>Grid ${round}${got.some(g => g.reused) ? '' : ', new photos'}.</b> `;
        const picks = tiles.map(() => null);
        let checked = false;
        body.innerHTML = `
          <p class="muted small">${intro}Which is which? Pick a photo and press <kbd>1</kbd> or <kbd>2</kbd> (or click a name under it).
            Arrow keys move between photos.</p>
          <div class="pr-grid">${tiles.map((t, i) => `
            <div class="pr-tile" tabindex="0" data-i="${i}">
              <img src="${esc(medium(t.p.url))}" data-full="${esc(t.p.url)}" alt="">
              <div class="pr-pick">${pickButtons('small')}</div>
              <div class="pr-verdict small"></div>
            </div>`).join('')}</div>
          <div class="row"><button class="primary" data-act="check" disabled>Check <kbd>Enter</kbd></button>
            <span class="pr-score"></span><button class="link small" data-act="skip" hidden>Skip to the quiz</button></div>`;
        const tileEls = [...body.querySelectorAll('.pr-tile')];
        const checkBtn = body.querySelector('[data-act=check]');
        tileEls.forEach(el => el.querySelectorAll('button').forEach(b => { b.tabIndex = -1; }));

        function pick(i, k) {
          if (checked) return;
          picks[i] = k;
          tileEls[i].querySelectorAll('[data-k]').forEach(b => b.classList.toggle('on', +b.dataset.k === k));
          tileEls[i].classList.add('picked');
          checkBtn.disabled = picks.includes(null);
          // On to the next photo still unlabeled (after this one, wrapping), or to Check.
          const order = [...tiles.keys()].map(j => (i + 1 + j) % tiles.length);
          const nextI = order.find(j => picks[j] === null);
          focus(nextI === undefined ? checkBtn : tileEls[nextI]);
        }
        function check() {
          checked = true;
          let right = 0;
          tiles.forEach((t, i) => {
            const ok = picks[i] === t.k;
            if (ok) right++;
            tileEls[i].classList.add(ok ? 'ok' : 'bad');
            tileEls[i].querySelector('.pr-verdict').innerHTML = (ok ? '✓ ' : '✗ It’s ') + label(t.k) + credit(t.p);
            tileEls[i].querySelectorAll('button').forEach(b => { b.disabled = true; });
          });
          const all = right === tiles.length;
          me.done = all; // coming back to Sort after a grid that's all right starts a new one
          body.querySelector('.pr-score').textContent = all ? `All ${right} right!` : `${right} of ${tiles.length} right. Look at the ones you missed, then try another grid.`;
          checkBtn.innerHTML = all ? 'Next: quiz <kbd>Enter</kbd>' : 'Another grid <kbd>Enter</kbd>';
          checkBtn.disabled = false;
          checkBtn.onclick = goOn;
          if (!all) {
            const skip = body.querySelector('[data-act=skip]');
            skip.hidden = false;
            skip.onclick = () => goTo(2);
          }
          focus(checkBtn);
        }
        function goOn() {
          if (picks.every((k, i) => k === tiles[i].k)) goTo(2);
          else sort(round + 1);
        }
        body.querySelector('.pr-grid').addEventListener('click', e => {
          const b = e.target.closest('button[data-k]');
          if (b) pick(+b.closest('.pr-tile').dataset.i, +b.dataset.k);
        });
        checkBtn.onclick = check;
        me.onKey = e => {
          const tile = document.activeElement && document.activeElement.closest && document.activeElement.closest('.pr-tile');
          const at = tile ? +tile.dataset.i : -1;
          if (e.key === '1' || e.key === '2') {
            const i = at >= 0 ? at : picks.indexOf(null);
            if (i >= 0) pick(i, +e.key - 1);
            return true;
          }
          const move = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
          if (move) {
            focus(tileEls[at < 0 ? 0 : (at + move + tiles.length) % tiles.length]);
            return true;
          }
          if (e.key === 'Enter') {
            if (checked) goOn();
            else if (!picks.includes(null)) check();
            return true;
          }
          return false;
        };
        focus(tileEls[0]);
      }

      // ---------- 3. quiz ----------
      function quiz() {
        const me = pane(2), body = me.el;
        const left = [[], []];
        let last = null;
        function draw() {
          const k = Math.random() < 0.5 ? 0 : 1;
          if (!left[k].length) {
            // Photos that weren't in a grid, if there are enough; otherwise all of them.
            const fresh = sets[k].rest.filter(p => !sets[k].inGrids.has(p));
            left[k] = shuffle(fresh.length >= 3 ? fresh : sets[k].rest.slice());
            if (left[k][0] === last && left[k].length > 1) left[k].push(left[k].shift());
          }
          last = left[k].shift();
          return { p: last, k };
        }
        let streak = 0, n = 0, right = 0, q = null, upcoming = draw(), answered = false, waiting = false;
        // Left the quiz just after a right answer (before the next photo came up): go on to it now.
        me.resume = () => { if (!waiting) return false; after(); return true; };

        function show() {
          q = upcoming;
          upcoming = draw();
          Photos.preload(upcoming.p.url);
          answered = false;
          body.innerHTML = `
            <div class="pr-quiz">
              <div class="pr-photo"><img src="${esc(q.p.url)}" data-full="${esc(q.p.url)}" alt=""></div>
              ${credit(q.p)}
              <div class="row pr-answers">${pickButtons()}</div>
              <div class="pr-fb"></div>
              <div class="muted small">Right in a row: ${streak} of ${STREAK}</div>
            </div>`;
          body.querySelectorAll('.pr-answers button').forEach(b => { b.onclick = () => answer(+b.dataset.k); });
          me.onKey = e => {
            if (!answered && (e.key === '1' || e.key === '2')) { answer(+e.key - 1); return true; }
            if (answered && e.key === 'Enter') { clearTimeout(timer); after(); return true; }
            return false;
          };
          focus(body.querySelector('.pr-answers button'));
        }
        function answer(k) {
          if (answered) return;
          answered = true;
          n++;
          const ok = k === q.k;
          if (ok) { right++; streak++; } else streak = 0;
          body.querySelectorAll('.pr-answers button').forEach(b => {
            b.disabled = true;
            if (+b.dataset.k === q.k) b.classList.add('on');
          });
          body.querySelector('.pr-fb').innerHTML = ok
            ? `<div class="feedback ok">✓ ${label(q.k)}</div>`
            : `<div class="feedback bad">✗ No, it’s ${label(q.k)}.</div>
               <button class="primary" data-act="next">Next <kbd>Enter</kbd></button>`;
          body.querySelector('.pr-quiz .muted.small').textContent = `Right in a row: ${streak} of ${STREAK}`;
          if (ok) { waiting = true; timer = setTimeout(after, NEXT_MS); }
          else {
            const nb = body.querySelector('[data-act=next]');
            nb.onclick = after;
            focus(nb);
          }
        }
        function after() {
          waiting = false;
          if (streak >= STREAK || n >= MAX_QUIZ) finish();
          else show();
        }
        function finish() {
          const won = streak >= STREAK;
          me.done = true; // coming back to Quiz starts a new one
          body.innerHTML = `
            <div class="pr-done">
              <p>${won ? `🎉 ${STREAK} right in a row!` : `That’s ${n} photos. Take a break and come back to these two later.`}
                You got ${right} of ${n} right.</p>
              <div class="row"><button class="primary" data-act="close">Back to the card <kbd>Enter</kbd></button>
                <button data-act="again">Practice again</button></div>
            </div>`;
          body.querySelector('[data-act=close]').onclick = () => dlg.close();
          body.querySelector('[data-act=again]').onclick = () => {
            panes.forEach(p => p && p.el.remove());
            panes.length = 0;
            compare();
          };
          me.onKey = e => { if (e.key !== 'Enter') return false; dlg.close(); return true; };
          focus(body.querySelector('[data-act=close]'));
        }
        show();
      }
    });
  }

  return { open, confusions, STREAK };
})();
