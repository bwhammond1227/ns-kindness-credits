# NS Kindness Credits v2 — production deploy package

The complete production codebase of the hardened NS Kindness Credits v2
build, exported from the Muse artifact (`ns-kindness-credits-2`) as a
ready-to-deploy Vercel project. This package is packaging only — app
behavior and content are exactly the hardened v2 build.

Network School members give each other kindness credits that only go
up: a shared public feed, Social Credit Score™ standings (1,000 base +
50 per credit received + 20 per credit given), real 7-day "most
thanked", and optional on-chain tips on Base that count only after the
transaction confirms.

## Layout

- `index.html` — page shell with the complete Farcaster embed metadata
  (`fc:miniapp` launch action with the production home URL, OG tags).
- `src/` — the React client (Vite + Tailwind v4):
  - `App.tsx` — the whole app UI (give-a-credit form, score card, feed,
    most thanked, standings, Base tip flow).
  - `farcaster.ts` — the Farcaster host bridge: context/ready over the
    mini-app wire protocol, lazily loaded official SDK for Quick Auth
    tokens, composeCast, and the wallet provider.
  - `api.ts` — typed client for `/api/actions` (same call surface the
    artifact build generated from the server actions).
  - `theme.css`, `main.tsx`.
- `api/actions.js` — the Vercel function implementing the actions
  (`getBoard`, `searchUsers`, `getRecipientWallets`, `giveCredit`,
  `suggestCategory`, `recordTip`, `backfillVerifiedTips`,
  `recordPotContribution`, `markPotFinalized`), ported 1:1 from the artifact's
  TypeScript server: same validation limits, guard order, and error
  messages. `backfillVerifiedTips` is a one-off, idempotent backfill
  of two owner-verified Dec 14, 2026 tips (1 USDC each from @bhammond
  to @warfield and @itsfranco on Base) whose `recordTip` step never
  landed after the wallets confirmed: the tip data is fixed in code,
  profiles are resolved server-side like `recordTip`, inserts are
  keyed by tx hash under the same one-tip-per-hash guard, and
  `createdAt` is each transfer's real on-chain time. After deploying,
  POST `{ "action": "backfillVerifiedTips", "args": {} }` to
  `/api/actions` once; it returns `{ inserted: 2, alreadyPresent: 0 }`
  the first time and `{ inserted: 0, alreadyPresent: 2 }` on any
  re-run. The client also now persists a confirmed-but-unrecorded tip
  in localStorage (`kc-pending-tip-record`), so closing or reloading
  the app after a wallet confirms restores the pending record with
  its "Record the tip credit" / discard actions instead of losing it.
  `getRecipientWallets` returns a Farcaster account's verified Ethereum
  addresses (Warpcast `extras.ethWallets`) so the tip form pre-fills
  the recipient's wallet; `recordTip` also rejects a tip sent to one of
  the giver's own verified addresses as a self-tip. After a
  `giveCredit` write succeeds it also sends the recipient a Farcaster
  mini app notification when they have a stored notification token
  (see Notifications below). `getBoard` also returns the community
  "kindness paid" totals — the real ETH and USDC tipped through the
  app, summed per asset from the recorded tip rows with exact decimal
  (BigInt) arithmetic, never converted between assets — plus each
  person's own tipped totals in the standings; the app shows the
  community total as a slim "Kindness paid" line under the score card
  and "You've tipped …" in the signed-in member's own score card.
  The tip flow also reads the connected wallet's Base balances up
  front (ETH via `eth_getBalance`, USDC via `balanceOf` on the Base
  USDC contract), shows them next to the connected address, and
  refuses to enter the wallet-waiting state when the USDC balance is
  below the tip amount or there is no ETH for gas — saying so plainly
  in the status line. If the wallet's send request goes ~30s
  unanswered, the status switches to a "still waiting" message with a
  Cancel button that resets the on-screen sending state while the
  request keeps listening in the background (a late hash continues
  the normal confirm-and-record flow). Wallet rejections/errors now
  surface the wallet's own error message in the status line when one
  is available.
  `getBoard` also returns the Weekly Kindness Pot: a 10 USDC weekly
  pot (`WEEKLY_KINDNESS_POT_USDC` in `api/actions.js` — the single
  constant to change the size) split 50/30/20 (5 / 3 / 2 USDC) among
  the top 3 by credits *received* in the current calendar week —
  Monday 00:00 through Sunday 23:59, Asia/Almaty (the community is
  in Astana); "most thanked this week" keeps its own separate
  trailing-7-day window. Tip credits received count the same as
  regular credits, and ties are broken by who received their credits
  earliest in the week. `getBoard` returns the week's start/end
  instants and a short date-range label (`weekLabel`, e.g.
  "Dec 14–20") with the pot. The competition officially starts at
  `WEEKLY_KINDNESS_POT_START_MS` — Monday, Dec 21, 2026, 00:00
  Asia/Almaty (2026-12-20T19:00:00.000Z) — in `api/actions.js` (and
  in `server/src/actions.ts`). Before that start `getBoard` returns
  `kindnessPot.hasStarted: false`, `startsAt` / `startLabel`
  ("Monday, Dec 21"), the first pot week's range (Dec 21–27), and
  an empty `leaders` list: credits received before Dec 21 never
  count toward the pot, including the whole Dec 14–20 week. The
  app shows it as a "Weekly Kindness Pot" card under the score
  card / Kindness paid line and above the standings: before the
  start it shows only the pot amount, the 50/30/20 split, and
  "Starts Monday, Dec 21" — no leaders and no prizes yet; from
  Dec 21 onward it shows the current top 3, their received counts
  and would-win prizes, "Winners picked Sunday night ·
  <weekLabel>", and "Funded by @bhammond · paid out in tips".
  The pot lives in the KindnessPot escrow contract from week 1
  (see "Weekly Kindness Pot escrow" below) — Ben switched the
  escrow on during week 1 (Dec 22, 2026) instead of waiting for
  week 2. Before the contract was deployed and its address set,
  the card was display-only and winners were paid manually with
  the existing tip feature.
