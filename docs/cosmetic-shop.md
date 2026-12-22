# Public list shuffle and points shop

Members use the slash commands `/shop`, `/inventory`, `/refund`, and `/balance`.
Staff manage wallet points through `/currency`. Shop browsing, inventory views,
and authorized currency-management replies are public. Balance checks, checkout,
and refunds are private to the invoking member. Public inventories include wallet
balances. The old `!shop`, `!points`, and `!pointsadmin`
commands are no longer registered.

Staff manage the catalogue with `/shopadmin` or `!shopadmin` (channel policy
`shop.admin`). Slash replies are private. The prefix form replies in-channel
and may use `?` depending on the server. The public list randomizer remains `!shuffle` (logical ID
`rng.shuffle`). All commands register through the tool registry and appear in
guild-aware help. Catalogue and wallet management require admin/privileged access.

On the official server, `/shop`, `/inventory`, `/refund`, and `/balance` are
restricted to the same botspam channel as `m8ball` (`331114564966154240`). On
the dev server, they use `#spectreon-dev` (`1453526991176204428`). Admin/privileged
members can use those four commands in other channels, including outside the
bot's general channel allowlist. This bypass does not enable a disabled slash
command or allow operating another member's personal controls. Buttons and
menus recheck the clicking member's access. Configure these policies under
`shop.main` and `points.main` in `configs/command_exposure.js`.

These shop-only rules do not change `/currency`, either form of `shopadmin`, or unrelated
commands. Other servers keep their existing channel behavior until configured.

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

## Staff setup

Choose a subcommand under `/shopadmin`. Discord prompts for the fields shown below.

| Subcommand | Fields | What it does |
| --- | --- | --- |
| `set` | `item_id`, `role`, `price`, `refund_percent`, `name` | Create a listing or edit its terms and display name. Select the Discord role from the picker. |
| `item` | `item_id`, `price`, `refund_percent`, `name` | Create or update an inventory item, such as a ticket. Each purchase adds one copy. |
| `redeem` | `item_id`, `user`, `quantity` | Consume that many copies from a member’s inventory when staff fulfil a reward. |
| `list` | Optional `page` | Show eight listings per page in a card, including paused listings, IDs, roles, categories, prices, and refunds. |
| `category` | `item_id`, `category` | Choose a category from the menu. |
| `check` | `item_id` | Check role safety, appearance, and listing status. |
| `pause` / `resume` | `item_id` | Hide a listing temporarily or put it back on sale. |
| `delete` | `item_id` | Permanently remove the listing from the catalogue. |
| `presets` / `preset` | Optional `page` for `presets`. Choose `preset` and `role` for `preset`. | Browse starter styles or bind one to a role. |
| `help` | None | Show staff command help. |

For example, `/shopadmin delete item_id:test-blue` and `!shopadmin delete test-blue`
remove the same listing. The Discord role, member purchases, and original refund
terms are preserved. If anyone still has a receipt, the original item ID and role
can be relisted together. An unused test listing frees both its ID and its role
for reuse.

### Tickets and other inventory items

For a raffle, give each event its own item ID. This example sells December
tickets for 10 points each with a full refund on unused tickets.

```text
/shopadmin item item_id:dec-raffle price:10 refund_percent:100 name:December raffle ticket
```

The prefix equivalent is `!shopadmin item dec-raffle 10 100 December raffle ticket`.
The listing appears under **Other items** by default. Each Buy click spends
points from the shared wallet and adds one ticket to the member’s `/inventory`.
Members can buy multiple copies. Each confirmed `/refund` returns one unused,
refundable copy at its original terms, even after a price change. If the member
holds copies bought on different terms, the refund preview shows the oldest
refundable purchase terms still in their inventory.

When you accept two entries from a member, record them with
`/shopadmin redeem item_id:dec-raffle user:@Member quantity:2` or
`!shopadmin redeem dec-raffle @Member 2`. Redemption consumes nonrefundable
copies first and records who redeemed them. Staff handle the draw. To close sales, use
`/shopadmin pause item_id:dec-raffle`. Members can still redeem through staff
or refund eligible tickets after sales close.

### Cosmetic roles

Deploy and restart the updated bot once to initialize the shared wallet. After
that, catalogue changes take effect immediately without another restart.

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

   Mention the actual role or use its numeric role ID. All listings use the
   member's **shared points wallet**. Preset purchases are permanent with no
   refund for completed purchases. Nothing is listed until staff bind a role.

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

For custom listings or later catalogue edits, use:

