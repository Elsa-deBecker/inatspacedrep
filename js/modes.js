// Review modes are plugins. Each mode renders the "answer prompt" under the photo and
// calls ctx.reveal({ suggested, feedbackHtml }) when the user has committed to an answer.
// The review screen then shows the answer and the Again/Hard/Good/Easy buttons.
//
// To add a mode later (e.g. multiple choice), call ReviewModes.register('choice', {...}).
// ctx provides: { taxon, photo, deckId, answerGroups, lookupOthers(text, groups), reveal(result), escape(str) }.
// answerGroups is the input for Match.check (card, more-specific, excluded, broader and other taxa).
// lookupOthers finds more taxa named like the answer on iNat (to rule out a typo-tolerant false match).
// A multiple-choice mode would build its distractors (e.g. via INat taxa/similar_species
// or sibling taxa in the deck) inside mount(), then call ctx.reveal with a suggested grade.
'use strict';

const ReviewModes = (() => {
  const modes = new Map();
  const register = (id, mode) => modes.set(id, Object.assign({ id }, mode));
  const get = id => modes.get(id) || modes.get('self');
  const list = () => [...modes.values()];
  return { register, get, list };
})();

// ---------- Self-graded (Anki style) ----------
ReviewModes.register('self', {
  label: 'Recall, then self-grade',
  mount(el, ctx) {
    el.innerHTML = `<button class="primary big" data-act="show">Show answer <kbd>Space</kbd></button>`;
    el.querySelector('[data-act=show]').onclick = () => ctx.reveal({ suggested: null });
    el.querySelector('button').focus({ preventScroll: true }); // the card starts at the top: don't scroll
  },
  onKey(e, ctx) {
    if (e.key === ' ' || e.key === 'Enter') { ctx.reveal({ suggested: null }); return true; }
    return false;
  },
});

// ---------- Type the name ----------
ReviewModes.register('typed', {
  label: 'Type the name',
  mount(el, ctx) {
    el.innerHTML = `
      <form class="typed" autocomplete="off">
        <input type="text" name="answer" placeholder="Scientific (or G. species) or common name…" spellcheck="false" autocapitalize="off">
        <button class="primary" type="submit">Check</button>
        <button type="button" data-act="idk">Don't know</button>
      </form>`;
    const form = el.querySelector('form');
    const input = form.answer;
    input.focus({ preventScroll: true }); // the card starts at the top: don't scroll down to the box
    const LOOKUP_MS = 4000; // don't keep the user waiting longer than this for the name check
    form.onsubmit = async e => {
      e.preventDefault();
      if (input.disabled) return;
      const text = input.value;
      const groups = ctx.answerGroups;
      let r = Match.check(text, groups);
      if (r.result === 'empty') { input.focus(); return; }
      input.disabled = true;
      // Accepted only thanks to typo tolerance? Ask iNat whether it's the exact name of another taxon.
      if (Match.acceptedByTypo(r) && ctx.lookupOthers) {
        const btn = form.querySelector('button[type=submit]');
        btn.disabled = true;
        btn.textContent = 'Checking…';
        const timeout = new Promise(res => setTimeout(() => res(null), LOOKUP_MS));
        const more = await Promise.race([ctx.lookupOthers(text, groups).catch(() => null), timeout]);
        if (!el.isConnected) return;
        btn.textContent = 'Check';
        if (more && more.length) r = Match.check(text, Object.assign({}, groups, { others: [...groups.others, ...more] }));
      }
      const x = ctx.escape;
      const you = `You typed: <b>${x(text)}</b>`;
      const cardLabel = x(ctx.taxon.commonName || ctx.taxon.name);
      const fb = {
        exact: ['ok', `✓ Correct. ${you}`, 3],
        close: ['ok', `✓ Close enough. ${you}`, 3],
        specific: ['ok', `✓ ${r.close ? 'Close enough to' : 'Correct:'} ${x(r.label)}, more specific than this card asks. ${you}`, 3],
        excluded: ['bad', `✗ Not ${x(r.label)}. This card never shows ${x(r.label)}, since it has its own card in this deck. ${you}`, 1],
        broad: ['bad', `✗ Right, but too general: ${x(r.label)} includes more than this. The card asks for ${cardLabel}. ${you}`, 1],
        other: ['bad', `✗ Incorrect: that's the name of ${x(r.label)}, a different taxon. ${you}`, 1],
        wrong: ['bad', `✗ Incorrect. ${you}`, 1],
      }[r.result];
      // answer: lets the study screen offer to accept this name for the card if you grade it as right anyway.
      ctx.reveal({ suggested: fb[2], feedbackHtml: `<div class="feedback ${fb[0]}">${fb[1]}</div>`,
        answer: { text: text.trim(), rejected: fb[2] === 1, result: r.result, label: r.label || null, id: r.id || null } });
    };
    form.querySelector('[data-act=idk]').onclick = () =>
      ctx.reveal({ suggested: 1, feedbackHtml: `<div class="feedback bad">Didn't know.</div>` });
  },
});