- `api/webhook.js` — the Farcaster mini app webhook at `/api/webhook`
  (the manifest's `webhookUrl`). It receives client lifecycle events
  (JSON Farcaster Signature envelope), and stores / deletes
  notification tokens in the same shared doc as the board, keyed by
  fid. It shares `loadDoc` / `saveDoc` / the event logic with
  `api/actions.js` — one store, one implementation.
- `server/src/actions.ts` + `server/src/schema.ts` + `drizzle/` — the
  canonical hardened TypeScript source from the artifact build,
  included for reference; `api/actions.js` is its Vercel runtime port.
- `contracts/KindnessPot.sol` + `contracts/KindnessPot.json` — the
  Weekly Kindness Pot escrow contract (Solidity source + compiled ABI
  and bytecode, solc 0.8.26). See "Weekly Kindness Pot escrow" below —
  the contract is NOT deployed yet; one step remains, and it is
  Ben's to sign.
- `public/assets/embed.webp` — the real embed/OG image (1200×630),
  served at `/assets/embed.webp`.
- `public/.well-known/farcaster.json` — the Farcaster manifest (below).

## Identity & safety (server-side, all in api/actions.js)

- Every write requires a Farcaster Quick Auth token, verified on the
  server: RS256 signature against Farcaster's JWKS, issuer / audience /
  expiry checked, **audience pinned to `ns-kindness-credits.vercel.app`**.
  The giver's fid comes from the verified token's `sub` claim; their
  name/pfp are resolved server-side from that fid (Warpcast
  user-by-fid). The request carries no giver name fields — nothing to
  spoof. There is **no preview / typed-name fallback**: no verified
  token, no write.
- Recipients are real Farcaster accounts picked from `searchUsers`
  (Warpcast public user search); the server resolves the recipient
  profile from the fid at write time.
- Anti-spam: no self-thanks; idempotency key per submission (a retry
  returns the original credit); same giver + recipient + category
  within 15 minutes rejected; max 20 credits per giver per rolling
  hour; max 5 credits from one giver to the same recipient per rolling
  24 hours; **per-pair daily limit — at most one regular credit per
  giver → recipient per Asia/Almaty calendar day** (a second same-day
  thank-you to that person is rejected with "You've already thanked
  @them today — you can thank them again tomorrow."). Tips are exempt
  from the per-pair daily limit: a tip records whenever its on-chain
  transaction confirms, even to someone already thanked today.
- Layout: a fixed bottom tab bar with three tabs — **Give** (sign-in
  strip, notification prompt, give-credit form with the tip flow,
  your Social Credit Score card, Kindness paid line), **Feed** (the
  Recent Kindness feed), and **Standings** (Weekly Kindness Pot card,
  Social Credit Standings, Most Thanked). Panels stay mounted when
  hidden, so switching tabs never reloads the board or loses
  give-form / pending-tip state.
- Tips: recorded only after the sender's wallet confirms a successful
  Base receipt; each tx hash can create at most one tip credit, ever.

## Shared store — connect one before launch

Credits live in one JSON doc (`kindness-credits:v2`), read in this
order:

1. **Upstash Redis REST** — set `KV_REST_API_URL` / `KV_REST_API_TOKEN`
   (or `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`) in the
   Vercel project. This is the store pattern the sibling NS apps use.
2. **Vercel Blob** — connect a private Blob store so
   `BLOB_READ_WRITE_TOKEN` is set.
3. Neither set → per-instance in-memory + `/tmp` file. **Local dev
   only** — on Vercel without a store the board is not shared.

The board starts empty. There is no seed or sample data anywhere in
this codebase, and nothing re-creates starter content.

## Manifest

`public/.well-known/farcaster.json` is served at
`https://ns-kindness-credits.vercel.app/.well-known/farcaster.json`
after deploy. Changes from the previously live manifest:

- `accountAssociation` is carried over **byte-for-byte** — the existing
  signature by @bhammond (fid 3354673) for
  `ns-kindness-credits.vercel.app`. Do not re-sign or edit it.
- `homeUrl` stays `https://ns-kindness-credits.vercel.app`.
- **`webhookUrl` is set to
  `https://ns-kindness-credits.vercel.app/api/webhook`** — the endpoint
  now exists (`api/webhook.js`) and receives the mini app lifecycle
  events that carry notification tokens.

## Notifications

Members who add the app in their Farcaster client can be notified
when someone thanks them:

- The client POSTs lifecycle events to `/api/webhook`.
  `miniapp_added` / `frame_added` and `notifications_enabled` store
  the fid's notification token + URL from `notificationDetails`;
  `notifications_disabled` and `miniapp_removed` / `frame_removed`
  delete it. Tokens live in the same shared doc as the board
  (`notificationTokens`, keyed by fid). Valid event posts answer 200.
  Only the signed envelope shape is accepted (no plain decoded form),
  and a notification URL is stored — and later sent to — only when it
  is an https URL on Farcaster's own notification endpoint host,
  `api.farcaster.xyz` (the host in the specification's
  notificationDetails example). The envelope is decoded but its
  signature is not verified against the Farcaster key registry (that
  needs a hub/Neynar key this deployment doesn't have), so the host
  pin is the trust boundary: a forged event cannot redirect a
  member's notifications or token to an attacker-controlled host — it
  can at worst register the genuine endpoint (with a token that
  endpoint itself rejects) or delete a token, and never touch credits
  or identity.
- After a `giveCredit` write succeeds, if the recipient has a stored
  token the server POSTs one notification to their token URL:
  `notificationId` = `kindness-credit-<credit id>` (the client's
  idempotency key — retries never double-notify), title "You got a
  kindness credit", a short body naming the giver and category (the
  note is appended only when present), `targetUrl` =
  `https://ns-kindness-credits.vercel.app/`. A failed or missing
  notification never fails the credit. If the response lists the token
  under `invalidTokens` the stored token is deleted;
  `rateLimitedTokens` leaves it in place.
- In the app, a small dismissible line near the score card — "Get
  notified when someone thanks you" with an **Add app** button (the
  SDK's `addMiniApp` action) — shows only inside a Farcaster client,
  and hides for good once the app is added or the line is dismissed.

## Weekly Kindness Pot — purple-flag eligibility

From week 2 onward (weekId >= 1798398000, Dec 28, 2026 – Jan 3,
2027) the pot counts a credit only when BOTH sides of it carry the
verified Network School flag (`profile.networkSchool === true` on
Warpcast's public user-by-fid, resolved per fid server-side and
cached 24h in `doc.nsFlagByFid`): a recipient whose resolved
status is "not flagged" is dropped from the pot leaders (and so
from the finalize list), and a credit whose GIVER's resolved
status is "not flagged" adds nothing to anyone's pot total. A fid
with no resolved status yet stays eligible for that read
(fail-open) and is retried on a later read. Week 1 is never
re-filtered on either side, and the Balaji week-1 exclusion
(`POT_WEEK_EXCLUDED_FIDS`) is separate and unchanged. The rule is
pot-only: standings, Social Credit Scores, Most Thanked, the feed,
Kindness paid, giving credits, and contributing USDC are all
unaffected.

## Weekly Kindness Pot escrow

From week 1 (Monday, Dec 21, 2026, 00:00 Asia/Almaty) the pot is
the on-chain escrow (Ben switched the escrow on during week 1,
on Dec 22, instead of waiting for week 2) in
`contracts/KindnessPot.sol`: a minimal USDC escrow on Base (token
`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`). Anyone can
`contribute(weekId, amount)` USDC into a week's bucket (weekId = the
week's Monday 00:00 Asia/Almaty as a unix timestamp, computed by the
app); only the owner can `finalize(weekId, winners[])`, which splits
that week's entire bucket 50/30/20 among 1–3 winners (renormalized
for fewer winners, rounding remainder to the first winner) inside
one transaction. A week finalizes once; contributions to a finalized
week are rejected. There is no admin withdrawal and no
upgradeability — the owner can only trigger the fixed split.
`contracts/KindnessPot.json` carries the compiled ABI + bytecode
(solc 0.8.26, optimizer 200 runs) so the deploy step is ready.