```text
!shopadmin set blue @BlueRole 10 0 Blue name colour
```

Arguments are item ID, role, price, refund percentage, and display
name. IDs use lowercase letters, numbers, underscores or hyphens (up to 32
characters). Prices are whole numbers from 1 to 1,000,000; names are up to 80
characters. Repeat `set` with the same ID and role to update the price, name,
or refund percentage immediately. A listing's role cannot change and
a role cannot have two listings. Use a new role and ID for another cosmetic.

### Shop categories

Assign a category to an existing listing with the admin/privileged command:

```text
!shopadmin category <item-id> <basic|premium|gradient|other>
```

For example, if the item IDs are `swift` and `zing-zap`:

```text
!shopadmin category swift basic
!shopadmin category zing-zap basic
```

Use `!shopadmin list` to find the saved item IDs, then reopen `/shop` after
changing categories. `basic` displays Basic icons, `premium` displays Premium
icons, `gradient` displays Name colours, and `other` displays Other items.
`!shopadmin check <item-id>` also shows the effective category.

Categories are staff choices, independent of role names, icons, prices, or refund
policies. An explicit category overrides the built-in preset mapping and survives
restarts and later `set` edits. Legacy listings without an explicit category keep
their preset mapping: recognized IDs such as `pokeball` appear under Basic icons,
while unrecognized custom IDs appear under Other items. Category edits update
only the catalogue grouping and the staff editor recorded on that listing.

Refund 100 returns the full purchase price, 50 returns half (rounded down),
and 0 disables refunds for a completed purchase. Each receipt keeps the price,
role, and refund policy from the purchase, even after staff edits or
pauses the listing. Existing purchases remain visible and selectable; any
refund follows the saved policy. Purchases have no expiry or renewal charge.

## Member commands and controls

| Command | Result |
| --- | --- |
| `/shop` | Public catalogue with category selection, item prices, Buy buttons, and pagination |
| `/inventory` | Public collection with wallet balance, item quantities, equipped roles, purchase/refund amounts, and owner-only style controls |
| `/refund` | Private refundable-item picker, refund amount, and confirmation |
| `/balance [user]` | Private shared-wallet balance; another member's balance requires admin/privileged access |

The shop shows five items per page. The category menu and the full catalogue put the
category with the cheapest active listing first. Ties follow the default order
of Basic icons, Premium icons, Name colours, then Other items. Roles appear
alphabetically by Discord role name within each category. If the role name is
unavailable, the shop uses the listing name. Buy buttons
show the price beside the item. Purchase results and recovery messages stay
private. Open `/inventory` to equip or unequip a purchased style, hide all shop styles, or
finish a pending purchase. Open `/refund` to select an eligible purchase and
confirm the refund before any role or point change.
Retry purchase opens a new private checkout result even from a public inventory.

Only the member who opened a panel can change that panel. Other members clicking
controls on a public Shop or Inventory panel open a fresh panel of their own,
without changing the original message or carrying over its owner's item selection.
Shop and Inventory open publicly; Refunds and Balance open privately, following
the corresponding command's default visibility. Opening Shop from an inventory
or checkout panel also opens a public shop.

Public Shop Buy buttons still purchase for the member clicking and return a
private checkout result. Other members clicking personal style or retry controls
open their own Inventory without executing the action; they must choose it again
from their own controls. Private refund and checkout panels remain owner-only.
Views expire after 15 minutes and after a bot restart; open the slash command
again to refresh them. A stale listing cannot silently charge a newly changed
price: refresh the shop and review the new price before purchasing.

Loot, trivia, and scramble all earn the **same points currency**. Each member
has one wallet per server, and rewards from all three activities add to it.
Purchases deduct from that wallet and refunds return points to it. Activity
leaderboards keep their own scores: **shopping and refunds do not change those
scores**, and resetting a leaderboard does not reset or refill the wallet.
Points cannot be transferred between servers. Shop purchases apply only to the
invoking member. Roles the member already has outside the shop cannot be bought
or refunded here.
Members can collect and wear **multiple shop styles together**. Buying or equipping
a style adds its Discord role without removing other worn styles. Each owned
style has an **Equip** or **Unequip** control in `/inventory`; changing whether it
is worn spends no points and retains its purchase receipt. **Hide all styles**
removes all worn purchased styles without deleting receipts. Paused listings
remain usable by existing owners. These actions only manage that member's
purchased shop roles; unrelated roles stay in place. Refunding a style removes
only that style's role and receipt.

