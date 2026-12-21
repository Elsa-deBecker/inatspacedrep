# iNat Spaced Repetition

Anki-style spaced repetition for learning to identify taxa, except every review shows a
**different photo**: a random research-grade iNaturalist observation that has exactly one
photo, licensed CC0, CC BY, or CC BY-NC. Because you never see the same photo twice in a row
(until a taxon's supply runs out), you learn the organism instead of memorizing the picture.

## Running it

Open the hosted copy on GitHub Pages (works on phones too), or double-click `index.html` to run it
from disk. Either way it runs entirely in your browser with no install, build step, or server.
Data is saved in the browser's local storage; use **Export** on the home screen for backups.

**Install it and study offline (hosted copy only).** On GitHub Pages the app can be installed to a phone's home
screen or as a desktop app (your browser's *Install* or *Add to Home Screen*), and it keeps working without a
connection. Every photo and map tile you've seen is saved (up to about 600 photos), and offline, Study picks only
from saved photos: unseen ones it downloaded ahead of time first, then repeats. Reviews made offline are saved as
usual and synced when you're back online. Adding cards, new photos and maps need a connection. Opened from disk, the
app works as before but can't be installed or used offline (browsers only allow that for https sites).

## Syncing between devices

The home screen's **Sync between devices** panel stores your data in a private GitHub Gist.
[Create a classic token](https://github.com/settings/tokens/new?scopes=gist&description=iNat%20SRS%20sync)
with only the `gist` scope and paste it in on each device. The first device creates the gist; the
others find it automatically. The app then syncs when you open it, when you return to the tab, and
about 20 seconds after any change. Each sync downloads the gist, merges it in (the same merge as
**Import**), and uploads the result only if anything changed, so no review is ever lost.

Note that the GitHub Pages copy and the double-clicked local copy are different origins with
separate storage. Connect both to sync them, or just use one.

## Features

- **Cards can be any rank**, from kingdom down to subspecies. A genus card shows photos of any member of that genus.
- **Broader cards exclude narrower ones in the same deck.** With cards for *Anatini* and Mallard, the Anatini card
  never shows Mallards, so it trains "a dabbler that isn't a Mallard" (Mallards are ~70% of *Anas* photos on iNat,
  so without this the broad card would mostly be a second Mallard card). The answer side says what's excluded.
- **Photo filters** limit which observations a card's photos come from: place, annotations ("is" or "is not",
  e.g. Life Stage, Sex, Alive or Dead, Evidence of Presence, Flowers and Fruits), a month range (can wrap around
  the new year) and a date range.
  - Set defaults for the whole deck, then add filters per card on top (a card's place, months and dates replace
    the deck's; annotations from both apply). Cards can also ignore the deck's place or other filters.
  - **Add taxa in batches with different filters.** *Photo filters for the cards you add* (above the add tabs) applies
    to cards added by any method, and every Add button names the filters it will use. Cards save as soon as they're
    added; after each batch, *Add another batch with different filters* clears the filters for the next one.
    Re-adding a card that exists with different filters asks whether to change them.
  - "Is not" keeps unannotated observations, while "is" only keeps annotated ones, so prefer "is not" where it fits.
- **Three ways to add taxa:**
  - Search with autocomplete.
  - Paste a list of names. Names the app already knows (from any deck) match instantly; the rest are looked up at iNat's
    rate limit of about one per second, and each row appears as soon as it's found. Anything that isn't an exact match is flagged for you to check.
  - Generate from iNat: the top *N* most-observed species within a taxon, counted with the current photo filters
    (so a place and months filter gives the commonest species there and then).
- **Two review modes**, set per deck:
  - Recall, then self-grade: Space to reveal, 1–4 to grade.
  - Type the name: scientific (`Genus species` or `G. species`) or common name, typo-tolerant, with a suggested grade you can override.
  - A typo is only forgiven if it isn't another taxon's name: before accepting a near miss, the app checks the
    names it knows and asks iNat, so "Common Teal" on a Common Tern card is wrong, not a typo.
  - If the app rejects what you typed but you grade it as right anyway (Hard, Good or Easy), it asks whether to
    **accept that name for the card** from now on (Enter or Y: yes; Esc or N: no). An accepted name belongs to
    that card, and typing it on another card of the deck is understood as naming that card. Accepted names
    sync, travel with the card when it's moved or copied, and can be removed under *Edit card* while studying.
  - On a broader card, naming the observation's more specific taxon counts as correct (typos allowed, and a
    subspecies observation accepts its species). Naming a taxon the card excludes is wrong, with an explanation.
  - On a narrower card, naming a broader group ("Anas" for a Mallard) is marked wrong as too general.
  - **Practice game for mix-ups:** when you type the name of another card in the same deck, and you've mixed
    those two up before (missed, graded Again; re-shows of a missed photo don't count), a popup offers
    to practice telling them apart (say no and the button by the answer, or P, still opens it). First a few photos of each side by side, then a grid of photos to label
    (1 or 2 on each, Enter to check; any wrong and you get another grid of new photos, until one is all right),
    then a quiz, one photo at a time, until you get 8 right in a row (or after
    40 photos). The step names at the top take you to any step at any time (back to the comparison, say) and
    a grid or quiz you left is still there when you return. It's all keyboard-driven, records nothing, and Esc goes back to the card to grade it. It uses photos
    you've already reviewed first, so it doesn't spoil fresh ones.
- **Scheduling uses FSRS-4.5** (the algorithm modern Anki uses), with 90% target retention, an Anki-style 4am day boundary, and a configurable new-cards-per-day limit.
  - "Again" on a card you've never gotten right brings it back in 1 minute; on a card you'd learned, in 5 minutes.
  - After an "Again", the card comes back with **the same photo**. Getting that right doesn't finish the card: it
    returns about a minute later with a **new photo**, and this repeats until you identify it correctly the first
    time you see a new photo. Only those first-sight answers count toward FSRS; the re-shown photo is practice.
  - A card's **first showing has 4 photos** of the taxon at once (a miss brings back the same 4), in a 2×2 grid that
    fits on one screen, phones included; click or tap a photo to see it full size. Its answer map shows the
    taxon's iNat map (observations and range) without marking the photos.
  - **No scrolling while studying:** each card starts at the top of the page, and the photo is sized so that when
    you reveal the answer, the verdict, the name and the grade buttons appear right under it, in place of the
    answer box and the small map. Details (taxonomy, links, the answer map) are below the buttons.
  - Cards come in **random order** (reshuffled daily), "as added", or **similar together** (a per-deck setting).
  - *Similar together* introduces lookalikes on the same day. Similarity comes from iNat's misidentification data
    (how often each species was mistaken for the other, in the deck's place if it has one), counting only pairs
    confused in *both* directions, so a default guess like "Mallard" doesn't pull every duck in. A card joins a group
    only if it resembles every member. Nested cards never count as lookalikes, and cards with no lookalike in the
    deck are introduced alone. Groups are always finished, and each day stays within 4 of the new-card limit when
    the group sizes allow. The deck page shows which new cards will come together. The data is fetched once per
    card, in the background, as cards are added (or synced in), so studying never waits for it; a card whose data
    hasn't arrived yet is introduced alone.
- **Maps:**
  - Question side: where the photo was taken, shown within its state or province (country as fallback). Obscured locations appear as a dashed circle. This can be turned off per deck.
  - Answer side: the taxon's whole distribution (iNat's observation grid), plus iNat's range map when one exists.
- **Fast card changes:** the next card (taxon, photo, map data) is prepared and its image downloaded while you're still looking at the current one.
- **Photo supply warnings:** if a taxon has fewer than 10 eligible single-photo observations, you get a warning with a one-click option to include multi-photo observations for that card. The first photo with an allowed license is used. **Check photo supply** on the deck page checks every card in advance.
- **Study several decks at once:** tick decks on the home page and press *Study*. Each card keeps its own deck's
  settings (review mode, map, filters), and new cards and reviews from the decks take turns.
- **Managing cards and decks:**
  - Removing cards, deleting decks and every bulk action happen at once and show an **Undo** bar for a few
    seconds (Ctrl+Z works too).
  - On a deck page, tick cards (Shift+click for a range) to flag or unflag, **suspend** (stay in the deck but never
    come up in study), set photo filters, **reset progress** (start over as new), **move** to another deck (with
    review history) or **copy** (starting fresh), or remove them.
  - **Duplicate** a deck from the home page: same settings and cards, no review history.
  - **Card notes:** write your own note on a card as a clue the photo may not give (voice, behavior, habitat,
    range…). It's shown with the photo while you identify the card (and stays up with the answer), and beside its
    photos in the practice game's comparison. Add or change it from the answer (*Add a note*), under *Edit card*, or with the *Note* button
    in the deck's card list. Notes sync and travel with the card when it's moved or copied.
  - While studying, **Edit card** changes the current card's photo filters, and **Remove from deck** removes it,
    without leaving the session.
- **Flag cards** (⚐ on the study screen or the deck page) to come back to later. *Flagged cards* on the home page
  lists them across all decks; a deck page links to its own.
- **"Bad photo, don't show again"** hides an observation permanently, e.g. a blurry shot, a specimen label, or the wrong subject.
  If you've already guessed and seen the answer, it asks whether to **erase that review** (it isn't recorded, and the
  card comes back with a different photo after a random 0–5 minutes, so you can't tell when to expect it) or keep it and grade as usual.
- **Attribution** is shown on every photo, with links to the observation and taxon after you reveal the answer.
  For bird species there's also a link to the species on the Cornell Lab's *All About Birds* (built from the English
  name; that site mostly covers North American birds, so for others the page may not exist).
- **Scheduling settings** (home page):
  - **Target retention** (default 90%): how likely you should be to still know a card when it comes up. Higher
    means shorter intervals and more reviews.
  - **Fit to my reviews**: once you have 400 reviews made on a later day than the card's previous review, the
    memory model's 17 FSRS parameters can be fitted to your own history (it takes a few seconds, in the browser).
    The fit is only kept if it predicts your reviews better than the current parameters, and **Use standard
    parameters** switches back. Both settings sync, and they reschedule every card at once.
- **Storage warnings:** the home page shows how much of the browser's storage (about 5 MB) is in use. If it ever
  fills up, the cache and then the taxon names are cleared to make room for your reviews; if even that isn't
  enough, a banner says your latest reviews aren't being saved and offers an export.

## How it's built (for future extensions)

| File | Role |
|---|---|
| `js/storage.js` | **The only place data is persisted.** Also has export and the idempotent merge. |
| `js/sync.js` | GitHub Gist sync: download → `Store.mergeJSON` → upload. Token kept outside the exported data. |
| `js/fsrs.js` | FSRS scheduler (pure functions); takes the user's weights and target retention. |
| `js/optimize.js` | Fits the FSRS weights to the user's review log (finite-difference Adam on log loss). |
| `js/scheduler.js` | Replays the review log into card states and picks the next card. |
| `js/inat.js` | iNat API client, throttled to about 1 request/sec as iNat requests. |
| `js/filters.js` | Photo filters: deck + card combination, same-deck exclusions, iNat query params, summaries, annotation vocabulary. |
| `js/similar.js` | Lookalike groups for the *Similar together* order (iNat similar_species, fetched in the background and kept). |
| `js/photos.js` | Per-card photo pools (keyed by taxon + filters): sampling, caching, choosing unseen observations, image preloading. |
| `js/maps.js` | Leaflet maps: observation location (question) and taxon distribution and range (answer). |
| `js/modes.js` | Review-mode plugins (`self`, `typed`). |
| `js/practice.js` | The practice game for two cards you keep mixing up (compare, sort a grid, quiz). |
| `js/match.js` | Fuzzy name matching. |
| `js/app.js` | UI (hash router: `#/`, `#/deck/:id`, `#/study/:id[,:id…]`, `#/flagged[/:deckId]`). |
| `sw.js`, `manifest.webmanifest` | Offline support and installing (https only): app files network-first, photos and tiles cache-first. |
| `tests.html`, `tests/tests.js` | Tests. Open `tests.html` in a browser; it runs on a fake in-memory storage, never your real data. |

**Sync-ready data model.** Reviews are an append-only log with unique IDs, and card schedules
are *derived* from the log, never stored. Resetting a card's progress doesn't delete reviews: it stores a
`resetAt` time on the card, and the scheduler ignores reviews from before it. Decks and cards merge last-write-wins by timestamp.
So merging two devices just means unioning their logs; **Import** and `sync.js` both do this.
A different backend (Dropbox, Supabase, etc.) would only need its own download/upload in `sync.js`.

**Planned extension points:**
- *Multiple choice:* register a new mode in `modes.js` with `ReviewModes.register('choice', { label, mount(el, ctx) })`
  that builds distractors and calls `ctx.reveal({ suggested })`.
- *More photo filters:* add the field to the filter object in `filters.js` (`clean`, `combine`, `query`, `parts`)
  and a control in `filterEditor()` in `app.js`. The pool cache key picks it up automatically.

## Notes

- Photo pools are cached in local storage for 30 days (up to 250 observations per taxon) and are not exported. They're refetched as needed.
  When storage fills up, the least recently used pools are deleted to make room. The rest of the cache (lookalike data,
  places, maps, names) is small and slower to rebuild, so it's only cleared, and then the taxa cache (saved under
  its own key), if the decks and reviews still don't fit.
- Leaflet is loaded from cdnjs with an `integrity` hash, so a tampered copy is refused. Updating Leaflet means updating
  the hashes in `index.html` (and the URLs in `sw.js`).
- For very common taxa (more than 10,000 observations), observations are sampled with iNat's random ordering. For rarer taxa, random pages are drawn until the whole set has been seen.