The app side is built and gated: while `KINDNESS_POT_CONTRACT_ADDRESS`
in `src/App.tsx` is empty, none of the escrow UI exists and the pot
card behaves exactly as it did before the escrow. Once the
address is set AND the date reaches Monday, Dec 21, 2026, the card
shows the live pot total
read from the contract (public Base RPC `eth_call`, no wallet
needed), a "Contribute to the pot" flow (1 / 2 / 5 USDC presets plus
a custom amount; USDC approve then contribute through the member's
own wallet, with the tip flow's balance pre-checks, 30-second
slow-wait with cancel, and real error messages; confirmed
contributions are recorded via the `recordPotContribution` action as
kind "pot" rows and listed on the card — they never count as
credits), and, for Ben only (fid 3354673), a "Finalize week" panel
for the week that just ended: it takes the week's top 3 from the
board, resolves each winner's verified Farcaster wallet (blocking
with a plain message naming anyone who has none), warns if the
connected wallet isn't the contract owner, sends the finalize
transaction, and records it via `markPotFinalized` so the card shows
"Paid out on-chain" with a Basescan link.

**Winner rollover (Dec 28, 2026):** when the previous week is
finalized and the signed-in member is one of its winners, and the
current week is exactly the week after, the Pot tab opens with a
winner card — "🏆 You won Week N", their exact prize amount, and a
one-line gold "Roll <amount> USDC into Week <N+1>'s pot" button
that runs the ordinary contribute flow pre-filled with the prize
(same wallet guards, balance checks, and status messages — the
contract pays winners' wallets, so the roll is the winner's own
tap). A confirmed rollover flips the card to "✓ Rolled over"; the
card stays hidden once this week's recorded contributions already
show the winner putting at least the prize in, and "Keep it
instead" dismisses it per fid + week on that device
(localStorage `kc-rollover-dismissed`). Client-only — no contract,
server, or manifest change.