Discord determines the displayed colour and icon separately: the highest role
with a colour supplies the colour or gradient, and the highest role with an icon
supplies the icon. A colourless icon role can therefore combine with an iconless
gradient role. To combine a coloured team icon role with an iconless gradient,
place the gradient role above the team role. Equipping a role does not reorder
server roles; role position, rather than the order of Equip clicks, determines
what displays. Higher existing roles may override either appearance, so test
staff and booster displays alongside shop styles.

## Staff points management

Admin/privileged members can award contest prizes, apply penalties, and move
wallet funds when an account is replaced. Use `/balance user:@Member` to check
another member's current wallet privately. The optional user field is visible to
everyone, but ordinary members can only view their own wallet; `/balance` without a
user always checks your own wallet. Selecting someone else returns a private
denial for ordinary members. `/currency history` lists staff adjustments,
not the current balance. Use actual member mentions or replace
the uppercase user ID placeholders below with numeric Discord user IDs:

Select a `/currency` subcommand in Discord and fill its named fields:

```text
/currency add user:@Winner amount:25 reason:Contest prize
/currency remove user:@Member amount:10 reason:Contest penalty
/currency set user:@Member amount:0 reason:Wallet correction
/currency transfer from:OLD_USER_ID to:@NewMember amount:all reason:Hacked account recovery
/currency transfer from:FROM_USER_ID to:@Member amount:15 reason:Contest correction
/currency history user:MEMBER_USER_ID
```

Add, remove, and set require a current human server member. A transfer's destination
must also be a current human member, but its source may be a former member's
numeric ID. Transfers stay within the invoking server. They move points between
wallets without creating extra points; use `all` to move the source wallet's
entire balance. Transferring to the same account is rejected.

Numeric amounts must be whole numbers from 1 to 1,000,000; `set` also accepts
zero. `set` replaces the current wallet balance with the specified value and
shows the previous and new balance. Removes and transfers
cannot make a balance negative. Every adjustment needs a reason of up to 500
characters and saves the staff actor, affected member, amount, reason, and
transfer counterpart for auditing. `history` shows the latest ten staff
adjustments for the given account, including accounts that have left the server.
Set adjustments record their actual increase or decrease, including an unchanged
balance. Authorized currency-command results and history views are public,
including the adjustment reason; authorization failures stay private. These
adjustments do not change any activity leaderboard score.

## Dev smoke test

Use your dev server with the updated dev bot. Create two new permissionless
roles, `Shop Test Blue` and `Shop Test Red`, with different plain colours. Place
both below the dev bot's role and give the bot Manage Roles. These custom item
IDs work without role icons or gradient features. Replace the uppercase role
ID placeholders below with the actual numeric role IDs:

```text
!shopadmin set test-blue BLUE_ROLE_ID 1 100 Test Blue
!shopadmin set test-red RED_ROLE_ID 1 100 Test Red
!shopadmin check test-blue
!shopadmin check test-red
```

Each item costs one shared point and has a full refund. Check `/balance`. If you need two points,
run `!loot run now first`, click **Claim Loot**, wait for that drop to finish,
and repeat once. If loot is configured for another channel, first use
`!loot config channel #bot-testing` with your actual dev test channel.
Alternatively, use `/currency add user:@YourTestMember amount:2 reason:Dev shop test`.

Then test the flow:

1. Open `/shop`, choose Other, and buy Test Blue. Its purchase result is private.
2. Buy Test Red. Both roles remain worn; Discord displays the higher role's colour.
3. Open `/inventory`. Unequip Test Blue and confirm Test Red remains worn, then
   equip Test Blue again. Use **Hide all styles** and confirm both roles are
   removed while both purchases remain owned. These changes spend no points.
4. Open `/refund`, choose Test Blue, review the one-point refund, and confirm.
   Repeat for Test Red. The picker, confirmation, and results remain private.
5. Open `/balance`. The two purchase points have returned to the shared wallet.

The loot leaderboard score stays unchanged by all
shop actions. Higher server roles may mask the test colour, so also inspect the
roles on the member's profile.

## Persistence and failure recovery

`initDb()` creates `points_wallets`, `points_migrations`, and `points_adjustments`
alongside `shop_items`, `shop_purchases`, `shop_events`, `shop_inventory_lots`,
and `shop_inventory_events`. Wallets, activity scores, and
shop records are scoped by server. Prices and receipts are read live, without a
stale catalogue cache. Back up these tables and the activity score tables
together. Inventory lots track remaining quantities by item and purchase terms.
Item purchases, refunds, and redemptions each commit their inventory change and
audit entry together with the associated wallet change, if any. Repeated delivery
of the same Discord request applies it once.

