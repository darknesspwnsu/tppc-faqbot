# Spectreon User Manual

This manual documents all user-facing and admin-facing features, commands, options, and common responses. It is written for both general users and server staff. Admin-only commands are listed in the **Admin Appendix** and referenced where relevant.

---

## Table of Contents

1. General Behavior & Conventions
2. Getting Started
3. Trades & IDs
4. Info Commands
5. Verification Commands
6. RPG Commands
7. Tools & Utilities
8. Contests
9. Games
10. Fun / Toybox
11. Admin Appendix
12. Troubleshooting & Common Errors

---

## 1) General Behavior & Conventions

- **Bang commands** use `!command` (some also support `?command`).
- **Slash commands** use `/command` and often respond **ephemerally** (private), especially for admin or account actions.
- **Permissions**: some commands require admin/privileged users. These are listed in the **Admin Appendix**.
- **Channel restrictions**: some commands are limited to specific channels per server; restricted commands may be silent or return a short warning.
- **DM behavior**: features that DM you can fail if your DMs are closed. You’ll usually see a friendly error.
- **Input parsing**: commands are generally case-insensitive for keywords; Pokémon names are tolerant of form prefixes (s/d/g) in many RPG tools.

**Common error patterns:**
- Missing arguments often return a short usage guide.
- Invalid arguments usually return a specific error (e.g., “Unknown Pokémon name”, “Invalid argument”, “Usage: …”).
- Some lookup-style commands respond silently if no results are found.

---

## 2) Getting Started

- Use `/help` to open the private help menu (best starting point).
- Use `!help categories` or `!help allcategories` to see public categories.
- Use `/verifyme` to link your TPPC forums account (if your server has verification enabled).
- Use `!id add <number>` to save your TPPC RPG ID for use by other commands.

---

## 3) Trades & IDs

### `!id` (and `/id`)
Save and look up TPPC IDs.

**Bang usage:**
- `!id add <number> [label]`
- `!id del` (delete all)
- `!id del <id|label>`
- `!id setdefault <id|label>`
- `!id` (default ID)
- `!id all` (list all)
- `!id <label>` (lookup label)
- `!id @user` / `!id @user all` / `!id @user <label>`

**Slash usage:**
- `/id action:<add|del|delall|get|list|setdefault> value:<id> label:<label> target:<id|label> user:<user> users:<mentions>`

**Rules:**
- Max 5 IDs per user
- Labels: letters/numbers/underscore/hyphen, 1–20 chars
- Reserved labels: `all`, `help`

**Invalid input:**
- Bad ID or label → returns usage or validation error

### `!ft` / `!lf` (Trading lists)
Create and view “is trading” and “is looking for” lists.

**Usage:**
- `!ft add <list>` — save your trading list
- `!ft append <list>` — append to your trading list
- `!ft del` — clear your trading list
- `!ft [@user...]` — show trading list(s)
- `!lf add <list>` — save your looking‑for list
- `!lf append <list>` — append to your looking‑for list
- `!lf del` — clear your looking‑for list
- `!lf [@user...]` — show looking‑for list(s)

**Shortcuts:**
- `!ftadd <text>` → `!ft add <text>`
- `!ftdel` → `!ft del`
- `!lfadd <text>` → `!lf add <text>`
- `!lfdel` → `!lf del`

**Invalid input:**
- Missing list text on add → usage hint
- Saving or appending a list that would exceed 25 lines (including blank lines) → asks you to shorten your list and try again; your saved list stays unchanged
- Clearing when empty → “Nothing to clear!”

Existing lists over 25 lines remain viewable and can be cleared or replaced with a list of 25 lines or fewer.

---

## 4) Info Commands

### `/help`
**What it does:** Private, interactive help menu with categorized commands.
- **Usage:** `/help` or `/help category:<Category>`
- **Invalid input:** If the category is unknown, it falls back to the default page.

### `!help` (aliases: `!helpme`, `!h`)
**What it does:** Public help.
- `!help` → redirects to `/help`.
- `!help <category>` → shows that category in public embeds, with additional pages for long categories (Admin category is hidden).
- `!help categories` → list public categories.
- **Invalid input:** `Unknown help category` message.

### `!faq <question>`
Ask the FAQ bot a specific question.
- **Example:** `!faq how do I goldenize?`
- **Missing input:** prompts you to ask a specific question + provides FAQ link.
- **No confident match:** may not respond.

### `!wiki <term>` (alias: `!w`)
Searches the TPPC wiki and posts matching links.
- **Missing input:** no response.
- **No matches:** no response.

### `!ng` / `!ngs`
Anyone can read the shared NG message. Admins and privileged users in any server running the bot can update it for everyone. Changes take effect immediately and persist across restarts.

- `!ng set <text>` replaces the entire message. Paste as many lines as you need in one Discord message.
- `!ng clear` clears the message. Readers then see “No NG message is set.”

For example, send this as a single message:

```text
!ng set
Kangaskhan: Kangaskhan + Leftovers // Drampa + Upgrade // Pidgey + Silph Scope
Stantler: Stantler + Swap Token // Turtwig + Small Charm // Gible + Rough Pearl
```

### `!rules [discord|rpg|forums]`
Returns relevant rules links.
- **No argument:** lists all rule links.
- **Invalid argument:** replies with usage.

### `!glossary <term>` (alias: `!g`)
Looks up a glossary term.
- **Missing input:** no response.
- **Unknown term:** no response.

### `!events` and `/events`
Shows current and upcoming TPPC events.
- `!events` → next 2 months
- `!events all` or `/events all` → all events
- `!events help` → detailed help + subscription instructions

**Notes:**
- Events list shows **Active** and **Upcoming** sections.
- Recurring events are marked with `*` and explained in the footer.
- Random events show “timing varies”.
- Team Rocket takeover alerts are paused while the v9 event is unconfirmed. Saved subscriptions remain in place and can still be removed.

### `/subscriptions` (Event subscriptions)
Manage event subscriptions (DMs required).
- `subscribe event_ids:<id[,id]>` (supports `all`)
- `unsubscribe event_ids:<id[,id]>`
- `unsub_all`
- `list`

**Examples:**
- `/subscriptions subscribe event_ids:scatterbug,deerling`
- `/subscriptions subscribe event_ids:discord_announcements`

**Invalid / edge cases:**
- Unknown IDs → “Unknown event IDs: …”
- No active subs on unsubscribe/unsub_all → “You have no active subscriptions.”
- Re-subscribing → “You are already subscribed to those event(s).”

