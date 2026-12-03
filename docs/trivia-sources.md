# Trivia question sources

The bundled Pokémon bank contains 496 reviewed multiple-choice questions: 424
general questions (including 108 hard questions) and 72 National Pokédex landmarks.
Runtime selection gives dex questions a 15% chance, then selects other topics evenly. The bank is local;
rounds do not scrape websites or depend on a trivia API being available.

The TPPC bank contains 186 questions: 48 on history
and retired features, 53 on staff profiles and prizes, 54 on Pokémon-page notes,
24 on items, and 7 on promo history. Mixed rounds choose TPPC 60% of the time
and Pokémon 40%; an explicit category always uses that category. Questions are
selected from the bundled bank within the configured difficulty.

## TPPC wiki sources

The TPPC questions in [trivia_questions.json](../data/trivia_questions.json)
contain 184 wiki-based entries and two manually confirmed entries, reviewed on
December 3, 2026. Wiki references cover 86 articles, including the supporting
Vanillite reference on one manual entry. Their
source is the complete `TPPC+Wiki-20261203122317.xml` export: 1,648 pages,
including 1,554 articles and 94 redirects, with text and one revision per page.
The export's SHA-256 is
`9686bc727f6add45d9e62eea3c3282160acdc4e374693142a90a3c97ea39433a`.

Each wiki-based question keeps a short factual `evidence` paraphrase plus the page title,
revision ID, and revision timestamp. Source links pin the exported revision and
appear after the answer window closes. The full XML supports checking the
paragraph around a fact and comparing item, map, Pokémon, and staff pages.

The two entries marked `source.kind: "manual-review"` record the catalogue
reviewer's confirmation separately from wiki evidence. The wiki confirms a
Vanillite breeding glitch and deletion of the affected Pokémon; the reviewer
supplied the Deerling egg detail. The GoldenMeowth unique-Pokémon-ID-1 answer
also comes from the reviewer and was not independently verified in the export.
These results credit “TPPC community review” without inventing a wiki citation.

- History and retired challenge/event pages supply early mechanics, old prizes,
  and distinctive changes to contests.
- Staff profiles supply historical aliases, collections, and harmless profile
  jokes. Mod-Pokémon ownership, distinct-species counts, and main trainer IDs
  come from the corresponding wiki tables and profiles.
- Pokémon-page notes supply release stories, old breeding methods, gender and
  form quirks, and unusual distribution details.
- Item questions cover breeding rewards, map holders, research recipes, unlocks,
  and uses. Chance-based rewards remain phrased as chances.
- Promo questions use the wiki's dated log, with exact variants and an explicit
  December 3, 2026 snapshot. They count documented weekly entries; consecutive
  weeks of the same promo are distinguished from separate releases. Mod-prize
  counts group a species' Shiny, Dark, Golden, and alternate forms together.

### Difficulty for TPPC players

The bank has 73 easy, 75 medium, and 38 hard questions. Ratings use an
established player's familiarity rather than the age of the fact:

- **Easy:** recognizable community associations, familiar items and mechanics,
  and straightforward facts. **Every Golden Day question is easy**, including
  historical riddles, goldenizing windows, and related outage compensation.
  Those entries carry the `golden-day` tag, checked by the test suite.
- **Medium:** a less familiar fact, staff prize association, item source, or
  release story with plausible alternatives.
- **Hard:** a precise historical distinction, unusual combination, or obscure
  early detail with equally plausible alternatives. A date or an old profile
  joke alone does not justify hard.

Review removed overlapping questions, giveaway clues, arbitrary old counts,
conflicting source claims, and the old Eevee evolution bug. Questions about
staff-bio jokes describe the bio; item rewards do not imply guaranteed drops.
Current staff sections identify eligible names for ID questions, while answers
remain tied to the exported revision. Live trade rates and rarity totals are
excluded. Questions and choices use original wording, and sources are marked
as factual references with `referenceOnly: true`.

The existing `wiki_titles.json` contains 1,648 titles for link lookup. There is
no live wiki fetch or automatic question generation when a round starts.

### Completed manual review

The user completed the TPPC bank review on December 3, 2026. The final pass
applied all 54 annotations: revised difficulty ratings, more plausible choices,
and clearer wording. The 2022 and 2024 Valentine questions share the requested
choice set, with each answer index preserved for its own correct pair. The
Rotom breeding question asks for the full placement requirement, so an option
that unnecessarily restricts Rotom to slot 2 is not also correct. The forum
software names were verified against official project/vendor sources.

The original review file and earlier revisions remain unchanged so their line
annotations can still be located. The final review copy uses stable IDs as well
as the new numbering. Every Golden Day question remains easy.

## Provenance and licenses