**The one remaining step is Ben's:** deploy `KindnessPot` from his
wallet (`0x222f5f135B88226cdA77D0d7f44854b948133969` — the deployer
becomes the contract owner) on Base, using the source in
`contracts/KindnessPot.sol` or the bytecode in
`contracts/KindnessPot.json` (e.g. via Remix or Basescan's contract
deployment tooling). Then paste the deployed address into
`KINDNESS_POT_CONTRACT_ADDRESS` in `src/App.tsx` and redeploy the
app. Until that happens, production behavior is unchanged.

## Stale-read repair + multi-reason credits (Dec 27, 2026)

A confirmed 0.25 USDC tip from @nikkiwordsmith to @mehdi-benembarek
failed to record with "That save couldn't be confirmed on the shared
board": the private Blob read could serve a stale copy after an
overwrite, so `mutateDoc`'s confirm-by-reread exhausted its attempts
on a write that had actually landed. Fixes, all in this package:

- `blobRead` appends a unique cache-busting query string
  (timestamp + random) to the private blob read URL on every read
  (`cache: "no-store"` kept).
- `mutateDoc`'s confirmation schedule widened to 8 attempts with
  delays 200/400/800/1500/3000/5000/8000/12000 ms (≈31s of
  patience); the honest unconfirmed error is unchanged when a write
  truly can't be confirmed.
