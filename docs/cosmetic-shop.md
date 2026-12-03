# Public list shuffle and cosmetic points shop

These commands use the normal per-guild exposure and channel policies. Examples
use `!`; the configured prefix may be `?`. Logical IDs: `rng.shuffle`,
`shop.main`, and `shop.admin`. All register through the existing tool registry
and appear in the guild-aware help. Shop management is admin/privileged only.

## Shuffle a list publicly

```text
!shuffle
Alice Smith
Bob
Charlie
```

`!randomize` is an alias. Commas also preserve names with spaces:
`!shuffle Alice Smith, Bob, Charlie`. A single line without commas splits on
whitespace (`!shuffle 1 2 3 4 5 6`). Every occurrence is retained, including
duplicates. Supports 2–200 entries. Results do not ping mentions; long results
are attached as a text file. Uses a cryptographic Fisher–Yates shuffle.

## Staff setup (live, no restart)

1. Have a Discord admin approve the selection and create **new roles dedicated
   to this rewards programme**. Existing staff, booster, notification, event,
   and other special roles stay outside the catalogue. Give shop roles **no
   permissions**, including channel permission grants. Set colors, role icons,
   and gradients in Discord where the server supports them. The shop assigns
   these existing roles; admins supply the artwork and Discord feature access.
2. Give the bot Manage Roles and place its highest role above every shop role.
3. Browse the approved starter catalogue with `!shopadmin presets [page]`, then
   bind each approved preset to its actual role:

   ```text
   !shopadmin preset lightning @LightningRole
   !shopadmin preset crown @CrownRole
   !shopadmin preset sunset @SunsetRole
   ```

   Mention the actual role or use its numeric role ID. Presets default to
   **loot points**; an optional final `trivia` or `scramble` selects another
   existing points balance. Preset purchases are permanent with no refund for
   completed purchases. Nothing is listed until staff bind a role.

4. Run `!shopadmin check lightning` for each configured listing, then complete
   the display checks below before announcing the shop. Check gradients and
   icons in Discord on this server; a role can be assignable without displaying
   the intended artwork or gradient.
5. `!shopadmin pause lightning` hides a listing and stops new purchases.
   `!shopadmin resume lightning` reopens it. Updating a paused listing keeps it paused.
   `!shopadmin list [page]` includes paused listings.

| Preset IDs | Price |
| --- | --- |
| `lightning`, `sparkle`, `pokeball` | 10 points each |
| `team-tppc`, `team-aqua`, `team-magma`, `team-plasma`, `team-galactic` | 10 points each |
| `crown`, `pokemon-art` (custom Pokémon artwork) | 25 points each |
| `sunset`, `aurora`, `royal-purple` (gradients) | 50 points each |