**Admin announcements subscription:**
- `discord_announcements` forwards official staff announcements via DM.

---

## 5) Verification Commands

### `/verifyme`
Links your TPPC forums account for server verification.

**Usage (choose exactly one):**
- `/verifyme username:<forums username>` — bot sends you a forum PM with a code
- `/verifyme securitytoken:<code>` — submit the code you received

**Common responses:**
- If verification isn’t configured: “Verification is not configured for this server.”
- If both or neither options provided: usage guidance
- If already verified: confirms you don’t need to verify again
- If DM fails: you’ll receive an ephemeral warning

### `/whois`
Looks up what forums account a Discord user is verified as.
- **Usage:** `/whois user:@user`
- **Response:** verified forum username, or “not verified.”

### `/unverify` (Admin/Privileged)
See **Admin Appendix**.

---

## 6) RPG Commands

### `!leaderboard` (aliases: `!ld`, `!lb`, `!leader`)
Bare `!lb` or `!leaderboard` shows a short guide to `!lb yap`, `!lb points`,
and `!lb help`. Run `!lb help` for all options, including TPPC RPG leaderboards.
Only Battle Gauntlet, Safari Zone, Speed Tower, Battle Roulette, Radio Tower and Training Challenge use tabbed cards. Other leaderboards use typed commands.

Everyone can see a challenge card. Only the person who ran the command can switch tabs, change pages or use its forms. Run the same command to open your own card. For example, `!lb speed` starts on **Standings** and `!info speed` starts on **Winner’s Circle**. Both cards also have **Hall of Fame** and **Tiers**. Use **Previous** and **Next** for long lists.