- `vercel.json` gives `api/actions.js` and `api/webhook.js`
  `maxDuration: 60` so the longer confirmation loop fits.
- The client retries a `giveCredit` / `recordTip` call that returns
  the "couldn't be confirmed" error with the IDENTICAL arguments
  (same idempotency key / same tx hash) up to 3 more times, ~5s
  apart, before showing the error; the pending-tip localStorage
  record is kept until the board confirms the tip.
- `backfillVerifiedTips` gained a third entry — that tip
  (0.25 USDC, tx `0xd2ad33f3…b785a2d`, on-chain
  2026-12-27T10:53:57Z) — and now resolves each entry's giver
  profile from that entry's own `giverFid`. Still idempotent under
  the one-tip-per-hash rule. After deploying, POST
  `{ action: "backfillVerifiedTips", args: {} }` to `/api/actions`
  once to land it on the production board.

Reason chips are multi-select: tapping toggles a reason on/off
and at least one must be picked. `giveCredit`
accepts `categories` (1+ valid ids; an empty array is rejected) as
well as the legacy single `category`; rows store `categories: [...]`
and `category` = the first entry. Feed rows and the thank-you
notification body show all picked labels joined with " · "; older
rows render exactly as before. A credit still counts once —
standings, Social Credit Score, pot math, and the per-pair daily
limit are unchanged.

The short-lived `leap` ("Quantum leap") chip was removed the same
day it shipped: the eight reasons above are the whole list again
and `giveCredit` rejects `leap` as an unknown category. In its
place, the Give tab has a "Suggest a new reason" field: any
signed-in member can propose a category via the new
`suggestCategory` action (Quick Auth required; text trimmed to
2–60 chars; an identical repeat from the same fid within 24 hours
is rejected; the write goes through `mutateDoc` like every board
write). Suggestions are stored in `doc.categorySuggestions`, and
`getBoard` returns them ONLY when the read carries a Quick Auth
token that verifies as the app owner (fid 3354673) — the owner's
Give tab lists them (newest first, latest 20); no other caller
ever receives the list.

## Deploy

```sh
npm install
npx vercel link   # link to the existing ns-kindness-credits project
# connect a store (Upstash via Vercel Marketplace, or a Blob store)
npx vercel --prod
```

Then verify on the production URL: the page loads, `/assets/embed.webp`
returns the real image, `/.well-known/farcaster.json` returns the
manifest above, and Farcaster's manifest checker shows the Home URL
embed preview rendering. First real test: open the app inside
Farcaster and give a credit — Quick Auth can only be exercised
end-to-end in a real Farcaster client.

## Local preview

```sh
npm install
npm run build
node dev-server.js   # http://localhost:4175 — /tmp file storage, empty board
```

(`npm run dev` also works for client-only work; writes need the API,
so use `vercel dev` or the dev server above for the full app.)