The bot rejects managed roles, roles granting permissions or channel access,
and known protected roles, including configured bot-privileged and contest
roles. Add any other special role IDs to `configs/cosmetic_shop.js` before
listing roles; changes to this code configuration require a bot restart.
These checks complement the admin's responsibility to choose dedicated roles.
Preset IDs retain their icon or gradient requirements on setup, purchase,
selection, and `check`; missing artwork or unsupported server features block
those operations. Use a separate custom ID for a plain name-colour listing.
Feature checks use Discord's `ROLE_ICONS` and `ENHANCED_ROLE_COLORS` guild
features ([Discord API reference](https://github.com/discord/discord-api-docs/blob/main/developers/resources/guild.mdx)).

For custom listings or later catalogue edits, the existing command remains:

```text
!shopadmin set blue @BlueRole 10 loot 0 Blue name colour
```

Arguments are item ID, role, price, currency, refund percentage, and display
name. IDs use lowercase letters, numbers, underscores or hyphens (up to 32
characters). Prices are whole numbers from 1 to 1,000,000; names are up to 80
characters. Repeat `set` with the same ID and role to update the price, name,
currency, or refund percentage immediately. A listing's role cannot change and
a role cannot have two listings. Use a new role and ID for another cosmetic.

Refund 100 returns the full purchase price, 50 returns half (rounded down),
and 0 disables refunds for a completed purchase. Each receipt keeps the price,
currency, role, and refund policy from the purchase, even after staff edits or
pauses the listing. Existing purchases remain visible and selectable; any
refund follows the saved policy. Purchases have no expiry or renewal charge.

## Member commands

| Command | Result |
| --- | --- |
| `!shop [page]` | Current enabled listings, prices, and refund policies |
| `!shop balance` | Separate available loot, trivia, and scramble scores |
| `!shop buy lightning` | Pay once and equip the purchased style |
| `!shop owned [page]` | Receipts, pending actions, and refundable amounts |
| `!shop equip lightning` | Switch to an owned style without spending points |
| `!shop clear` | Hide purchased styles while keeping ownership |
| `!shop refund lightning` | Cancel a pending purchase, or refund an eligible completed purchase |
| `!shop help` | Usage and spending policy |

Currencies remain separate; staff choose one per listing. Spending deducts from
the existing score table, so **leaderboards show the remaining score**. There is
no new shared currency or retroactive score conversion. Existing score-reset
commands still reset available points; existing receipts survive resets and
remain refundable according to their terms. Points cannot be transferred between
guilds or currencies. Shop purchases apply only to the invoking member. Roles
the member already has outside the shop cannot be bought or refunded here.
Members can collect several cosmetics and wear **one shop style at a time**.
Buying or equipping a style removes their other purchased styles from their
Discord member roles, while retaining the receipts so they can switch back for
free. `clear` hides purchased styles without deleting receipts. Paused listings
remain usable by existing owners. These actions only manage that member's
purchased shop roles; unrelated roles stay in place. Purchases do not reorder
server roles. Higher existing roles may determine the visible name colour or
icon, so staff and booster displays need testing alongside shop styles.

## Persistence and failure recovery

`initDb()` creates three new InnoDB tables without modifying existing scores:
`shop_items`, `shop_purchases`, and `shop_events`. All queries are guild-scoped.
Prices and receipts are read live, without a stale catalog cache. Back up these
tables together with the score tables.

Payment is reserved and a pending receipt committed in one transaction before
changing Discord roles. Insufficient funds and duplicate completed purchases do not
charge points. Repeating `buy` on a pending receipt retries role delivery without
another debit, even if the listing is paused. If delivery fails or the bot
restarts mid-operation, the member can retry `buy` or cancel using `refund`.
Pending purchases always cancel for a full refund, including non-refundable
listings; the bot removes any partially delivered role first.

A refund is marked in progress before role removal. Points are credited and the
receipt deleted in one transaction only after Discord succeeds. Retrying a
pending refund cannot credit points twice. If the role was deleted, the receipt
can still be refunded. Staff should fix role hierarchy/permissions and let the
member retry when role removal fails. Never delete a pending receipt manually.
The event table retains payment reservations and completed refunds for audits.

Selection uses permanent purchase receipts and the member's current Discord
roles; no extra purchase or expiry record is needed. If a switch or clear fails
partway through, fix the bot's role access and retry the same command. Ownership
and points are unchanged by these selection commands.
Finish or cancel a pending purchase/refund before buying another style or using
`equip`/`clear`. If staff repurpose a shop role with permissions or protected
status, the shop stops changing that role until staff repair its configuration.

Run one active bot worker for a guild, as with the existing in-memory game and
contest state. Member shop actions are serialized within that worker; SQL locks
also protect debits and refunds. Discord and MySQL cannot share a transaction,
so durable pending states provide explicit recovery when either is unavailable.

## Verification

Before launch, use a test member to confirm:

- Every intended icon or gradient displays correctly on desktop and mobile,
  including alongside existing staff, booster, and other higher roles.
- A 10-point purchase deducts exactly 10 points and assigns the selected role.
  Insufficient funds leave the member's points and roles unchanged.
- Buying another style or using `equip` replaces the worn shop style. Both
  purchases remain in `owned`, and switching back costs no points.
- `clear` hides purchased styles; `equip` restores one. Existing unrelated
  roles remain unchanged throughout.
- Pausing stops new purchases while existing owners can still equip their item.
- Missing Manage Roles or incorrect hierarchy produces a useful failure, and
  retrying a pending purchase after repair does not charge again.
- Completed preset purchases cannot be refunded; a pending purchase can be
  cancelled for a full refund.

Run `npm run test:run`. For optional real MySQL transaction tests, use a dedicated
empty test database and set `SHOP_TEST_MYSQL=1`, `DB_HOST`, `DB_PORT`, `DB_USER`,
`DB_NAME`, and optionally `DB_PASSWORD`, then run
`npm run test:run -- tests/tools/shop_store.mysql.test.js`. The database name must
end in `_test`. The test initializes the schema and cleans only its fixture guild
rows in that dedicated database; never use production.