Buttons expire five minutes after the card appears. The two-second cooldown applies per person per channel across `!lb` and `!info`. Admins and privileged users skip the cooldown. Ownership still applies to everyone. Custom boards keep their usual access rules.
TPPC standings, challenge history, Hall of Fame, and custom boards use the shared
gold embed style. Source ranks and cache ages stay visible; long custom `--all`
results split into numbered pages without dropping participants.
- **Usage (standings):**
  - `!lb gauntlet` — today’s Battle Gauntlet standings
  - `!lb safari` — today’s Safari Zone points. Use `!lb safari weekly` for this week. `safarizone` and `sz` also work.
  - `!lb tc` — top five places in the [Training Challenge rankings](https://www.tppcrpg.net/ranks_training.php), including ties. The RPG updates these rankings daily around 7 AM TPPC time.
  - `!lb roulette` or `!lb br` — today’s Battle Roulette wins. Add `weekly` or `monthly` for standings with battle dates.
  - `!lb radio [1-10]` — this week’s [Radio Tower](https://www.tppcrpg.net/radio_tower.php) trainers, points and factions. Defaults to five places including ties. The antenna total and goal appear above the standings.
  - `!lb radio factions` or `!lb radio teams` — all factions ranked by this week’s points
  - `!lb radio lastweek` — last week’s raffle winner, winning team and antenna result. Unannounced results show as pending.
  - `!lb speed` or `!lb speedtower` — today’s Speed Tower standings with moves and time
  - `!lb speed hof` — public Speed Tower records for all time, this month and yesterday
  - `!lb swarm [1-10]` — the top reporters in the [current swarm](https://www.tppcrpg.net/swarms.php), ranked by Pokémon spotted. Defaults to five trainers. Use `!lb swarm 10` for the full top ten.
  - `!lb trainers [1-20]` — [trainers by team level](https://www.tppcrpg.net/ranks_team.php), calculated from the combined experience of each trainer’s starting six
  - `!lb faction [1-5]` — [the highest-level trainer in each faction](https://www.tppcrpg.net/top_trainers.php)
  - `!lb factionpoints [1-20]` — [individual trainers by faction points](https://www.tppcrpg.net/ranks_faction.php), with their faction and title
  - `!lb pokemon [1-20]` — [individual Pokémon by level](https://www.tppcrpg.net/ranks_individual.php)
  - `!lb pokemon <name> [1-20]` or `!lb poke <name> [1-20]` — filter by species, form or variant. For example, `!lb poke g.bulbasaur 2` returns the two highest-ranked GoldenBulbasaur with their global ranks.
  - `!lb <customlb> [participant]` — custom leaderboard (top 5; quote names with spaces)
  - Admin: `!lb <customlb> --all` or `!lb <customlb> --10` (quote names with spaces)
- Safari Zone and Battle Roulette accept `daily` explicitly and show every trainer tied in the top five places.
- Trainer, faction and Pokémon rankings show five results by default. If a custom board shares an RPG command name, use quotes to select it, as in `!lb "safari"`.
- **History** counts first-place finishes since v9. Each trainer listed at rank 1 gets one title per snapshot. A run that takes the lead after the snapshot can be missed. All times below use TPPC time.
  - `!lb gauntlet history`, `!lb speed history` (or `!lb speedtower history`) and `!lb br history` (or `!lb roulette history`) — daily standings at 11:58 PM
  - `!lb br weekly history` or `!lb roulette weekly history` — Saturday’s weekly standings at 11:58 PM
  - `!lb safari history` or `!lb safari weekly history` — Saturday’s weekly contest at 10 PM
  - `!lb tc history` — Sunday’s Training Challenge rankings at 9 AM
- Event standings refresh on request after five minutes or at TPPC midnight. **Winner’s Circle** on Gauntlet, Safari Zone, Speed Tower and Battle Roulette opens the matching `!info` card. Use the typed commands above for history.

**Invalid input:**
- Unknown subcommand → usage block
- Counts outside 1–20 for trainers, faction points or Pokémon, or outside 1–5 for faction leaders → error
- History for trainers, faction leaders, faction points or Pokémon → “History is not tracked for this challenge.”

### `!powerplant` / `!pp`
Shows the current [Power Plant](https://www.tppcrpg.net/power_plant.php) controller and ranks each faction by energy produced this month. Last month’s winner controls the plant until the end of this month.

### `/findmyid`
Use `/findmyid name:<trainer name>` to search by all or part of a name. Only you can see the matching names and trainer IDs. If several names match, use the ID you want with `/viewbox` or `/sortbox`.

### `!pokedex` (aliases: `!dex`, `!pd`)
Shows a Pokémon’s sprite, stats, types, egg groups and breeding times. Try `!dex ShinyPikachu` or `!pokedex #25`.
- Supports Shiny, Dark and Golden variants, including Mega and regional forms.
- Egg times use the base evolution’s stats. If that entry is unavailable, the rest of the card still works.
- The title opens the RPG entry. The **TPPC Wiki** button opens the species page, shared by its forms and variants.

**Common responses:**
- `Unknown Pokémon name` + “Did you mean” buttons (clickable).

### `!sprite` (aliases: `!pokesprite`, `!gif`)
Returns a TPPC sprite URL. Try `!sprite GoldenPikachu F` or `!gif Rotom (Heat) hgss`.
- `!sprite <pokemon> [xy|hgss|bw|blackwhite] [M|F]`
- XY is the default. HGSS covers up to #493 and Black/White up to #649.
- The default is male when both genders appear in the gallery. If you request an unavailable gender, the bot shows the listed sprite with a note.
- If the selected library lacks a form, the bot explains when it falls back to the original form.

### `!stats <pokemon>`
Shows the selected sprite, six stats and the unmodified base stat total. Variant bonuses appear in parentheses. The title opens the RPG entry and the **TPPC Wiki** button opens the species page.

### `!eggtime <pokemon>` (aliases: `!egg`, `!eggtimes`, `!breedtime`, `!breedtimes`)
Returns breeding time (normal + Power Plant).
- Shows base evolution used for calculation.

### `!dexname <dex #>` (alias: `!pokedexname`)
Returns the Pokemon name for a numeric Pokedex entry.

### `/viewbox`
Sends the trainer’s Pokémon box to you by DM. The header identifies the trainer and ID. Identical entries show a count.
- Enter `id` or search by `rpgusername`. For a single name match, check the trainer and ID before choosing **Continue** or **Cancel**.
- Omit both to use your saved ID, or choose a Discord member with `user`. If several IDs are saved, pick one from the buttons.
- Use `filter` for Golden, Shiny, Dark, Normal, Shiny / Dark, level 4, or Pokémon marked `(?)`. The default includes all Pokémon.
- If your DMs are closed, the bot tells you privately.

### `!rpginfo` / `!info`
Challenge cards use the same public tabs and time limits as `!lb`. **Tiers** on `!info speed` shows monthly move limits. **Check Eligibility** on `!info tc` opens a form for a Pokémon name. For a direct lookup, type `!info swap Pikachu` or `!info gym 10`.

These commands show the latest results from [Winner’s Circle](https://www.tppcrpg.net/winners_circle.php).
- `!info gauntlet` → Battle Gauntlet daily winners and all-time record
- `!info safari` → Safari Zone daily and weekly winners
- `!info speed` → Speed Tower daily and monthly winners and all-time record
- `!info radio` → Radio Tower Drive weekly winner, winning team and raffle winner
- `!info br` → Battle Roulette daily, weekly and monthly winners and all-time record

Other RPG lookups
- `!info radio requests` → today’s Pokémon, baby and item requests with their point multipliers and the donation limit. Use `!info radio pokemon` or `!info radio item` to see one category. The bot only reads public requests. Make donations on the [Radio Tower page](https://www.tppcrpg.net/radio_tower.php).
- `!info radio antenna` → this week’s antenna points, goal and status. Use `!info radio lastweek` for the previous week’s results.
- `!info speed tiers` → this month’s move limits for each tier on the [Speed Tower page](https://www.tppcrpg.net/speed_tower.php). The bot checks for changes when you ask, using results cached for up to five minutes.
- `!info tc` → Pokémon excluded from the [Training Challenge](https://www.tppcrpg.net/training_challenge.php) because they won in the past year. The challenge resets Sunday at 9 AM TPPC time.
- `!info tc eligible <pokemon>` (or `iseligible`) → checks the Pokémon’s base evolution against the current list
- `!info gym [count]` → lists training gyms by experience per battle. Defaults to five gyms and shows up to 25. `gyms` and `traininggyms` also work.
- `!info swap <pokemon>` (aliases: `swap`, `isswap`, `secretswap`, `issecretswap`, `isss`, `ss`) → checks Secret Swap status with swap/map/former-swap notes

**Eligibility logic:**
- If base evolution is banned → ineligible
- If the base evolution is absent from the list → “Might be eligible”
- Non-existent Pokémon → error

---

## 7) Tools & Utilities

### `!rarity` and related
Rarity tools (including comparison, reload, and rarity4).
Common commands:
- `!rarity <pokemon>`
- `!rarity4 <pokemon>` (Level 4 rarity lookup)
- `!rc <pokemonA> <pokemonB>` (comparison)
- `!rarityreload` (admin/privileged)
- `!rarity4reload` (admin)

Main rarity reads TPPC's live rarity page directly and keeps the last valid data
if a request fails. All main-rarity requests, including `!rarityreload`, share a
minimum ten-minute gap and concurrent callers share one request. Reload reports
the source update date or remaining cooldown; failed or still-stale refreshes do
not report success. Daily retries continue for late updates. An explicitly
configured custom JSON source replaces the live page; legacy canonical mirrors
automatically migrate to the live page.

**Invalid input:**
- Unknown Pokémon → error
- Same Pokémon comparison → error

### `!marketpoll` (aliases: `!market`, `!mp`) (bang-only)
Golden market preference tooling (base-stage Goldens only).

**Public commands:**
- `!marketpoll help`
- `!marketpoll status`
- `!marketpoll history [asset_or_name] [gender] [limit]`
- `!marketpoll leaderboard [limit]`

**Admin/privileged exports:**

- `!marketpoll export` sends the requesting admin or privileged user a CSV with one row for every stored poll in this server. It works while polling is paused. Large exports arrive in numbered DMs, one CSV of up to 8 MiB per message. Import ID columns as text in your spreadsheet.
- `!marketpoll export 2026-11-30` selects polls started on November 30 in TPPC time (America/New_York).
- `!marketpoll export 2026-11-01 2026-11-30` selects polls started from November 1 through November 30, inclusive.

**Admin/privileged commands:**
- `!marketpoll config show`
- `!marketpoll config channel <channel_id_or_mention>`
- `!marketpoll config enabled <on|off>`
- `!marketpoll config cadence <hours>`
- `!marketpoll config duration <duration>` (e.g. `15m`, `2h`, `1 day`; max `1 day`)
- `!marketpoll config cooldown <days>`
- `!marketpoll config minvotes <n>`
- `!marketpoll config matchups <1v1,1v2,2v1,2v2|all|default>`
- `!marketpoll seeds upsert <asset_key> <seed_range>`
- `!marketpoll seeds unset <asset_key>`
- `!marketpoll seeds get <asset_or_name> [gender]`
- `!marketpoll tiers [tier] [gender] [limit]`
- `!marketpoll poll now` (works even if `config enabled` is off)
- `!marketpoll poll now "<left>" vs "<right>" [counted] [force]`

**Notes:**
- Seed ranges are loaded from `data/marketpoll_seeds.csv` on startup/boot.
- Runtime DB seed overrides are merged on top of file seeds.
- `!marketpoll seeds upsert/unset` modifies **runtime overrides only** and does **not** edit/remove baseline CSV seeds.
- Matchups default to `1v1` only; enable multi-asset modes explicitly with `config matchups`.
- Supported matchup modes are `1v1`, `1v2`, `2v1`, and `2v2`.
- Targeted polls default to exhibition mode (`no-score`/no Elo/cooldown update).
- `counted` targeted polls require seeded asset keys.
- Non-golden/plain-name entries are allowed only for exhibition targeted polls and are rarity-validated.
- If seed validation fails, automated MarketPoll polling is skipped until fixed.
- Public outputs hide raw x ranges; admin tier output includes ranges.
- No slash commands are provided for MarketPoll.

### `!promo` / `!p` (Promo)
Shows the weekly promo from the first Trainer-rank prize on the team rewards page.
- **Usage:** `!promo` or `!p`
- **Admin:** `!setpromo <text>` (see Admin Appendix)

### `!links` / `!link` / `!short` (tools/links)
Quick link shortcuts (see response list). Some are aliases.

### `!calculator` / `!calc`
Multi-purpose calculations (game/tool specific). Follow prompts and usage output.

`!calc help` (or `!calculator`) opens a public help panel with **Manual** and
**Examples** tabs. Your buttons switch your panel; clicking another member's
panel opens a separate public panel for you. Calculation results use embeds,
with additional pages for long inputs or trainer plans.

**Core functions:**
- `!calc l2e <level>` — Level → Exp
- `!calc l2eb <level>` — Level → Exp (billions)
- `!calc e2l <exp>` — Exp → Level
- `!calc eb2l <exp_in_billions>` — Exp (billions) → Level
- `!calc la <lvl...>` — Add levels → level
- `!calc ea <exp...>` — Add exp values → level
- `!calc eba <exp_bil...>` — Add exp values in billions → level
- `!calc ld <lvl1> <lvl2>` — Level difference → level
- `!calc buy <money>` — Buyer pays money → max affordable level (PP no/yes)
- `!calc buym <money_millions>` — Buyer pays (millions) → max affordable level
- `!calc sell <money>` — Seller receives money → max affordable level
- `!calc sellm <money_millions>` — Seller receives (millions) → max affordable level

**Examples:**
- `!calc l2e 125`
- `!calc eb2l 42.5`
- `!calc la 100 200 300`
- `!calc buy 500000000`

### `!vote`
Adds voting reactions to the message you reply to, or the latest message before your command in the current channel. Available to everyone in server channels where commands are enabled.
- `!vote` — adds standard 👍 and 👎 reactions.
- `!vote range A:E` — adds 🇦 through 🇪.
- `!vote range 1:5` — adds 1️⃣ through 5️⃣.
- Ranges must ascend within A–Z or 0–10, with at most 20 choices.
- The bot tries to delete your `!vote` command after adding all reactions, with no success reply. **Manage Messages** is optional: if cleanup fails, the votes remain and no warning is posted.

### `/sortbox`
Sorts a TPPC trainer box and DMs you BBCode as a text file.
- **Input:** `id` or `ids` (comma/space-separated). If omitted, uses saved IDs for you (or `user`).
- Use `rpgusername` to search by name. If several trainers match, the bot lists them privately so you can choose an ID.
- **Multiple IDs:** set `all_saved` or pass `ids`
- **Split output:** set `split_outputs` to DM one file per ID
- **Options:** combine dupes, plain levels, combine Shiny/Dark, dedicated Unknown/Legends, filter junk maps/swaps
- **Colors:** optional BBCode colors for gold/shiny/dark/normal names

### Spectreon points and game leaderboards (`!lb`)

- `!lb` or `!leaderboard` — short guide to message counts, points, and full help.
- `!lb help` — all leaderboard options, including RPG leaderboards.
- `!lb points` — top 10 current wallet balances in this server.
- `!lb 25` or `!lb points 25` — show up to 25 balances (limits: 1–25).
- `!lb trivia [limit]` — identical to `!trivia lb [limit]`.
- `!lb pokeword [limit]` — identical to `!pokeword lb [limit]`.
- `!lb loot [limit]` — identical to `!loot lb [limit]`.
- `!lb yap [overall]` or `!lb count [overall]` — identical to `!yap lb [overall]`; top 10 message counts.

The points board reads the shared wallet live, so purchases, refunds, transfers,
and staff adjustments affect the ranking. Only positive balances appear. Ties
use the Richard role's first-to-reach ordering, with no 50-point minimum.
Game leaderboards continue to show their own earned scores and keep their
existing command exposure, channel rules, and limits. `/balance` remains private.
Yap counts messages separately and does not award wallet points.
All leaderboards share a gold-accented embed layout with formatted values and a
footer identifying the score type. Ranked lists use medals for the top three;
Speed Tower Hall of Fame categories, individual participant lookups, and the
custom-board directory use circular bullets instead of invented ranks. Every
entry starts with a medal, number, or bullet.
Yap uses the 🗣️ speaking head icon. MarketPoll, training gyms, and the custom
leaderboard directory use the same layout.

| Leaderboard | Header icon |
| --- | --- |
| Yap / Count | 🗣️ |
| Trivia | 💡 |
| Pokeword | 🧩 |
| Loot | 🪎 |
| Speed Tower, including Hall of Fame | ⏱️ |
| Swarm | 🐝 |
| Top trainers | 🥊 |
| Battle Gauntlet | ⚔️ |
| Training Challenge | 🧤 |
| Battle Roulette, including weekly and monthly | 🎰 |
| Radio Tower trainers and factions | 📻 |
| Pokémon / Poke | 🐲 |
| Faction leaders and faction points | 🚩 |
| Unlisted boards, including custom boards | 🏆 (fallback) |

Challenge history uses the same icon as its challenge.

Existing TPPC and custom leaderboard commands such as `!lb tc` still work.
The words `points`, `trivia`, `pokeword`, `loot`, `yap`, and `count`, along with bare numeric
limits, are reserved by `!lb`; quote a custom leaderboard name to use one of
those names, for example `!lb "trivia"`.

### Message counts (`!count` / `!activity` / `!yap`)
`!yap` and `!activity` are aliases of `!count`. They track message counts in
configured channels (may include forum threads if your server configured them).
- `!count` or `!yap` → your message count and server rank
- `!count @user` or `!yap @user` → that user's message count and server rank
- `!count leaderboard` → top 10
- `!count overall` → includes migrated Flareon counts (if available)
- `!count leaderboard overall` → combined
- `!yap lb`, `!lb yap`, or `!lb count` → the same top 10 message counts
- `!lb yap overall` or `!lb count overall` → includes migrated Flareon counts (if available)

**Admin:** `/resetcount` → reset all counters (confirmation required)

Personal counts include the member's rank across all positive counts in this
server, even when outside the displayed top 10. `overall` ranks use the combined
Spectreon and migrated Flareon counts. Tied totals use numeric Discord user ID
order for consistent positions; members with no messages are shown as unranked.

### Reminders & NotifyMe
- `/notifyme set [phrase:<phrase>] [from_user:@user] [ignore_users:<@user ...>]` — DM when phrase appears in guild; if `phrase` is omitted, notify on any message from `from_user`
- `/notifyme ignore phrase:<existing phrase or phrase number> users:<@user ...>` — add ignored users for that phrase (supports autocomplete dropdown)
- `/notifyme list`
- `/notifyme unset <number from /notifyme list>`
- `/notifyme clear` — clear all for this server

Bot posts are included only for recipients who are currently administrators or
configured privileged members in that server. Their existing phrase watches
automatically include future bot posts; old posts are not scanned. Membership and
privilege are checked again when triggering, so losing access stops bot alerts.
Ordinary members' watches ignore bot posts even when `from_user` selects a bot.
For eligible members, `from_user` optionally narrows a watch to a chosen bot or
user; `/notifyme set from_user:@GiveawayBot` without a phrase watches every post,
including embed-only posts. Phrase matching searches message text, not embed text.

- `/remindme set phrase:<phrase> <time>`
- `/remindme set messageID:<id> <time>`
- `/remindme set phrase:<phrase> at:<datetime>`
- `/remindme set messageID:<id> at:<datetime>`
- `/remindme set phrase:Claim advent at:7am repeat:1d` — daily alarm
- `/remindme list`
- `/remindme unset <number from /remindme list>`
- `/remindme clear` — clear all reminders

Both list commands show private embeds with stable numbers for `unset` and
additional pages when needed. Notifications are listed for the current server;
reminders are listed across your servers and DMs, with due times, recurrence,
and source links where available.

**Rules:**
- Max 10 reminders/notifications (admins/privileged exempt)
- NotifyMe is **guild-scoped**
- RemindMe works in servers; message IDs must be in a server the bot can access
- DM permission is required; bot tests DMs and warns if it cannot DM you
- `time` supports fractional values like `1.5h`
- `at:` accepts common formats like `2026-01-18 19:30`, `01/18/2026 7:30 PM`, `Jan 18 2026 7:30 PM`, or `7am tomorrow`
- Timezone defaults to America/New_York; add `UTC`, `ET`, or an offset like `-05:00` to override
- Optional `repeat:` accepts intervals from `1m` to `1y` (also `hourly`, `daily`, `weekly`). Whole days/weeks keep the same local time across daylight-saving changes; hours/minutes use elapsed time.
- Recurring reminders survive restarts and continue until `/remindme unset` or `/remindme clear`. Missed occurrences produce one catch-up reminder, then resume the schedule.

---

## 8) Contests

### Reaction contests (`!conteststart` / `/contest`)
Runs a reaction‑based contest in the current channel (uses 👍). Admin/privileged or contest host only.

**Bang usage:**
- `!conteststart [list|choose|elim] <time> [quota] [winners] [prize=...] [require=verified]`
- Alias: `!startcontest`
- `!cancelcontest` — cancel an active contest in this channel (host or admin)

**Slash usage:**
- `/contest mode:<list|choose|elim> time:<30sec|5min|1hour> quota:<N> winners:<N> prize:<text> require_verified:<true|false>`

**Notes:**
- `list` prints entrants, `choose` picks winners, `elim` runs elimination rounds.
- `require=verified` / `require_verified` enforces verified role + saved ID. Ineligible users receive a DM with steps; eligibility is re‑checked at draw time.

### Contest Role Toggle (`!contest` / `!contests`)
Toggles the contests ping role for your account in supported servers.
- If you do not have the role: command adds it.
- If you already have the role: command removes it.

### Giveaways (`/giveaway`)
Subcommands: `create`, `list`, `end`, `delete`, `reroll`
- Button-based entry
- Admin/privileged only for create/end/delete/reroll
- `/giveaway create` supports `require_verified` to require verified role + saved ID
- `/giveaway list` shows active giveaways with links
- Reroll does not re-upload summary file

### Poll contests (`/pollcontest`)
Creates or manages poll contests (admin/privileged).

### Whispers (`/whisper`)
Case‑insensitive phrase triggers that notify staff or log internally.
Subcommands:
- `/whisper add` — add a phrase to listen for (case-insensitive)
- `/whisper list` — list current phrases
- `/whisper delete` — remove a phrase (case-insensitive)
**Limits:**
- Max 5 whispers per user (admins/privileged exempt)
- Max 256 characters per phrase

### Reading tracker (`!startReading` / `!endReading`)
Tracks unique responders in the current channel (admin/privileged only).
- `!startReading [phrase]` — optional phrase filter (case‑insensitive)
- `!endReading` — ends and prints the participant list (no pings)

### Game schedules (`!trivia`, `!loot`, `!pokeword`)

These three games share scheduling controls. Configuration, manual starts, score
resets, and `status` require an admin or privileged user. Staff status shows the
exact next scheduled time; help and leaderboards remain available to members.

Use one cadence duration for a fixed interval, or two for a random interval:

```text
!trivia config cadence 3h
!loot config cadence 2h 4h
!pokeword config cadence 2h 4h
```

The range is inclusive and chosen again after each game starts. A 2–4 hour range
averages three hours. Cadences must be between 5 minutes and 7 days. Setting a
single duration clears any previously configured range. Scheduled times survive
bot restarts, and checking status does not redraw the next interval.

Enabling without a delay starts as soon as possible. An optional delay sets the
first start only, so all three can be configured together and staggered:

```text
!trivia config enabled on
!loot config enabled on 1h
!pokeword config enabled on 2h
```

Subsequent starts use each game's cadence. Delays can be zero to seven days;
delayed starts are checked once a minute. Use `config enabled off` to disable
automatic rounds and cancel that game's waiting request. An active game still
finishes. Changing an enabled game's cadence or first-start delay also replaces
its old waiting request with the newly scheduled time.

Only one of these games can run at a time in a server, including across different
channels and manual starts. A second game waits in one shared queue slot. It
starts 30 seconds after the active game finishes, including an early win. If a
third game becomes due while that slot is occupied, that round is skipped and
its next normal interval is scheduled. A queued game remains due until it
actually starts; repeated scheduler checks do not add duplicate requests.
Waiting can extend the interval beyond its configured range. A failed post frees
the slot, and queued starts use the latest saved settings.

Loot's `mode` controls winner selection, independently of timing: `first` rewards
the first claimant, `random` chooses one claimant randomly, and `all` rewards
everyone who claims before the deadline. For example:

```text
!loot config mode random
```

### Trivia (`!trivia`)

Pokémon and TPPC multiple-choice rounds default to **30 seconds**. Your first
button selection is final; clicking again cannot change your answer. Every
correct participant earns 1 point for easy questions or 2 for medium/hard.

Rounds appear in purple cards with the question, four choices, difficulty,
reward, and relative deadline. Choose A–D below the card; your confirmation is
private. The same card closes with the question, correct answer, results, and
source credit, and the answer buttons become disabled.

TPPC rounds draw from wiki history, staff profiles, and Pokémon-page notes,
including retired mechanics, old challenge prizes, and unusual release stories.
They also include mod-Pokémon ownership, main trainer IDs, item sources and
uses, and documented promo-history counts. Mixed rounds are 60% TPPC and 40%
Pokémon; staff can still choose either category explicitly. Golden Day
questions are always easy. Count questions specify their snapshot and units.
TPPC answers show their wiki source or manual community-review credit after
the round closes.

Scheduled loot and Pokémon word challenges use matching gold and teal cards.
Loot states whether the first claimant, every claimant, or one random claimant
wins; use **Claim chest** to participate. Word challenges ask you to type the
unscrambled Pokémon name in the same channel. Accents are optional: `Flabebe`
also answers `Flabébé` correctly. Each loot winner or the first
correct word-challenge answer earns one shared wallet point. Cards report
reward errors explicitly instead of claiming points were awarded.
Unclaimed chests and trivia rounds with no correct winners show their result
for five seconds, then delete the original message, matching expired word
challenges. Winning rounds and reward-error results stay visible.

Pokémon questions cover trainers, places, evolution, items, abilities, moves,
type matchups, games, and anime. About 15% of Pokémon rounds ask about National
Pokédex landmarks: recognizable Pokémon or memorable numbers. Other topics
are selected evenly so larger sections do not dominate. Each server targets a
14-day cooldown per question, shared by manual and scheduled rounds. This history
survives restarts and score resets. If the selected category/difficulty pool runs
out of eligible questions, the oldest shown question becomes available again.
The default cadence remains one round every three hours. Expired history is
removed automatically, and the memory cache has a fixed server limit.
Question banks are bundled locally, with source credits shown after each round.
Hard rounds include historical battle quirks, move/Ability/item interactions,
unusual evolution conditions, challenge rules, and spin-off details.
See [trivia sources](trivia-sources.md) for provenance and editing guidance.

Staff can use `!trivia status` to view settings. Use `!trivia leaderboard` to view scores.
Staff can use `!trivia run now [category] [difficulty]` for a manual round and
`!trivia config duration <seconds>` to adjust the answer window (10–120 seconds).

### Advent (`!claim`, `/claim`, `!advent`, `/advent`)

Advent claims are open **December 1–24** each year in TPPC time
(`America/New_York`), closing at midnight at the start of December 25.
Dates are fixed and cannot be changed through a command.

For the identified Spectreon (Dev) bot, set `ADVENT_DEV_CLAIM_PERIOD=10-01..10-25`
in `.env.development.local` and restart to test October 1–25 instead. This inclusive
range uses TPPC time and must stay within one calendar year. The production bot
ignores this variable even if it is set. Dev settings show **DEV TEST OVERRIDE**;
role, thread, daily-limit, and access checks still apply. Dev reports accept dates
in the test period as well as historical December 1–24 dates. Remove the variable
and restart to return the dev bot to December 1–24.

Use `!claim` or `/claim` in the configured **public Advent thread**. You must
currently hold the participant role; staff and the host also need the role to
claim. Claims in DMs, private threads, and other channels are rejected. Text and
slash commands share a single claim per user per TPPC calendar date. Slash claim
responses, including failed/duplicate attempts, are public. Accepted claims are
stored in MySQL and survive restarts; later role changes do not remove history.
The submission time determines the claim date even if saving finishes after
midnight. Reports for a finished day wait up to 15 seconds for that day's claims
already being processed by this bot to finish. If they are still being saved,
the bot asks the reporter to retry and does not send an incomplete report.

**Privileged users and the configured Advent host** can use:

- `!advent claims` or `/advent claims` — DM yesterday's report.
- `!advent claims today` or `/advent claims date:today` — today's report so far.
- `!advent claims 2026-12-24` or `/advent claims date:2026-12-24` — one specific
  day's report, including previous years. Reports remain available after Advent.
- `!advent claims count [today|yesterday|YYYY-MM-DD]` or `/advent claims mode:count [date:today|yesterday|YYYY-MM-DD]` — just the dated claim count, without a CSV or DM; defaults to yesterday. Slash counts are private replies. Omit `mode` or use `mode:report` for a CSV report by DM.
- `!advent config` or `/advent config` — view this server's settings.
- `!advent config role <role ID or mention>` — change the participant role.
- `!advent config channel <thread ID or mention>` — change the public claim thread.
- `!advent config host <user ID or mention>` — change the host.
- `/advent config role:@role channel:#thread host:@user` — update any combination
  of these settings together. All supplied values are validated before saving.
- `!advent help` — full Advent command reference.
- `!rolecount <role ID or mention>` or `/rolecount role_id:<ID>` — fetch the full
  server member list and count current members with that role, including bots.
  Counts for all roles share a snapshot cached for 30 seconds, with the snapshot
  time shown in the reply. Discord cooldown responses state how long to wait.

Each report covers **one day** and includes the accepted claim total and a CSV
attachment with display names, usernames, Discord user IDs, claim timestamps,
and links to the original text commands or public slash replies. Names are saved
at claim time. The report does not recheck current roles. Enable server DMs to
receive reports; claimant data is not posted publicly if delivery fails.
Reports include an "as of" timestamp; delayed Discord delivery can appear in a
later report. Today's report is always a snapshot and does not wait for ongoing
claims.
Discord IDs have an apostrophe text prefix in the CSV to preserve their full
precision in Excel.

Initial IDs are placeholders in `configs/advent.js`: role `00000`, thread
`11111`, host `22222`. A privileged user must configure real IDs before use.
Optional checked-in defaults can be supplied per guild in `ADVENT_BY_GUILD`;
runtime updates persist in MySQL per server and take precedence. The host can
manage Advent without being on Spectreon's privileged list. Replacing the host
removes the previous host's Advent access unless they have privileged access.

Normal per-guild command exposure still applies (`advent.claim`,
`advent.manage`, `advent.rolecount` for text commands; `claim`, `advent`,
`rolecount` for slash commands). If deployment-level `ALLOWED_CHANNEL_IDS` is
set, include the Advent thread ID to allow text claims there. Full role counts
require the bot's Server Members intent to be enabled in the Discord Developer
Portal; failed member fetches return an error instead of a partial count.
Claim history uses `utf8mb4` for Unicode names, including emoji. Startup checks
existing claim columns and converts older character sets only when needed.

### TPPC Lottery (`!lotto`)
Companion for the weekly forum lottery (admin starts tracking; users generate combos).
- `!lotto set <postnumber>` — start tracking from a forum post number (admin only)
- `!lotto` — generate a unique combo (reserved ~10 min; non‑admin cooldown ~10 min)
- `!lotto check 1 2 3` — check if a combo is already claimed
- `!lotto check --live 1 2 3` — force a live scrape (admin only)
- `!lotto status` — show tracking status + valid entrants
- `!lotto invalid` — list invalid forum entries (live scrape)
- `!lotto roll` — roll winning numbers (admin only)
- `!lotto reset` — stop tracking and clear cache (admin only)
- `!lotto rules` / `!lotto help`
- Alias: `!lottery`

**Notes:**
- Generated combos are reserved for ~10 minutes to avoid duplicates.
- `--live` is admin‑only; normal users get cached results.

### RNG utilities (`!roll`, `!choose`, `!elim`, `!coinflip`, `!awesome`)
Randomizers and eliminations (prefix may be `!` or `?` depending on server policy).
- `!roll NdM` — roll N numbers in range 1..M (example: `!roll 1d100`)
- `!choose a b c` — pick one option at random
- `!elim <1–30s> <items...>` — eliminate one item per round
- `?cancelelim` — cancel the active elimination (starter or admin)
- `!coinflip` — Heads/Tails
- `!awesome` — tells you how awesome someone is (0–101%)

### Custom leaderboards (`!customlb`)
Guild-scoped leaderboards with a custom metric label (admin/privileged).
- `!customlb create <lb_name> [metric]` — metric defaults to `Points`
- `!customlb help` — show usage and examples
- `!customlb list` — list active custom leaderboards
- `!customlb delete|del <lb_name>` — requires confirmation buttons
- `!customlb rename <old> <new> [metric]` — rename or update leaderboard name and/or metric name
- `!customlb entrant add <lb_name> <list>` — add entrants (starts at 0)
- `!customlb entrant delete <lb_name> <list>` — remove entrants
- `!customlb score set <lb_name> <name> <score>` — set a single score
- `!customlb score update <lb_name> <name> <delta> [name delta ...]` — increment/decrement

**Rules & syntax:**
- Admin/privileged only; non‑admin usage is ignored.
- Leaderboard names can include spaces; wrap them in quotes or use underscores.
- Metric names may include spaces.
- Participant lists support spaces or commas. Names with spaces should be quoted.
- Score updates accept +/- values; missing signs default to +.

**Batch examples:**
- `!customlb score update "Haunter Shop" Haunter +1 "The Triassic" +2`
- `!customlb entrant add "Haunter Shop" Haunter, "The Triassic"`

**Common invalid responses:**
- Missing duration → usage hint
- Permission failure → “You do not have permission…”

---

## 9) Games

Game commands generally follow a `!game` and `!game help` pattern. Many support in-channel prompts and timers.

**Examples:**
- `!hangman`, `/hangman`
- `!pokeunscramble`, `/pokeunscramble`
- `!blackjack`
- `!rps`
- `!bingo`
- `!dond` (Deal or No Deal)
- `!dondoffer <offer>` — post the formatted banker offer, then try to remove your command message. Manage Messages is optional; cleanup failures produce no warning.
- `/whiteelephant` / `!we` — host-driven White Elephant gift exchange; see below.
- `!sz` (Safari Zone) — aliases: `!safari`, `!safarizone`
- `!ev` (Exploding Voltorbs) — alias: `!voltorb`
- `!ee` (Exploding Electrode) — alias: `!electrode`
- `!auction`
- `!higherorlower` (alias: `!hol`)
- `!closestroll` (alias: `!cr`)
- `!mafia`

**Invalid input:**
- Wrong phase or missing params → prompt or help text.

### White Elephant

Start with `/whiteelephant players:@Matt @Aurey @Dghost`. Supply 2–25 distinct actual Discord user mentions in the `players` field. The listed order is preserved by default; `order:random` shuffles it. Gifts freeze after three lifetime steals by default; `steal_limit` accepts 1–10.

The command opens a private modal for prizes, one per line in box-number order, with up to 100 characters per prize. Supply exactly one prize for each player. Identical prize descriptions are allowed as separate numbered gifts. Review the private draft, then click **Start game** or use `!we start` in the starting channel to publish the board and begin. One White Elephant game can run per server.

Players make their choices in normal chat. The host, an admin, or a privileged user records the current player's choice:

- `!we open <box>` — unwrap an available box for the player whose decision is pending.
- `!we steal @holder` — take that player's eligible opened gift; the person who lost it chooses next.
- `!we nudge` — remind the current player that a choice is pending.
- `!we undo` — reverse the latest recorded move, including ownership, turn order and steal counts. Previously revealed contents remain publicly known.
- `!we cancel` — cancel without declaring final winners.

The board's gift dropdowns and move buttons are restricted to the host, admins and privileged users; **View rules** is available to everyone.

Anyone can use `!we status`, `!we rules`, `!we help`, `!we history`, and `!we results`. Results are final only after the game completes. Commands stay bound to the starting channel.

Each scheduled turn ends when someone opens a box. A steal passes the decision to its victim and keeps the same scheduled turn in progress. You cannot immediately steal back the gift just taken from you. A gift can change hands more than once in a theft chain; its third lifetime steal freezes it with its new owner under the default limit. There is no separate limit on how often a person can lose a gift. The last opening ends the game with one gift per player, without a bonus first-player turn.

Game state is held in memory, like the other games; a bot restart clears it.

---

## 10) Fun Commands

Lightweight utilities or fun responses.
- `!clam` — start a message with this word to get “clam chowder?”
- `!rig` — bless someone with RNG
- `!curse @user` — curse someone with anti‑RNG
- `!slap @user` — playful slap command
- `!m8ball <question>` (alias: `!8ball`) — magic 8‑ball answer (15s cooldown for normal users)
- `!say <channel/thread> <message>` — admin/privileged users can post as the bot within the same server. Accepts an ID, a channel mention such as `#general`, or a unique literal `#channel-name`. Use an ID or mention for threads or duplicate channel names. Works from any server channel the bot can see, including outside its configured channel allowlist; unavailable in DMs. Supports multiline text up to 2,000 characters and requires the bot to have view/send access to the destination. Successful sends have no extra confirmation message; errors still receive a reply.
- `/say message:<message> [channel_id:<channel/thread>] [reply_to:<message id>] [ping:<true|false>] [silent:<true|false>] [file:<attachment>] [file_2:<attachment>]` — posts in the current channel or thread by default. Supply `channel_id` to post elsewhere in the server. Confirmations and errors are private.
  - `reply_to` must identify an existing regular message in the selected destination channel or thread. Invalid, deleted, inaccessible, or other-channel targets fail without posting. Replies also require read-message-history permission.
  - `ping` controls whether the reply author is mentioned (default: `false`). Explicit mentions in the message keep their normal behavior.
  - `silent:true` suppresses push and desktop notifications for the delivered message, though mention badges can still appear (default: `false`).
  - `file` and `file_2` optionally attach up to two uploaded files, including on replies and silent messages. Either slot can be used on its own. Message text is required. The bot needs attach-files permission in the destination, and Discord's upload limits apply.
  - Use `/say message:Thanks!` to post here, or `/say message:Thanks! channel_id:#general reply_to:1307745361862983742 ping:false silent:true` to reply in #general.
- `!edit <channel/thread> <message id> <message>` — admin/privileged users can replace the text of a message sent by this bot, using the same channel references and source-channel access as `!say`. Requires view/history access to fetch the message. Example: `!edit #general_chat 1307745361862983742 This is a test`.
- `/edit channel_id:<channel/thread> message_id:<message id> message:<message>` — edits a bot message with a private invocation, confirmation, and errors. Supports multiline text up to 2,000 characters.
- Passive: messages containing “intbkty” get a boot reaction

---

## 11) Admin Appendix (Admin/Privileged Only)

These commands are hidden from public help and only visible in the private admin panel.

### Admin / Info
- `!faqreload` — reloads `faq.json`
- `!rarity4reload` — refresh rarity4 cache
- `!setpromo <text>` — set promo manually
- `!cmdpolicy` — show per‑guild command exposure overrides
- `/unverify` — remove verification for a user
- `/getforumlist` — scrape TPPC forum thread and DM list
- `/pollcontest` — manage poll contests (admin/priv)

### Admin / Tools
- `!exportmetrics` / `!export` — export metrics snapshot
- `/resetcount` — reset message counts (confirmation required)

#### One-time command scheduling

Use `/schedule create time:<delay> command:<command>` to run an approved command
after a relative delay of up to 30 days, including short delays such as `10s`.
Supported commands are `!/?roll`, `!/?choose`, `!/?elim`, `!/?awesome`,
`!coinflip`, `!conteststart`, `!startReading`, `!endReading`, and `!say`.
The command must start with `!` or `?`; slash command text is not supported.

For example, `/schedule create time:10s command:!say #spectreon-dev hi` posts
`hi` in that channel after 10 seconds. Supply a channel/thread ID, mention, or
unique literal channel name and message text of up to 2,000 characters for
`!say`. Destination access is checked when it runs. A failed scheduled send
notifies the creator by DM. The creator must still be in the server and have
admin/privileged access when the command runs.

Use `/schedule list` to view pending commands, `/schedule cancel schedule_id:<id>`
to cancel one, and `/schedule help` for usage and the supported commands.
Schedules survive bot restarts.

#### Richard role

The Richard role goes to the current server member with the highest wallet
balance above 50 points. On a tie, whoever reached that balance first wins.
For example, if Alex reaches 60 before Sam, Alex wins their tie. If Alex spends
10 points and later returns to 60 while Sam stays at 60, Sam wins the new tie.
Game rewards, staff adjustments, transfers, purchases, and refunds all count.
If nobody qualifies, the role stays vacant.

The feature starts disabled in each server. These slash commands give private
replies and require Discord Administrator or a configured privileged user or role.

| Command | Effect |
| --- | --- |
| `/richardrole enable role:@Richard` | Bind a dedicated role and check the wallets. Place it below Spectreon’s highest role and give the bot Manage Roles. |
| `/richardrole status` | Check the saved role, holder, and any pending assignment or error. |
| `/richardrole disable` | Remove the title and save the selected role for later. |
| `/richardrole enable` | Resume using the saved role. If staff deleted it, select a replacement. |

Choose a role that grants no permissions and is outside the shop. Spectreon
removes extra holders before assigning the winner and checks again after a
restart. For balances that predate tracking, the bot uses the wallet’s last
recorded change. If two old records have the same timestamp, or two members
reach the same balance in one transaction, the lower Discord user ID breaks the tie.

---

## 12) Troubleshooting & Common Errors

- **No response from a command:**
  - Check bot permissions in the channel.
  - Some lookup commands intentionally stay silent if no match is found.

- **“The application did not respond”**
  - This can happen if a slash command takes too long without deferring. The bot may still have completed the action.

- **DM failures:**
  - Ensure “Allow direct messages from server members” is enabled.

- **Unknown Pokémon name:**
  - Use correct spelling; “Did you mean” buttons appear for near matches.

- **Permission errors:**
  - Admin/privileged commands are restricted and may not be visible in public help.

---

## Admin‑Only Note in Public Sections

Whenever you see a command labeled as admin/privileged, its full details are in the **Admin Appendix**. Public help will not show these commands in public category listings.