Staff adds, removes, sets, transfers, and their audit entries commit together.
A transfer debits its source and credits its destination in the same transaction,
so a failed transfer does not leave only one side applied.

On the first upgraded startup, each member's existing remaining loot, trivia,
and scramble scores are summed into their wallet once. This preserves the
remaining points available under the previous implementation. Existing scores,
shop listings, purchases, prices, and refund terms are retained; old listings
and receipts now use the shared wallet. Restarting again or resetting an
activity leaderboard does not repeat the initial credit. Stop the previous bot
worker before starting the upgraded version so both versions cannot award or
spend points under different rules.

New activity rewards update their leaderboard score and the shared wallet in
one transaction. If either write fails, neither increment is committed.

Payment is reserved and a pending receipt committed in one transaction before
changing Discord roles. Insufficient funds and duplicate completed purchases do not
charge points. Retrying a pending purchase from `/inventory` retries role delivery without
another debit, even if the listing is paused. If delivery fails or the bot
restarts mid-operation, the member can reopen `/inventory` to retry or use
`/refund` to cancel.
Pending purchases always cancel for a full refund, including non-refundable
listings; the bot removes any partially delivered role first.

A refund is marked in progress before role removal. Points are credited and the
receipt deleted in one transaction only after Discord succeeds. Retrying a
pending refund cannot credit points twice. If the role was deleted, the receipt
can still be refunded. Staff should fix role hierarchy/permissions and let the
member retry when role removal fails. Never delete a pending receipt manually.
The event table retains payment reservations and completed refunds for audits.

Selection uses permanent purchase receipts and the member's current Discord
roles; no extra purchase or expiry record is needed. If an equip, unequip, or clear fails
partway through, fix the bot's role access and retry the control from a fresh
`/inventory` view. Ownership
and points are unchanged by these selection commands.
Finish or cancel a pending purchase/refund before buying another style or using
inventory style controls. If staff repurpose a shop role with permissions or protected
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
- Rewards from loot, trivia, and scramble all increase the same wallet.
  Purchases and refunds leave each activity's leaderboard scores unchanged.
- Restarting the upgraded bot does not credit existing scores again. Resetting
  an activity leaderboard leaves the wallet balance unchanged.
- Buying another style or using inventory's Equip control adds its role without
  removing other worn styles. Unequip removes only the selected style, and
  equipping it again costs no points. All purchases remain in inventory.
- **Hide all styles** removes all worn purchased styles without deleting receipts.
  Existing unrelated roles remain unchanged throughout.
- An iconless gradient above a coloured team icon role supplies the gradient
  while the team role supplies the icon. A colourless icon role also combines
  with an iconless gradient. Confirm role position, rather than equip order,
  determines which colour and icon display.
- Refunding one style removes only that role and its receipt; other equipped
  styles remain worn and owned.
- Pausing stops new purchases while existing owners can still equip their item.
- Missing Manage Roles or incorrect hierarchy produces a useful failure, and
  retrying a pending purchase after repair does not charge again.
- Completed preset purchases cannot be refunded; a pending purchase can be
  cancelled for a full refund.
- `/inventory` and authorized `/currency` results are public. Inventory includes
  the wallet balance, while currency changes show their reason and resulting balances.
  `/refund`, checkout, and `/balance` remain private. Refund selection requires
  confirmation before changes. Shop and Inventory navigation opens public panels
  even when the source panel is private.
- A second member's clicks on public Shop or Inventory controls open their own
  panel with the command's default visibility, leaving the original panel and its
  owner's items unchanged. Personal style and retry actions require a new click
  on that member's own controls. Public Shop Buy still purchases for the clicker;
  private refund and checkout controls remain owner-only.
- Old controls expire cleanly after 15 minutes or a restart. Reopening the
  command restores the view without changing purchases or points.

Run `npm run test:run`. For optional real MySQL transaction tests, use a dedicated
empty test database and set `SHOP_TEST_MYSQL=1`, `DB_HOST`, `DB_PORT`, `DB_USER`,
`DB_NAME`, and optionally `DB_PASSWORD`, then run
`npm run test:run -- tests/tools/shop_store.mysql.test.js tests/tools/currency.mysql.test.js --maxWorkers=1`. The database name must
end in `_test`. The test initializes the schema and cleans only its fixture guild
rows in that dedicated database; never use production.

Run `tests/tools/shop_inventory.mysql.test.js` by itself against a separate
empty test database to check the role-column migration, concurrent purchases,
refunds, and staff redemption.