- [PokeQuiz](https://github.com/Dechrissen/PokeQuiz), by Derek Andersen
  (Dechrissen), supplies region, town, landmark, professor, team, Gym, badge,
  rival, and Champion facts. The SQLite database was read at commit
  `23389d617ebc176a7caaa13760160888d039b3fd`. Spectreon supplies the question
  wording, difficulty assignments, and distractors. Its MIT notice is retained
  in [PokeQuiz-MIT.txt](../data/licenses/PokeQuiz-MIT.txt).
- [PokéAPI](https://pokeapi.co/docs/v2), by Paul Hallett and contributors,
  supplies English names, types, evolution methods, items, abilities, moves,
  type effectiveness, and National Pokédex numbers. CSV data was read from
  [PokeAPI/pokeapi](https://github.com/PokeAPI/pokeapi) at commit
  `5ee47a9a9c1229632ec4b473a9c1c53026e005dd`. Questions are written from those
  facts; no Pokédex flavor text is copied. The BSD notice is retained in
  [PokeAPI-BSD-3-Clause.txt](../data/licenses/PokeAPI-BSD-3-Clause.txt).
- [Open Trivia DB](https://opentdb.com/), with its contributing question
  authors, supplies 29 adapted questions in the separate file
  [opentdb_pokemon_questions.json](../data/opentdb_pokemon_questions.json).
  These were selected from the
  [public 2024-12-27 snapshot](https://gist.github.com/jbaranski/a3c10856b750441663eec71739d49e43),
  accessed on 2026-10-17. HTML entities were decoded, difficulty and topic
  assigned, some wording clarified, and some distractors replaced. This adapted
  question collection is distributed under
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), as required by
  [Open Trivia DB's data terms](https://opentdb.com/api_config.php). Result
  messages credit Open Trivia DB, identify adaptations, and link that license.
- [Pokémon Showdown](https://github.com/smogon/pokemon-showdown), by Guangcong
  Luo and contributors, supplies the mechanics references for 70 new hard
  questions. Battle data and generation-specific overrides were read at commit
  `f0e61e58ad297885578231746036438e1b42f40a`. Each question links to the relevant
  file and line at that revision. The MIT notice is retained in
  [PokemonShowdown-MIT.txt](../data/licenses/PokemonShowdown-MIT.txt).
- [Bulbapedia](https://bulbapedia.bulbagarden.net/wiki/Main_Page) supplies
  factual references for 30 new hard questions covering unusual evolution
  conditions, Regi puzzles, Battle Frontier rules, and spin-offs. Each links to
  its reference article and records a review date of 2026-10-18. These questions
  and distractors use original wording; article prose and existing quizzes are
  not reproduced. Their metadata uses `referenceOnly: true` to distinguish a
  factual citation from adapted licensed question text.

The 100 new hard questions are bundled separately in
[pokemon_hard_trivia_questions.json](../data/pokemon_hard_trivia_questions.json).
They use the repository's license for original wording. Upstream license notices
are retained for the referenced code/data, while Open Trivia DB adaptations keep
their own separate share-alike licensing.

Source metadata accompanies every Pokémon question and appears after the answer
window closes. Each PokeQuiz question links to the pinned database; PokéAPI
questions link to their relevant API resource. The commits above identify the
data reviewed even if live API values later change. Data licenses apply to their
respective source-derived content; the Open Trivia DB adaptations are kept
separate from the other bank and bot code.

## Pokémon content review

The imported databases are source material, not automatically trusted answers.
Version-dependent questions name the games or form when needed. Type matchups
use the modern 18-type chart without Abilities, weather, or other modifiers.
Standard, regional, Mega, and Primal forms are distinguished where relevant.
Reversed dual-type order cannot create two correct choices. Answer choices are
shuffled on every round.

Difficulty is stored on each question; it is never randomly assigned at runtime.
The picker can randomly select a difficulty when configured for `all`, but each
question retains its reviewed rating. Generation alone is not a difficulty rule:

- **Easy:** direct evolution recognition, Gym type specialities, common move and
  Pokémon types, basic characters and game regions, and familiar evolution stones.
- **Medium:** specific badges or locations, trade items, less familiar stones,
  regional or misleading types, Hidden Abilities, and type-effectiveness details.
- **Hard:** generation-specific battle quirks, non-obvious move/Ability/item
  interactions, precise evolution conditions, challenge rules, and spin-off
  details, alongside the existing obscure world and history questions.
  Dex landmarks keep their separately configured recognition/distractor tiers.

Hard questions name the game or generation whenever a rule changed. The review
checks exceptions (for example, Ring Target versus Levitate, and Punching Glove
versus Unseen Fist), plausible distractors, and exactly one correct choice.
Basic pre-evolutions, Gym specialities, and ordinary type recall stay in their
existing easier tiers. The 15% dex draw is made before recent-question filtering,
so exhausting the general bank cannot force additional dex rounds.

Excluded source entries include an incorrect claim that Rhyhorn was the first
Pokémon designed, ambiguous anime counts, outdated publishing information,
unqualified move-availability questions, and Kukui/Hau described as reigning
Alola Champions. Team Plasma's leadership is omitted rather than treating one
name as correct across versions.

## Editing and refreshing

General questions and dex landmarks live in
[pokemon_trivia_questions.json](../data/pokemon_trivia_questions.json), with
the expanded hard bank in
[pokemon_hard_trivia_questions.json](../data/pokemon_hard_trivia_questions.json).
Open Trivia DB adaptations remain in their separate file so provenance and
share-alike licensing stay explicit. No bulk online refresh runs automatically.

TPPC additions belong in [trivia_questions.json](../data/trivia_questions.json).
Use `category: "tppc"`, a `history`, `staff`, `pokemon-notes`, `items`, or
`promos` topic, and the same question/choice/difficulty fields. Include a wiki source URL
pinned to its `revisionId`, with a relevant section anchor, `page`,
`revisionTimestamp`, `referenceOnly: true`, a `reviewedOn` date, and a short
factual `evidence` paraphrase. Tag Golden Day material `golden-day` and rate
it easy. Check the whole source paragraph and all four choices; search-result
snippets alone can assign a profile fact to the wrong staff member. Recheck
overlapping facts across the five topics.
Check distractors for actual release or obtaining methods as well: a wiki page
or sprite alone does not establish availability. Map questions should retain a
single correct map/item match even when distractors come from other maps.
For a manually confirmed addition without a published source, use
`source.kind: "manual-review"`, a descriptive `name`, `referenceOnly: true`,
`reviewedOn`, and `confirmedFacts`. Explain the verification limit in `evidence`;
put any partial wiki evidence in `supportingReferences`, rather than claiming
that it supports details absent from the page.

Each Pokémon entry needs a stable unique `id`, `category: "pokemon"`, `difficulty`
(`easy`, `medium`, or `hard`), a `topic`, a question, four distinct choices,
`answerIndex` (zero-based), and `source` metadata (`name`, `url`, plus `license`
for adapted code/data or `referenceOnly: true` and `reviewedOn` for original
questions based on factual references).
Verify that exactly one choice is correct, including equivalent type orders or
alternate spellings. Updating an answer must also update its source and scope.

Dex entries additionally require `topic: "pokedex"`, `dexNumber`, and
`dexDirection`: `name` asks which Pokémon occupies a memorable number;
`number` asks a recognizable Pokémon's number. The direction and difficulty
must be explicitly allowed in [configs/trivia.js](../configs/trivia.js).
Arbitrary dex entries are rejected by the loader.

After editing, run:

```sh
npx vitest run tests/tools/trivia.test.js tests/tools/trivia.answers.test.js --maxWorkers=1
```

Restart the bot to load the changed bank. Successfully posted questions, including
unanswered rounds, are recorded per server in `trivia_question_history`. Recent history
survives restarts and score resets. Selection targets a 14-day cooldown; manual
and scheduled rounds use the same history. A failed post does not consume a
question. The default schedule remains one round every three hours.

Category, difficulty, and the 15% dex draw happen before cooldown filtering, so
history does not alter the 60% TPPC / 40% Pokémon split. If every question in the
chosen pool is within its cooldown, selection falls back to the least recently
shown question, with random tie-breaking. This keeps narrowly filtered games
available; the cooldown is a target rather than a strict guarantee for tiny
pools. At the default cadence there are 112 rounds in 14 days, roughly 67 TPPC
rounds spread over three difficulties. History cannot reconstruct rounds posted
before this feature was installed.

### Memory and storage limits

The table keeps one timestamp per server/question, updated in place. Reads only
load the last 14 days. An index on `last_asked_at_ms` supports global retention
cleanup, including inactive servers: the scheduler deletes at most 1,000 expired
rows per batch, hourly when caught up and once a minute while batches remain
full. Cleanup runs even with automatic rounds disabled. Expired rows free space
for MySQL to reuse; the bot does not rebuild tables on each cleanup.

Successful history reads are used for the current selection and then discarded.
The RAM fallback cache is capped at 100 servers with least-recently-used eviction.
Each server retains at most 20 recent IDs and one pending timestamp per known
question; a successful database write removes that pending timestamp. Inactive
cache entries and individual timestamps expire after 14 days when next accessed.
No per-round history or per-member answer data is stored in this history table.
