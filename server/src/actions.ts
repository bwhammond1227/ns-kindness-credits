// Actions for NS Kindness Credits v2.
//
// The board is shared: every credit lives in the server-side `credits`
// table, so the feed, standings, scores, and "most thanked this week"
// are computed from the same rows for every viewer. There is no seed or
// sample data anywhere — the board starts empty.
//
// Identity is never taken on the client's word. This is the
// production build: every write requires a Farcaster Quick Auth token.
// The server verifies it itself — RS256 signature against Farcaster's
// JWKS, issuer / audience / expiry checked, audience pinned to
// ns-kindness-credits.vercel.app — and takes the giver's fid from the
// token's `sub` claim. The giver's username / display name / pfp stored
// with the credit are resolved server-side from that verified fid via
// Warpcast's public user-by-fid endpoint. The request schema has no
// giver name fields at all, so there is nothing to spoof. There is no
// preview / typed-name fallback: a write without a verified token is
// rejected, and every credit on the board is from a verified giver.
//
// Recipients are always real Farcaster accounts: the client picks one
// from `searchUsers` (Warpcast's public user search) and sends only
// the recipient fid; the server resolves the recipient's profile from
// that fid at write time.
//
// Tip address auto-fill: the same user-by-fid lookup also returns the
// account's verified Ethereum addresses (Warpcast's `extras.ethWallets`
// — the addresses the account itself verified on Farcaster). The
// `getRecipientWallets` action exposes them so the tip form can
// pre-fill the recipient's first verified wallet instead of making the
// giver paste an address. Addresses are only ever the ones Warpcast
// reports for that fid — never invented, guessed, or derived.
//
// Anti-spam, all enforced server-side:
// - Nobody can thank themselves (verified fid equality).
// - Idempotency: the client generates one key per form submission; a
//   retried / double-submitted write returns the existing credit
//   instead of inserting a second row (unique index backs this up).
// - Duplicate guard: the same giver thanking the same person for the
//   same category within 15 minutes is rejected.
// - Per-pair daily limit: at most ONE regular credit per giver →
//   recipient per Asia/Almaty calendar day (the same zone the Weekly
//   Kindness Pot's calendar week runs on). A second thank-you to the
//   same person on the same Almaty day is rejected with a plain
//   message the give form displays. Tips are EXEMPT: a tip is a
//   real-money payment backed by an on-chain transaction, so it
//   records whenever it confirms — even to someone the giver already
//   thanked today — and tip rows never count toward this limit.
// - Rate limits: at most 20 plain credits per giver per rolling hour,
//   and at most 5 credits from one giver to the same recipient per
//   rolling 24 hours.
// - Tips: a tip credit is recorded only after the client's wallet has
//   seen a successful on-chain receipt, and the tx hash is unique —
//   one hash can only ever create one tip credit (no replay, no
//   double counting). The public Base RPC endpoints do not answer
//   from this runtime (probed at build time), so receipt confirmation
//   stays with the wallet provider, exactly as in v1; the guards
//   above are what the server itself enforces.
//
// Weekly Kindness Pot escrow (from week 1 — see the escrow
// constants below):
// - From Monday Dec 21, 2026 the pot lives in the KindnessPot escrow
//   contract on Base (contracts/KindnessPot.sol). Anyone can
//   contribute USDC to the current week's bucket on-chain; the app
//   only RECORDS contributions after the contributor's wallet has
//   confirmed the transaction, as kind "pot" rows in the credits
//   table (tx hash unique — one row per transaction, same guard as
//   tips). Pot rows are not kindness credits: getBoard excludes them
//   from the feed, standings, scores, Most Thanked, and Kindness
//   paid, and returns them separately as the week's contributor list.
// - `markPotFinalized` records a week's on-chain payout after the
//   owner's finalize transaction confirms: caller must be the pot
//   owner (fid 3354673, @bhammond — the contract's owner is his
//   wallet), the week must have ended and not already be finalized,
//   and the winners + amounts are stored verbatim from the client's
//   confirmed split so the card can show "Paid out on-chain".
// - Chain-sync backstop: recordPotContribution is only the fast
//   path — the record call can silently never land after a wallet
//   confirms (Ben's 10 USDC seed, Dec 22, 2026: on-chain in the
//   contract, missing from the board). getBoard therefore also
//   reconciles the contributor list from the contract's Contributed
//   events (see syncPotContributionsFromChain below): an incremental
//   eth_getLogs scan from a pot_settings block watermark inserts
//   any missing contribution in the same row shape, so the list is
//   rebuilt from the chain and can never drift from it.
// - `setPotContractAddress` is the one-time setup that turns the
//   escrow on: Ben deploys KindnessPot from his wallet inside the
//   mini app (his pot wallet lives only in his Farcaster wallet, so
//   there is no external deploy step), then the client reports the
//   deployment transaction here. Only the pot owner (fid 3354673,
//   from the verified token) can call it; the server verifies on
//   Base — via the public RPC's eth_getTransactionReceipt — that
//   the transaction really deployed a contract at the submitted
//   address before storing it in pot_settings, and getBoard then
//   returns it as kindnessPot.contractAddress. Once set it cannot
//   be changed from the app: the same address again is an
//   idempotent success, a different one is rejected.
// - Week 1 (Dec 21–27, 2026) is untouched by all of this: Ben-funded,
//   paid manually, exactly as announced.
//
// Notifications (Farcaster mini app notifications):
// - `handleWebhook` receives the events Farcaster clients POST to the
//   production webhookUrl (https://ns-kindness-credits.vercel.app/api/webhook;
//   the deploy package's api/webhook.js is wired to the same logic).
//   Events arrive as a JSON Farcaster Signature envelope ({ header,
//   payload, signature } — header/payload base64url JSON; the fid is in
//   the header, the event + optional notificationDetails in the
//   payload). miniapp_added / frame_added and notifications_enabled
//   store the fid's notification token + URL (when details are
//   present); notifications_disabled and miniapp_removed /
//   frame_removed delete it. Tokens live in the `notification_tokens`
//   table — the same shared store as the board, keyed by fid.
// - After a giveCredit write succeeds, the recipient is notified when
//   they have a stored token: one POST to their token URL with
//   notificationId `kindness-credit-<credit id>` (the idempotency key
//   the client dedupes on, so retries never double-notify), title
//   "You got a kindness credit", a short body naming the giver and
//   category, and targetUrl = the app home URL. A notification failure
//   NEVER fails the credit: the send runs after the write and swallows
//   every error. When the notification endpoint reports the token in
//   `invalidTokens` the stored token is deleted; `rateLimitedTokens`
//   keeps it (the send can succeed later).
// - Webhook trust boundary: events are accepted ONLY as the signed
//   envelope (the plain decoded shape is not accepted), and a
//   notification URL is stored — and later sent to — only when it is
//   an https URL on Farcaster's own notification endpoint host
//   (api.farcaster.xyz, the host in the mini app specification's
//   notificationDetails example). The envelope's JFS signature is not
//   verified (that needs a hub / key-registry lookup this deployment
//   has no key for), so the host pin is what stops a forged event from
//   redirecting a member's notifications — giver name, category, note,
//   and the member's token — to an attacker-controlled host: a forged
//   event can at worst register the genuine endpoint (with a token
//   that endpoint itself rejects) or delete a token. Credits and
//   identity never depend on the webhook at all.
//
// Write safety (Dec 25, 2026):
// - Production (the deploy package's api/actions.js) stores the
//   board as ONE JSON doc in a store that can serve stale copies,
//   and a load-modify-save from a stale snapshot silently erased
//   a confirmed credit that day (@bhammond → @nikkiwordsmith: the
//   server returned a creditId, the banner showed, and the row
//   was never on the board). Every production board write now
//   goes through a mutateDoc helper — fresh load, presence check
//   (idempotency key for credits, tx hash for tips /
//   contributions, the stored value for the pot contract address),
//   apply, save, then verify the change is present in a fresh
//   read, re-applying onto the newest doc with bounded retries
//   when a concurrent writer clobbered it, and throwing an honest
//   error when the change still can't be confirmed.
// - This artifact's store is per-row SQLite — a single-row insert
//   is already atomic, with no whole-doc snapshot to clobber —
//   and insertCreditConfirmed below mirrors the same contract:
//   a write's success returns only after the new row is confirmed
//   present in a fresh read, and the unique indexes on
//   idempotency_key / tx_hash turn a racing duplicate insert into
//   the duplicate response instead of a second row.
// - Both getBoards dedupe rows that share an idempotency key or a
//   tip tx hash (earliest kept) as a read-side safety net, so a
//   rare double-apply during a repair can never double-count in
//   the feed, standings, or pot.
//
// Category suggestions (Dec 27, 2026):
// - Members propose new reason categories from the Give tab via
//   `suggestCategory` (Quick Auth required, like every write;
//   text trimmed to 2–60 chars; an identical repeat from the same
//   fid within 24 hours is rejected). Suggestions live in the
//   `category_suggestions` table with the suggester's server-
//   resolved identity snapshot. They are not credits and never
//   score. `getBoard` returns them ONLY to the app owner (fid
//   3354673, proven by a verified Quick Auth token on the read);
//   no other caller ever receives the list.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { desc, eq } from "drizzle-orm";
import * as schema from "./schema";

const CATEGORIES = ["helped", "intro", "generous", "fixed", "gear", "knowledge", "fed", "day"] as const;
const WEEK_MS = 7 * 24 * 3600 * 1000;
// The Weekly Kindness Pot runs on a true calendar week in Astana:
// Monday 00:00 through Sunday 23:59, Asia/Almaty. ("Most Thanked this
// week" deliberately keeps its separate trailing-7-day window.)
const POT_TIME_ZONE = "Asia/Almaty";

// How far a time zone's wall clock is ahead of UTC at an instant, in
// ms — derived from Intl formatting so no fixed offset is assumed.
function tzOffsetMs(timeZone: string, dateMs: number): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = dtf.formatToParts(new Date(dateMs));
  const get = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  const hourRaw = get("hour");
  const hour = hourRaw === 24 ? 0 : hourRaw;
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    hour,
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(dateMs / 1000) * 1000;
}

// The UTC instant of 00:00 wall-clock time on a calendar date in a
// time zone. The offset is resolved twice so a zone change at
// midnight still lands on the right instant.
function wallMidnightToUtcMs(
  timeZone: string,
  year: number,
  month: number,
  day: number,
): number {
  const guess = Date.UTC(year, month - 1, day, 0, 0, 0);
  const offset = tzOffsetMs(timeZone, guess);
  let utc = guess - offset;
  const offset2 = tzOffsetMs(timeZone, utc);
  if (offset2 !== offset) utc = guess - offset2;
  return utc;
}

// The current calendar week in POT_TIME_ZONE: Monday 00:00:00.000
// through Sunday 23:59:59.999 local time, plus a short label for the
// card ("Dec 14–20", or "Dec 29 – Jan 4" across a month boundary).
function calendarWeekRange(nowMs: number): {
  startMs: number;
  endMs: number;
  label: string;
} {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: POT_TIME_ZONE,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
  });
  const parts = dtf.formatToParts(new Date(nowMs));
  const getStr = (type: string): string =>
    parts.find((p) => p.type === type)?.value ?? "";
  const year = Number(getStr("year"));
  const month = Number(getStr("month"));
  const day = Number(getStr("day"));
  const weekdayIndex: Record<string, number> = {
    Mon: 0,
    Tue: 1,
    Wed: 2,
    Thu: 3,
    Fri: 4,
    Sat: 5,
    Sun: 6,
  };
  const daysSinceMonday = weekdayIndex[getStr("weekday")] ?? 0;
  const monday = new Date(Date.UTC(year, month - 1, day - daysSinceMonday));
  const monY = monday.getUTCFullYear();
  const monM = monday.getUTCMonth() + 1;
  const monD = monday.getUTCDate();
  const nextMonday = new Date(Date.UTC(monY, monM - 1, monD + 7));
  const startMs = wallMidnightToUtcMs(POT_TIME_ZONE, monY, monM, monD);
  const nextMs = wallMidnightToUtcMs(
    POT_TIME_ZONE,
    nextMonday.getUTCFullYear(),
    nextMonday.getUTCMonth() + 1,
    nextMonday.getUTCDate(),
  );
  const endMs = nextMs - 1;
  const mdFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: POT_TIME_ZONE,
    month: "numeric",
    day: "numeric",
  });
  const startMd = mdFmt.formatToParts(new Date(startMs));
  const endMd = mdFmt.formatToParts(new Date(endMs));
  const startMonth = Number(startMd.find((p) => p.type === "month")?.value ?? "0");
  const endMonth = Number(endMd.find((p) => p.type === "month")?.value ?? "0");
  const endDay = Number(endMd.find((p) => p.type === "day")?.value ?? "0");
  const labelFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: POT_TIME_ZONE,
    month: "short",
    day: "numeric",
  });
  const startLabel = labelFmt.format(new Date(startMs));
  const endLabel = labelFmt.format(new Date(endMs));
  const label =
    startMonth === endMonth ? `${startLabel}–${endDay}` : `${startLabel} – ${endLabel}`;
  return { startMs, endMs, label };
}
// The UTC instant of 00:00 today in POT_TIME_ZONE (Asia/Almaty) —
// the day boundary for the per-pair daily thank-you limit, derived
// with the same Intl helpers as the pot's calendar week so no fixed
// UTC offset is assumed.
function calendarDayStartMs(nowMs: number): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: POT_TIME_ZONE,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });
  const parts = dtf.formatToParts(new Date(nowMs));
  const get = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  return wallMidnightToUtcMs(POT_TIME_ZONE, get("year"), get("month"), get("day"));
}
// Weekly Kindness Pot — the single place the pot size lives. Change
// this one constant and the split, the prizes, and the card all
// follow. The pot is display only: the app never custodies money;
// the owner pays the winners manually with the existing tip feature.
export const WEEKLY_KINDNESS_POT_USDC = 10;
const WEEKLY_KINDNESS_POT_SPLIT = [0.5, 0.3, 0.2] as const;
// Weekly Kindness Pot start — the competition officially starts
// Monday, Dec 21, 2026 at 00:00 Asia/Almaty
// (2026-12-20T19:00:00.000Z). Credits received before this instant
// never count toward the pot — including the whole Dec 14–20 week —
// even though they still count for scores, standings, Kindness
// paid, and Most Thanked. Before this start the pot card shows the
// pot amount, the 50/30/20 split, and "Starts Monday, Dec 21" with
// no leaders and no prizes. From this instant onward the normal
// calendar-week logic applies exactly as before: each Monday
// 00:00 Asia/Almaty opens a new pot week, winners picked Sunday
// night.
export const WEEKLY_KINDNESS_POT_START_MS = wallMidnightToUtcMs(
  POT_TIME_ZONE,
  2026,
  12,
  21,
);
export const WEEKLY_KINDNESS_POT_START_LABEL = "Monday, Dec 21";
export const WEEKLY_KINDNESS_POT_STARTS_LABEL = "Starts Monday, Dec 21";
// Weekly Kindness Pot escrow start — from Monday, Dec 21, 2026
// (00:00 Asia/Almaty = 2026-12-20T19:00:00.000Z) the pot is the
// on-chain KindnessPot escrow: anyone can contribute USDC to the
// current week's bucket and the owner finalizes each week on-chain.
// The escrow was originally scheduled to start with week 2
// (Dec 28), but Ben switched it on during week 1 (Dec 22, 2026),
// so the escrow start is the same instant as the pot start.
// Computed with the same Intl wall-midnight helper as the pot
// start, so the two gates can never disagree about the calendar.
// The client applies this gate together with the server-stored
// contract address: while no address is stored, none of the
// escrow UI shows and the pot behaves exactly as it did before
// the escrow existed.
export const WEEKLY_KINDNESS_POT_ESCROW_START_MS = wallMidnightToUtcMs(
  POT_TIME_ZONE,
  2026,
  12,
  21,
);
// The pot owner's Farcaster fid (@bhammond). The KindnessPot
// contract's owner is his wallet (0x222f…3969, his verified Farcaster
// wallet); markPotFinalized accepts calls only from this fid.
const POT_OWNER_FID = 3354673;
// The pot_settings keys for the one-time escrow setup (see
// setPotContractAddress): the KindnessPot contract's address and
// the transaction that deployed it, written once and never changed
// from the app afterwards.
const POT_CONTRACT_ADDRESS_KEY = "pot_contract_address";
const POT_CONTRACT_TX_HASH_KEY = "pot_contract_tx_hash";
// Pot winner exclusions, by week: a pot week's weekId (its Monday
// 00:00 Asia/Almaty as unix seconds) mapped to the fids that cannot
// win that week's pot. Exactly one entry: week 1 (Dec 21–27, 2026)
// excludes fid 37 (@balajis.eth), at Ben's request. buildPotLeaders
// drops an excluded fid from that week's leaders before ranking, so
// the finalize winner list — which derives from those leaders —
// excludes him too. The exclusion is pot-only: his credits still
// count in standings, scores, Most Thanked, the feed, and Kindness
// paid. Every other week has no exclusions.
const POT_WEEK_EXCLUDED_FIDS: Record<number, number[]> = {
  1797793200: [37],
};
// Purple-flag pot eligibility, from week 2 onward: from the week
// whose weekId is 1798398000 (Dec 28, 2026 – Jan 3, 2027) the pot
// counts a credit only when BOTH sides of it carry the verified
// Network School flag — the Farcaster profile field
// profile.networkSchool === true, read per fid from Warpcast's
// public user-by-fid endpoint. The recipient side: buildPotLeaders
// drops a recipient whose resolved status is "not flagged" before
// ranking (so they can neither place nor appear in the finalize
// list, which derives from the leaders). The giver side: the pot
// counting itself skips a credit whose GIVER's resolved status is
// "not flagged", so an unflagged member's thank-you still counts
// in standings, scores, Most Thanked, the feed, and Kindness paid,
// but adds nothing to anyone's pot total. The rule is pot-only,
// and week 1 (weekId 1797793200, already finalized and paid) is
// never re-filtered on either side. Resolved statuses are cached
// per fid in pot_settings (key POT_NS_FLAG_CACHE_KEY, a JSON map
// { [fid]: { flagged, checkedAt } }), refreshed after 24 hours;
// resolvePotNsFlags below fills the cache for the fids actually in
// contention — the recipients of in-week credits and the givers of
// those same credits — before the board is built. A failed lookup
// keeps the last known status, and a fid with no resolved status
// yet stays eligible for that read — a Warpcast outage can never
// break or distort the board — and is retried on a later read.
const POT_NS_FLAG_RULE_START_WEEK_ID = 1798398000;
const POT_NS_FLAG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const POT_NS_FLAG_LOOKUP_TIMEOUT_MS = 2500;
const POT_NS_FLAG_LOOKUP_CONCURRENCY = 4;
// pot_settings key for the purple-flag status cache described
// above: one JSON object mapping fid → { flagged, checkedAt }.
const POT_NS_FLAG_CACHE_KEY = "ns_flag_by_fid";
// Public Base RPC — used server-side for the pot escrow's plain
// chain reads: verifying a KindnessPot deployment receipt before
// its address is stored (setPotContractAddress), plus the
// contributor sync's block-number and block-timestamp reads. The
// sync's eth_getLogs scans use their own multi-endpoint fetcher
// (fetchPotContributionLogs below): the public endpoints ration
// eth_getLogs far harder than these plain reads. Everything else
// on-chain stays with the client's wallet provider, as before.
const BASE_RPC_URL = "https://mainnet.base.org";

async function baseRpcTo(
  url: string,
  method: string,
  params: unknown[],
  timeoutMs: number,
): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`Base RPC answered ${res.status}`);
    const data = (await res.json()) as {
      result?: unknown;
      error?: { message?: string };
    };
    if (data.error) throw new Error(data.error.message ?? "Base RPC error");
    return data.result ?? null;
  } finally {
    clearTimeout(timer);
  }
}

async function baseRpc(method: string, params: unknown[]): Promise<unknown> {
  return baseRpcTo(BASE_RPC_URL, method, params, 5000);
}

// The stored KindnessPot contract address, or null before the
// one-time deployment setup has happened.
async function readPotContractAddress(
  db: ReturnType<Ctx["db"]>,
): Promise<string | null> {
  const [row] = await db
    .select()
    .from(schema.potSettings)
    .where(eq(schema.potSettings.key, POT_CONTRACT_ADDRESS_KEY));
  return row?.value ?? null;
}

// ---------- Weekly Kindness Pot: contributor chain sync ----------
//
// The reconciliation described in the header: getBoard runs this
// before computing the board whenever a pot contract address is
// stored, and it inserts a kind "pot" row — in exactly the shape
// recordPotContribution writes — for every on-chain contribution
// the board is missing. Design constraints:
// - Incremental: a block watermark lives in pot_settings
//   (POT_CHAIN_SYNC_BLOCK_KEY) and advances only over fully
//   scanned ranges, so each run costs a handful of eth_getLogs
//   calls over new blocks, not a rescan of history.
// - Idempotent: a contribution is keyed by its transaction hash,
//   the same one-row-per-transaction guard recordPotContribution
//   enforces (backed by the credits_tx_hash_unique index), so
//   concurrent or repeated runs can never double-insert.
// - Gentle: 2,000-block chunks fetched through a multi-endpoint
//   log rotation (see fetchPotContributionLogs), a per-run chunk
//   cap, a 2-block confirmation lag (a log a reorg later removes
//   is never recorded; `removed` logs are skipped too), and a
//   per-process throttle + in-flight dedupe so a busy board
//   doesn't hammer the RPC endpoints.
// - Failure-swallowing: any RPC or store error aborts the run
//   silently with the watermark wherever the last fully scanned
//   chunk left it — the board must never break because Base is
//   unreachable, and the next getBoard retries.

// keccak256("Contributed(uint256,address,uint256)") — the
// KindnessPot contract's contribution event (contracts/
// KindnessPot.sol): topics are [signature, weekId, from] and the
// data word is the USDC amount in 6-decimal base units.
const POT_CONTRIBUTED_EVENT_TOPIC =
  "0xb2ed2e021651f85a4754a44651fc09ac5141bc0329ce4dfe8dd712a5d04a8b39";
// pot_settings key for the chain-sync watermark: the last Base
// block fully scanned for Contributed events.
const POT_CHAIN_SYNC_BLOCK_KEY = "pot_chain_sync_last_block";
// The block the recorded KindnessPot contract was deployed in —
// its deployment transaction's receipt (tx 0xcf1f84e9…, read from
// Base on Dec 22, 2026) names block 73686270. The first sync
// starts there when the receipt can't be read back from the
// stored deployment hash; no pot event can exist before it.
const POT_CONTRACT_DEPLOY_BLOCK = 73686270;
const POT_SYNC_CHUNK_BLOCKS = 2000;
const POT_SYNC_MAX_CHUNKS = 12;
const POT_SYNC_CONFIRMATIONS = 2;
const POT_SYNC_THROTTLE_MS = 20_000;
// Contributor resolution is capped per run so a burst of new
// contributions can't turn one getBoard into dozens of Warpcast
// lookups; unresolved contributors are retried on a later run
// (their row is already recorded under the shortened address —
// only the identity snapshot would improve, and the address book
// below is rebuilt on its TTL).
const POT_SYNC_MAX_PROFILE_LOOKUPS = 20;
const POT_ADDRESS_BOOK_TTL_MS = 10 * 60 * 1000;

// ---------- resilient log fetching for the chain sync ----------
//
// eth_getLogs is the one call the public Base endpoints ration
// hard: mainnet.base.org answers it with -32011 "request limit
// reached" while plain eth_call / receipt / block reads on the
// same endpoint still succeed — so the sync's original
// single-endpoint scan silently starved in production (every run
// errored, the error was swallowed by design, and the watermark
// never moved). fetchPotContributionLogs therefore walks a list
// of public endpoints until one answers, and remembers the last
// endpoint that did so steady state costs one call per chunk.
// Most free endpoints also cap the getLogs block range (50–100
// blocks) far below the sync's 2,000-block chunks, so when every
// endpoint refuses a range the fetcher splits it in half and
// retries, down to a floor: a chunk still counts as scanned only
// when every sub-range has been answered by some endpoint, and
// any unanswered remainder aborts the fetch — and with it the
// sync run — with the watermark unmoved.
// Endpoint list verified live on Dec 22, 2026 against Ben's real
// Contributed event: tenderly and publicnode served the full
// 2,000-block chunk; drpc (≤100-block ranges), 1rpc and nodies
// (≤50) answered smaller ranges and stay reachable through
// splitting. Dropped after testing: llamarpc (dead), meowrpc
// (no eth_getLogs), blastapi (10-block cap), blockpi / zan /
// onfinality (API key or origin auth required).
const POT_LOG_RPC_URLS = [
  "https://mainnet.base.org",
  "https://base.gateway.tenderly.co",
  "https://base-rpc.publicnode.com",
  "https://base.drpc.org",
  "https://1rpc.io/base",
  "https://base-pokt.nodies.app",
];
const POT_LOG_MIN_RANGE_BLOCKS = 50;
const POT_LOG_MAX_CALLS = 24;
const POT_LOG_TIMEOUT_MS = 6000;
let potLogRpcPreferred = 0;

type PotLog = Record<string, unknown>;

// One rotation pass over the endpoint list for a single range,
// starting at the last endpoint that answered. Resolves the logs
// array, or null when every endpoint refused or errored (rate
// limit, range cap, transport failure, or a non-array result —
// an empty-but-successful answer IS an array and counts).
async function tryPotLogsOnce(
  contractAddress: string,
  fromBlock: number,
  toBlock: number,
  budget: { calls: number },
): Promise<PotLog[] | null> {
  for (let i = 0; i < POT_LOG_RPC_URLS.length; i += 1) {
    if (budget.calls <= 0) return null;
    budget.calls -= 1;
    const idx = (potLogRpcPreferred + i) % POT_LOG_RPC_URLS.length;
    try {
      const result = await baseRpcTo(
        POT_LOG_RPC_URLS[idx] as string,
        "eth_getLogs",
        [
          {
            address: contractAddress,
            fromBlock: `0x${fromBlock.toString(16)}`,
            toBlock: `0x${toBlock.toString(16)}`,
            topics: [POT_CONTRIBUTED_EVENT_TOPIC],
          },
        ],
        POT_LOG_TIMEOUT_MS,
      );
      if (Array.isArray(result)) {
        potLogRpcPreferred = idx;
        return result as PotLog[];
      }
    } catch {
      // Refused or unreachable — try the next endpoint.
    }
  }
  return null;
}

async function fetchPotLogsRange(
  contractAddress: string,
  fromBlock: number,
  toBlock: number,
  budget: { calls: number },
): Promise<PotLog[]> {
  const direct = await tryPotLogsOnce(contractAddress, fromBlock, toBlock, budget);
  if (direct) return direct;
  const span = toBlock - fromBlock;
  if (span <= POT_LOG_MIN_RANGE_BLOCKS || budget.calls <= 0) {
    throw new Error("No public Base endpoint would serve the pot log scan.");
  }
  const mid = fromBlock + Math.floor(span / 2);
  const left = await fetchPotLogsRange(contractAddress, fromBlock, mid, budget);
  const right = await fetchPotLogsRange(contractAddress, mid + 1, toBlock, budget);
  return [...left, ...right];
}

// Every Contributed log for one sync chunk, from whichever
// public endpoint (or endpoints, after splitting) would answer.
// Throws when any part of the range went unanswered — the
// caller treats that as "chunk not scanned".
async function fetchPotContributionLogs(
  contractAddress: string,
  fromBlock: number,
  toBlock: number,
): Promise<PotLog[]> {
  return fetchPotLogsRange(contractAddress, fromBlock, toBlock, {
    calls: POT_LOG_MAX_CALLS,
  });
}

type PotDb = ReturnType<Ctx["db"]>;

// USDC amounts from the chain arrive as integer base units (6
// decimals). Stored contribution amounts use the same plain
// decimal strings recordPotContribution accepts ("10", "10.5").
function formatUsdcBaseUnits(raw: bigint): string {
  const whole = raw / 1_000_000n;
  const frac = raw % 1_000_000n;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole.toString()}.${fracStr}`;
}

// "0x222f…3969" — the display identity for a contributor whose
// wallet no known Farcaster account has verified.
function shortAddress(addressLower: string): string {
  return `${addressLower.slice(0, 6)}…${addressLower.slice(-4)}`;
}

async function writePotChainWatermark(db: PotDb, block: number): Promise<void> {
  await db
    .insert(schema.potSettings)
    .values({ key: POT_CHAIN_SYNC_BLOCK_KEY, value: String(block) })
    .onConflictDoUpdate({
      target: schema.potSettings.key,
      set: { value: String(block) },
    });
}

// The block timestamp (unix seconds) for a log's block, cached
// per sync run — contributions are rare, so this is a call or
// two, never one per log.
async function baseBlockTimestampSec(
  blockNumber: number,
  cache: Map<number, number>,
): Promise<number | null> {
  const cached = cache.get(blockNumber);
  if (cached !== undefined) return cached;
  const block = (await baseRpc("eth_getBlockByNumber", [
    `0x${blockNumber.toString(16)}`,
    false,
  ])) as { timestamp?: unknown } | null;
  const ts =
    block && typeof block.timestamp === "string"
      ? Number.parseInt(block.timestamp, 16)
      : NaN;
  if (!Number.isInteger(ts) || ts <= 0) return null;
  cache.set(blockNumber, ts);
  return ts;
}

// Address → Farcaster profile, built from the verified Ethereum
// addresses of the fids this board already knows (the pot owner
// first, then everyone who has given or received a credit) — the
// same Warpcast extras.ethWallets data that powers the tip form's
// wallet auto-link, walked in reverse. Cached in-process: the
// checked-fid set means each known fid is looked up at most once
// per TTL window, however many contributions arrive.
type PotAddressBook = {
  builtAt: number;
  byAddress: Map<string, FarcasterProfile>;
  checkedFids: Set<number>;
};
let potAddressBook: PotAddressBook | null = null;

async function resolvePotContributor(
  addressLower: string,
  candidateFids: number[],
): Promise<FarcasterProfile | null> {
  if (
    !potAddressBook ||
    Date.now() - potAddressBook.builtAt > POT_ADDRESS_BOOK_TTL_MS
  ) {
    potAddressBook = {
      builtAt: Date.now(),
      byAddress: new Map(),
      checkedFids: new Set(),
    };
  }
  const book = potAddressBook;
  const known = book.byAddress.get(addressLower);
  if (known) return known;
  let lookups = 0;
  for (const fid of candidateFids) {
    if (book.checkedFids.has(fid)) continue;
    if (lookups >= POT_SYNC_MAX_PROFILE_LOOKUPS) break;
    book.checkedFids.add(fid);
    lookups += 1;
    const profile = await resolveProfile(fid);
    if (!profile) continue;
    for (const addr of profile.verifiedEthAddresses) {
      book.byAddress.set(addr.toLowerCase(), profile);
    }
    const hit = book.byAddress.get(addressLower);
    if (hit) return hit;
  }
  return null;
}

// One reconciliation pass. Returns true when it inserted at least
// one row (the caller re-reads the credits table so the response
// it is building already includes them). Throws on RPC/store
// errors — the wrapper below swallows them.
async function runPotChainSync(
  db: PotDb,
  contractAddress: string,
  rows: CreditRow[],
): Promise<boolean> {
  // Watermark: the last fully scanned block. On the first run it
  // starts just before the contract's deployment block — read
  // back from the stored deployment transaction's receipt when
  // possible, else the known deployment block constant.
  const [wmRow] = await db
    .select()
    .from(schema.potSettings)
    .where(eq(schema.potSettings.key, POT_CHAIN_SYNC_BLOCK_KEY));
  let watermark = wmRow ? Number.parseInt(wmRow.value, 10) : NaN;
  if (!Number.isInteger(watermark) || watermark < 0) {
    let startBlock = POT_CONTRACT_DEPLOY_BLOCK;
    const [txRow] = await db
      .select()
      .from(schema.potSettings)
      .where(eq(schema.potSettings.key, POT_CONTRACT_TX_HASH_KEY));
    if (txRow) {
      try {
        const receipt = (await baseRpc("eth_getTransactionReceipt", [
          txRow.value,
        ])) as { blockNumber?: unknown } | null;
        const bn =
          receipt && typeof receipt.blockNumber === "string"
            ? Number.parseInt(receipt.blockNumber, 16)
            : NaN;
        if (Number.isInteger(bn) && bn > 0) startBlock = bn;
      } catch {
        // Keep the constant fallback.
      }
    }
    watermark = startBlock - 1;
  }

  const headHex = (await baseRpc("eth_blockNumber", [])) as string | null;
  const head = typeof headHex === "string" ? Number.parseInt(headHex, 16) : NaN;
  if (!Number.isInteger(head)) return false;
  const target = head - POT_SYNC_CONFIRMATIONS;
  if (target <= watermark) {
    // Nothing to scan — but pin a first-run watermark so the
    // start block is stored even before any chunk is scanned.
    if (!wmRow) await writePotChainWatermark(db, watermark);
    return false;
  }

  // Only escrow-era weeks are synced: the contract itself was
  // deployed after the escrow start, so this is defence in depth.
  const escrowWeekIdSec = Math.floor(WEEKLY_KINDNESS_POT_ESCROW_START_MS / 1000);
  const knownTx = new Set<string>();
  for (const row of rows) {
    if (row.txHash) knownTx.add(row.txHash.toLowerCase());
  }
  // Candidate fids for contributor resolution: the pot owner
  // first, then everyone the board already knows.
  const candidateFids: number[] = [POT_OWNER_FID];
  const seenFids = new Set<number>(candidateFids);
  for (const row of rows) {
    for (const fid of [row.giverFid, row.recipientFid]) {
      if (fid !== null && fid > 0 && !seenFids.has(fid)) {
        seenFids.add(fid);
        candidateFids.push(fid);
      }
    }
  }

  const blockTsCache = new Map<number, number>();
  let insertedAny = false;
  let cursor = watermark;
  let chunks = 0;
  while (cursor < target && chunks < POT_SYNC_MAX_CHUNKS) {
    const chunkEnd = Math.min(cursor + POT_SYNC_CHUNK_BLOCKS, target);
    const logs = await fetchPotContributionLogs(
      contractAddress,
      cursor + 1,
      chunkEnd,
    );
    for (const log of logs) {
      if (log.removed === true) continue;
      const topics = Array.isArray(log.topics) ? log.topics : [];
      const weekTopic = topics[1];
      const fromTopic = topics[2];
      const txHashRaw = log.transactionHash;
      const blockHex = log.blockNumber;
      if (
        typeof weekTopic !== "string" ||
        typeof fromTopic !== "string" ||
        typeof txHashRaw !== "string" ||
        typeof blockHex !== "string"
      ) {
        continue;
      }
      let weekId = 0;
      let amountRaw = 0n;
      try {
        weekId = Number(BigInt(weekTopic));
        amountRaw = BigInt(typeof log.data === "string" ? log.data : "0x0");
      } catch {
        continue;
      }
      const fromAddress = `0x${fromTopic.slice(-40)}`.toLowerCase();
      const txHash = txHashRaw.toLowerCase();
      if (!Number.isInteger(weekId) || weekId < escrowWeekIdSec) continue;
      if (!ETH_ADDRESS_PATTERN.test(fromAddress) || amountRaw <= 0n) continue;
      if (!/^0x[0-9a-f]{64}$/.test(txHash) || knownTx.has(txHash)) continue;
      const blockNumber = Number.parseInt(blockHex, 16);
      if (!Number.isInteger(blockNumber)) continue;
      // The row's createdAt is the contribution's block time.
      // Some RPCs stamp logs directly; otherwise fetch the block.
      // If neither works, stop BEFORE the watermark can pass this
      // log — a later run retries with the date intact.
      let tsSec = await baseBlockTimestampSec(blockNumber, blockTsCache);
      if (tsSec === null && typeof log.blockTimestamp === "string") {
        const parsed = Number.parseInt(log.blockTimestamp, 16);
        if (Number.isInteger(parsed) && parsed > 0) tsSec = parsed;
      }
      if (tsSec === null) return insertedAny;
      const profile = await resolvePotContributor(fromAddress, candidateFids);
      const displayName = profile?.displayName ?? shortAddress(fromAddress);
      try {
        await db.insert(schema.credits).values({
          kind: "pot",
          giverFid: profile?.fid ?? null,
          giverUsername: profile?.username ?? null,
          giverDisplayName: displayName,
          giverPfpUrl: profile?.pfpUrl ?? null,
          giverVerified: profile !== null,
          // Same self-snapshot recordPotContribution writes: a
          // contribution is to the pot, not to a person, and
          // getBoard excludes kind "pot" rows from every person
          // aggregate. An unresolved contributor files under fid
          // 0 with the shortened address as the display name.
          recipientFid: profile?.fid ?? 0,
          recipientUsername: profile?.username ?? null,
          recipientDisplayName: displayName,
          recipientPfpUrl: profile?.pfpUrl ?? null,
          category: "pot",
          note: "",
          txHash,
          tipToken: "USDC",
          tipAmount: formatUsdcBaseUnits(amountRaw),
          potWeekId: weekId,
          createdAt: new Date(tsSec * 1000),
        });
      } catch (err) {
        // The unique tx-hash index is the cross-instance guard:
        // a contribution another instance recorded first (via
        // this sync or recordPotContribution) is already present
        // and counts as synced. Any other insert failure aborts
        // the run before the watermark can pass the row.
        if (!/unique/i.test(err instanceof Error ? err.message : String(err))) {
          return insertedAny;
        }
      }
      knownTx.add(txHash);
      insertedAny = true;
    }
    cursor = chunkEnd;
    chunks += 1;
    await writePotChainWatermark(db, cursor);
  }
  return insertedAny;
}

let potSyncInFlight: Promise<boolean> | null = null;
let potSyncLastStartedAt = 0;

// The getBoard-facing entry: at most one run per throttle window
// per process, concurrent callers share the in-flight run, and no
// failure ever reaches the board. Resolves true when the run
// inserted rows.
function syncPotContributionsFromChain(
  db: PotDb,
  contractAddress: string | null,
  rows: CreditRow[],
): Promise<boolean> {
  if (!contractAddress) return Promise.resolve(false);
  if (potSyncInFlight) return potSyncInFlight;
  if (Date.now() - potSyncLastStartedAt < POT_SYNC_THROTTLE_MS) {
    return Promise.resolve(false);
  }
  potSyncLastStartedAt = Date.now();
  potSyncInFlight = runPotChainSync(db, contractAddress, rows)
    .catch(() => false)
    .finally(() => {
      potSyncInFlight = null;
    });
  return potSyncInFlight;
}
const DUPLICATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_PER_HOUR = 20;
const PAIR_LIMIT_PER_DAY = 5;

// ---------- identity ----------

const HANDLE_PATTERN = /^[A-Za-z0-9._-]+$/;

// What a write carries to prove who is calling: a Farcaster Quick Auth
// JWT from the mini app SDK, and nothing else. There is deliberately no
// fid / username / displayName field for the giver: those are derived
// server-side from the verified token.
const authShape = z.object({
  token: z.string().trim().min(1).max(4096),
});

type CallerIdentity = {
  fid: number;
  username: string | null;
  displayName: string | null;
  pfpUrl: string | null;
  // The giver's own verified Ethereum addresses, from the same
  // profile lookup — used to block a tip sent to the giver's own
  // wallet even when the address was auto-filled or pasted.
  verifiedEthAddresses: string[];
};

// ----- Quick Auth verification (same pattern as NS Reviews / NS Predictions) --
// The token is a JWT issued by https://auth.farcaster.xyz, signed RS256.
// We fetch Farcaster's JWKS (cached for an hour; a kid miss forces one
// refetch for key rotation), check alg / iss / aud / exp, verify the
// signature with WebCrypto, and return the fid from the `sub` claim.

const QA_ISSUER = "https://auth.farcaster.xyz";
const QA_JWKS_URL = `${QA_ISSUER}/.well-known/jwks.json`;
// Quick Auth tokens are scoped to the app domain in the `aud` claim.
// Production pins the audience to ns-kindness-credits.vercel.app: a
// token minted for any other domain is rejected, even when its issuer,
// expiry, and signature are otherwise valid.
const QA_AUDIENCE = "ns-kindness-credits.vercel.app";
type Jwk = { kid?: string; kty: string; n?: string; e?: string };
let jwksCache: { keys: Jwk[]; fetchedAt: number } | null = null;
const JWKS_TTL_MS = 60 * 60 * 1000;

async function fetchJwks(force: boolean): Promise<Jwk[] | null> {
  if (!force && jwksCache && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS) {
    return jwksCache.keys;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(QA_JWKS_URL, { signal: ctrl.signal });
    if (!res.ok) return jwksCache?.keys ?? null;
    const data = (await res.json()) as { keys?: Jwk[] };
    if (Array.isArray(data.keys) && data.keys.length > 0) {
      jwksCache = { keys: data.keys, fetchedAt: Date.now() };
      return jwksCache.keys;
    }
    return jwksCache?.keys ?? null;
  } catch {
    return jwksCache?.keys ?? null;
  } finally {
    clearTimeout(timer);
  }
}

function b64urlBytes(part: string): Uint8Array {
  const bin = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function b64urlJson(part: string): Record<string, unknown> | null {
  try {
    const text = new TextDecoder().decode(b64urlBytes(part));
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// Returns the verified fid from a Quick Auth token, or null when the token
// is malformed, expired, wrong-issuer, or badly signed.
async function verifyQuickAuthToken(token: string): Promise<number | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = b64urlJson(headerPart);
  const payload = b64urlJson(payloadPart);
  if (!header || !payload) return null;
  if (header.alg !== "RS256") return null;
  if (payload.iss !== QA_ISSUER) return null;
  if (payload.aud !== QA_AUDIENCE) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
  if (typeof payload.iat === "number" && payload.iat > nowSec + 300) return null;
  const fid = Number(payload.sub);
  if (!Number.isInteger(fid) || fid <= 0) return null;

  let keys = await fetchJwks(false);
  if (!keys) return null;
  const kid = typeof header.kid === "string" ? header.kid : null;
  let jwk = keys.find((k) => !kid || k.kid === kid);
  if (!jwk && kid) {
    keys = await fetchJwks(true);
    if (!keys) return null;
    jwk = keys.find((k) => k.kid === kid);
  }
  if (!jwk && !kid && keys.length === 1) jwk = keys[0];
  if (!jwk || jwk.kty !== "RSA" || !jwk.n || !jwk.e) return null;

  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      b64urlBytes(signaturePart),
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
    return ok ? fid : null;
  } catch {
    return null;
  }
}

type FarcasterProfile = {
  fid: number;
  username: string | null;
  displayName: string | null;
  pfpUrl: string | null;
  // Ethereum addresses this account has verified on Farcaster
  // (Warpcast `extras.ethWallets`), in the order Warpcast reports
  // them — the first entry is the one the tip form pre-fills. Empty
  // when the account has no verified Ethereum wallet.
  verifiedEthAddresses: string[];
};

const ETH_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

// Keeps only well-formed Ethereum addresses from a Warpcast payload,
// de-duplicated case-insensitively, order preserved.
function sanitizeEthAddresses(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !ETH_ADDRESS_PATTERN.test(value)) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= 10) break;
  }
  return out;
}

// Resolves the public profile for a fid from Warpcast's public
// user-by-fid endpoint. Returns null only when the account doesn't
// exist (404); on a network failure returns a fid-only profile so a
// verified write never hangs or dies on the lookup (the row is
// labelled "Farcaster member #<fid>" until a later write resolves
// the name).
async function resolveProfile(fid: number): Promise<FarcasterProfile | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(`https://api.warpcast.com/v2/user-by-fid?fid=${fid}`, {
      headers: { accept: "application/json" },
      signal: ctrl.signal,
    });
    if (res.status === 404) return null;
    if (!res.ok)
      return { fid, username: null, displayName: null, pfpUrl: null, verifiedEthAddresses: [] };
    const data = (await res.json()) as {
      result?: {
        user?: {
          username?: unknown;
          displayName?: unknown;
          pfp?: { url?: unknown };
        };
        extras?: { ethWallets?: unknown };
      };
    };
    const user = data.result?.user;
    if (!user) return null;
    const username =
      typeof user.username === "string" && HANDLE_PATTERN.test(user.username) ? user.username : null;
    const displayName =
      typeof user.displayName === "string" && user.displayName.trim()
        ? user.displayName.trim().slice(0, 80)
        : null;
    const pfpUrl =
      typeof user.pfp?.url === "string" && user.pfp.url.startsWith("https://")
        ? user.pfp.url.slice(0, 500)
        : null;
    const verifiedEthAddresses = sanitizeEthAddresses(data.result?.extras?.ethWallets);
    return { fid, username, displayName, pfpUrl, verifiedEthAddresses };
  } catch {
    return { fid, username: null, displayName: null, pfpUrl: null, verifiedEthAddresses: [] };
  } finally {
    clearTimeout(timer);
  }
}

// Turns a write's auth payload into a caller identity. The token is the
// only way in: a token that fails verification is a hard rejection.
async function resolveCaller(auth: z.infer<typeof authShape>): Promise<CallerIdentity> {
  const fid = await verifyQuickAuthToken(auth.token);
  if (fid === null) {
    throw new Error(
      "That Farcaster sign-in couldn't be verified. Reopen the app inside Farcaster and try again.",
    );
  }
  const profile = await resolveProfile(fid);
  return {
    fid,
    username: profile?.username ?? null,
    displayName: profile?.displayName ?? null,
    pfpUrl: profile?.pfpUrl ?? null,
    verifiedEthAddresses: profile?.verifiedEthAddresses ?? [],
  };
}

// ---------- pot purple-flag eligibility ----------
//
// The cache lives in pot_settings under POT_NS_FLAG_CACHE_KEY as
// one JSON object: { [fid]: { flagged, checkedAt } }. An entry
// counts as resolved whenever its `flagged` is a real boolean —
// even a stale one: a failed refresh keeps the last known status
// (see resolvePotNsFlags below).

type NsFlagEntry = { flagged: boolean; checkedAt: number };
type NsFlagCache = Map<number, NsFlagEntry>;

// The cached flag status for a fid, or null when no status has
// been resolved yet (a null fid — a legacy row with no giver fid —
// likewise has no status and stays eligible, fail-open).
function potNsFlagCacheEntry(cache: NsFlagCache, fid: number | null): NsFlagEntry | null {
  if (fid === null) return null;
  return cache.get(fid) ?? null;
}

async function readNsFlagCache(db: PotDb): Promise<NsFlagCache> {
  const cache: NsFlagCache = new Map();
  const [row] = await db
    .select()
    .from(schema.potSettings)
    .where(eq(schema.potSettings.key, POT_NS_FLAG_CACHE_KEY));
  if (!row) return cache;
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        const fid = Number(key);
        if (!Number.isInteger(fid) || fid <= 0) continue;
        if (!value || typeof value !== "object") continue;
        const entry = value as { flagged?: unknown; checkedAt?: unknown };
        if (typeof entry.flagged !== "boolean" || typeof entry.checkedAt !== "number") {
          continue;
        }
        cache.set(fid, { flagged: entry.flagged, checkedAt: entry.checkedAt });
      }
    }
  } catch {
    // A malformed stored value reads as an empty cache — every
    // status is simply re-resolved on this read.
  }
  return cache;
}

async function writeNsFlagCache(db: PotDb, cache: NsFlagCache): Promise<void> {
  const obj: Record<string, NsFlagEntry> = {};
  for (const [fid, entry] of cache) obj[String(fid)] = entry;
  const value = JSON.stringify(obj);
  await db
    .insert(schema.potSettings)
    .values({ key: POT_NS_FLAG_CACHE_KEY, value })
    .onConflictDoUpdate({
      target: schema.potSettings.key,
      set: { value },
    });
}

// The fids actually in contention for a flag-filtered pot week:
// every recipient with at least one received credit inside the
// current week's window, plus the previous week's window when
// that week is a flag-filtered escrow week (its leaders drive the
// finalize list) — and, for those same in-week credits to those
// recipients, every GIVER fid, because a credit counts toward the
// pot only when its giver is flagged too. Weeks before the rule
// starts contribute nobody, so week 1 never triggers a lookup.
function potNsFlagCandidateFids(rows: CreditRow[]): number[] {
  const now = Date.now();
  if (now < WEEKLY_KINDNESS_POT_START_MS) return [];
  const potWeek = calendarWeekRange(now);
  const weeks: { startMs: number; endMs: number }[] = [];
  if (Math.floor(potWeek.startMs / 1000) >= POT_NS_FLAG_RULE_START_WEEK_ID) {
    weeks.push({
      startMs: Math.max(potWeek.startMs, WEEKLY_KINDNESS_POT_START_MS),
      endMs: potWeek.endMs,
    });
  }
  const prevPotWeek = calendarWeekRange(potWeek.startMs - 1);
  if (
    prevPotWeek.startMs >= WEEKLY_KINDNESS_POT_ESCROW_START_MS &&
    Math.floor(prevPotWeek.startMs / 1000) >= POT_NS_FLAG_RULE_START_WEEK_ID
  ) {
    weeks.push({
      startMs: Math.max(prevPotWeek.startMs, WEEKLY_KINDNESS_POT_START_MS),
      endMs: prevPotWeek.endMs,
    });
  }
  if (weeks.length === 0) return [];
  const fids = new Set<number>();
  for (const row of rows) {
    if (row.kind === "pot") continue;
    if (!Number.isInteger(row.recipientFid) || row.recipientFid <= 0) continue;
    const ts = row.createdAt.getTime();
    const inWindow = weeks.some((week) => ts >= week.startMs && ts <= week.endMs);
    if (!inWindow) continue;
    fids.add(row.recipientFid);
    if (row.giverFid !== null && Number.isInteger(row.giverFid) && row.giverFid > 0) {
      fids.add(row.giverFid);
    }
  }
  return [...fids].sort((a, b) => a - b);
}

// One flag lookup against Warpcast's public user-by-fid endpoint:
// true when the profile carries networkSchool === true, false when
// the account resolves without the flag, and null when the lookup
// itself failed (network error, timeout, non-OK or malformed
// response) — null is never stored, so the fid keeps its last known
// status, or stays eligible when it has none, and is retried on a
// later read.
async function fetchNetworkSchoolFlag(fid: number): Promise<boolean | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), POT_NS_FLAG_LOOKUP_TIMEOUT_MS);
  try {
    const res = await fetch(`https://api.warpcast.com/v2/user-by-fid?fid=${fid}`, {
      headers: { accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: { user?: { profile?: { networkSchool?: unknown } } };
    };
    const user = data.result?.user;
    if (!user || typeof user !== "object") return null;
    return user.profile?.networkSchool === true;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Resolves flag statuses for a list of fids with bounded
// concurrency. Only successful lookups land in the returned map.
async function lookupNetworkSchoolFlags(fids: number[]): Promise<Map<number, boolean>> {
  const resolved = new Map<number, boolean>();
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < fids.length) {
      const fid = fids[nextIndex]!;
      nextIndex += 1;
      const flagged = await fetchNetworkSchoolFlag(fid);
      if (flagged !== null) resolved.set(fid, flagged);
    }
  };
  const workerCount = Math.min(POT_NS_FLAG_LOOKUP_CONCURRENCY, fids.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return resolved;
}

// Fills the flag cache for the pot contenders (recipients AND
// givers — see potNsFlagCandidateFids) whose cached status is
// missing or older than the TTL, and persists the fresh results
// to pot_settings. The cache is re-read just before the write and
// an entry stamped at or after this run's checkedAt always wins,
// so a concurrent board read's fresher status is never clobbered
// by this run's older one. Nothing here may fail the board: any
// error leaves the last known statuses in place (freshly resolved
// ones are still applied to the in-memory cache for this read) and
// the next read retries. Returns the cache the board is built
// from.
async function resolvePotNsFlags(db: PotDb, rows: CreditRow[]): Promise<NsFlagCache> {
  let cache: NsFlagCache = new Map();
  try {
    cache = await readNsFlagCache(db);
  } catch {
    return cache;
  }
  try {
    const candidateFids = potNsFlagCandidateFids(rows);
    if (candidateFids.length === 0) return cache;
    const now = Date.now();
    const staleFids = candidateFids.filter((fid) => {
      const entry = cache.get(fid);
      return !(entry && now - entry.checkedAt < POT_NS_FLAG_CACHE_TTL_MS);
    });
    if (staleFids.length === 0) return cache;
    let resolved: Map<number, boolean> | null = null;
    try {
      resolved = await lookupNetworkSchoolFlags(staleFids);
    } catch {
      resolved = null;
    }
    if (!resolved || resolved.size === 0) return cache;
    const checkedAt = Date.now();
    // Merge the freshest stored entries first, then apply this
    // run's results wherever they are not older than what's
    // stored.
    try {
      const fresh = await readNsFlagCache(db);
      for (const [fid, entry] of fresh) {
        const current = cache.get(fid);
        if (!current || entry.checkedAt > current.checkedAt) cache.set(fid, entry);
      }
    } catch {
      // Keep the cache as loaded; the merge is best-effort.
    }
    let changed = false;
    for (const [fid, flagged] of resolved) {
      const stored = cache.get(fid);
      if (stored && stored.checkedAt >= checkedAt) continue;
      cache.set(fid, { flagged, checkedAt });
      changed = true;
    }
    if (changed) {
      try {
        await writeNsFlagCache(db, cache);
      } catch {
        // The in-memory cache still serves this read; the next
        // read retries the persist.
      }
    }
  } catch {
    // Never fail the board over flag resolution.
  }
  return cache;
}

// ---------- board computation ----------

type CreditRow = typeof schema.credits.$inferSelect;

function giverKey(row: CreditRow): string {
  // Every writable row carries a verified giver fid. The legacy branch
  // only aggregates rows written before the production hardening (none
  // exist on the production board, which starts empty).
  return row.giverFid !== null
    ? `fid:${row.giverFid}`
    : `legacy:${(row.giverUsername ?? "").toLowerCase()}`;
}

// The reasons stored on a credit row: the JSON list in `categories`
// for multi-reason credits, or null for rows stored before
// multi-select existed (their single `category` is the whole story).
function parseStoredCategories(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const list = parsed.filter((c): c is string => typeof c === "string");
      if (list.length > 0) return list;
    }
  } catch {
    // A malformed stored value reads as "no list" — the row's
    // single category still renders exactly as before.
  }
  return null;
}

const creditShape = z.object({
  id: z.number(),
  kind: z.enum(["credit", "tip", "pot"]),
  giverFid: z.number().nullable(),
  giverUsername: z.string().nullable(),
  giverDisplayName: z.string().nullable(),
  giverPfpUrl: z.string().nullable(),
  giverVerified: z.boolean(),
  recipientFid: z.number(),
  recipientUsername: z.string().nullable(),
  recipientDisplayName: z.string().nullable(),
  recipientPfpUrl: z.string().nullable(),
  category: z.string(),
  categories: z.array(z.string()).nullable(),
  note: z.string(),
  txHash: z.string().nullable(),
  tipToken: z.string().nullable(),
  tipAmount: z.string().nullable(),
  tipAddress: z.string().nullable(),
  createdAt: z.string(),
});

const personShape = z.object({
  key: z.string(),
  fid: z.number().nullable(),
  username: z.string().nullable(),
  displayName: z.string().nullable(),
  pfpUrl: z.string().nullable(),
  verified: z.boolean(),
  received: z.number(),
  given: z.number(),
  receivedThisWeek: z.number(),
  givenThisWeek: z.number(),
  score: z.number(),
  // Real money this person has tipped through the app, per asset, as
  // exact decimal strings ("0" when they have never tipped that
  // asset). Summed from the recorded tip rows — never converted.
  tippedEth: z.string(),
  tippedUsdc: z.string(),
});

// One Weekly Kindness Pot leader: a person, how many credits they
// received inside the pot week, the prize that rank pays from the
// Ben-funded 10 USDC (the client recomputes prizes from the live
// on-chain pot total in escrow mode), and when they received their
// first credit of the week (the tie-breaker).
const potLeaderShape = z.object({
  key: z.string(),
  fid: z.number().nullable(),
  username: z.string().nullable(),
  displayName: z.string().nullable(),
  pfpUrl: z.string().nullable(),
  receivedCount: z.number(),
  prizeUsdc: z.number(),
  earliestReceivedAt: z.string(),
});

// One member-suggested reason category (see suggestCategory). The
// suggester's identity is a server-resolved snapshot from their
// verified Quick Auth token, like a credit's giver columns.
const categorySuggestionShape = z.object({
  id: z.string(),
  fid: z.number(),
  username: z.string().nullable(),
  displayName: z.string().nullable(),
  text: z.string(),
  createdAt: z.string(),
});

const boardResponse = z.object({
  credits: z.array(creditShape),
  // Member-suggested reason categories, newest first. OWNER-ONLY:
  // getBoard includes this field only when the caller's verified
  // Quick Auth token belongs to the app owner (fid 3354673); every
  // other caller — signed in or not — never receives the list.
  categorySuggestions: z.array(categorySuggestionShape).optional(),
  standings: z.array(personShape),
  mostThankedThisWeek: z.array(
    z.object({
      key: z.string(),
      fid: z.number().nullable(),
      username: z.string().nullable(),
      displayName: z.string().nullable(),
      pfpUrl: z.string().nullable(),
      count: z.number(),
    }),
  ),
  totalCredits: z.number(),
  // Community "kindness paid": the real money tipped through the app,
  // summed per asset from the recorded tip rows. Amounts stay as exact
  // decimal strings in their own asset — ETH and USDC are never merged
  // or converted to a USD figure. tipCount counts tip credits only.
  kindnessPaid: z.object({
    tipCount: z.number(),
    ethTotal: z.string(),
    usdcTotal: z.string(),
  }),
  // Weekly Kindness Pot: ranked by credits RECEIVED in the current
  // calendar week — Monday 00:00 through Sunday 23:59, Asia/Almaty —
  // never by giving and never by total score. (mostThankedThisWeek
  // above keeps its own trailing-7-day window; the two windows are
  // deliberately different.) Tip credits received count the same as
  // regular credits received (both are rows in the credits table).
  // Ties are ordered by who received their credits earliest in the
  // week (earliestReceivedAt ascending). weekStart / weekEnd are the
  // week's boundary instants and weekLabel its short date range
  // (e.g. "Dec 14–20") for the card. Before
  // WEEKLY_KINDNESS_POT_START_MS (Monday, Dec 21, 2026, 00:00
  // Asia/Almaty) hasStarted is false, startsAt / startLabel name
  // that start, weekStart / weekEnd / weekLabel describe the first
  // pot week (Dec 21–27), and leaders is always empty — no leaders
  // and no prizes yet, and no credit received before the start
  // ever counts toward the pot.
  // Escrow fields (from week 1): weekId is the current pot week's
  // Monday 00:00 Asia/Almaty as a unix timestamp in SECONDS — the
  // KindnessPot contract's weekId for this week. contributions are
  // the recorded on-chain contributions to THIS week's bucket (kind
  // "pot" rows), newest first; they never count as credits.
  // escrowStartsAt is the escrow gate instant (Monday, Dec 21, 2026,
  // 00:00 Asia/Almaty). lastWeek describes the previous calendar
  // week once it was an escrow week (its start on/after the escrow
  // start): its top 3 by the same ranking, and its finalization
  // record when the owner has finalized it on-chain — null before
  // the first escrow week has ended. contractAddress is the
  // KindnessPot escrow contract's address once the owner has
  // deployed it and setPotContractAddress has verified and stored
  // it — null until then (the client's build-time constant remains
  // an override when set).
  kindnessPot: z.object({
    contractAddress: z.string().nullable(),
    totalUsdc: z.number(),
    prizesUsdc: z.array(z.number()),
    weekStart: z.string(),
    weekEnd: z.string(),
    weekLabel: z.string(),
    weekId: z.number(),
    hasStarted: z.boolean(),
    startsAt: z.string(),
    startLabel: z.string(),
    escrowStartsAt: z.string(),
    leaders: z.array(potLeaderShape),
    contributions: z.array(
      z.object({
        id: z.number(),
        fid: z.number(),
        username: z.string().nullable(),
        displayName: z.string().nullable(),
        pfpUrl: z.string().nullable(),
        amountUsdc: z.string(),
        txHash: z.string().nullable(),
        createdAt: z.string(),
      }),
    ),
    lastWeek: z
      .object({
        weekStart: z.string(),
        weekEnd: z.string(),
        weekLabel: z.string(),
        weekId: z.number(),
        leaders: z.array(potLeaderShape),
        finalized: z
          .object({
            txHash: z.string(),
            finalizedAt: z.string(),
            winners: z.array(
              z.object({
                fid: z.number(),
                username: z.string().nullable(),
                address: z.string(),
                amountUsdc: z.string(),
              }),
            ),
          })
          .nullable(),
      })
      .nullable(),
  }),
});

type Person = z.infer<typeof personShape>;

function personFrom(
  map: Map<string, Person>,
  key: string,
  seed: Omit<
    Person,
    "received" | "given" | "receivedThisWeek" | "givenThisWeek" | "score" | "tippedEth" | "tippedUsdc"
  >,
): Person {
  const existing = map.get(key);
  if (existing) {
    // Keep the freshest non-null profile snapshot for the person.
    if (seed.displayName) existing.displayName = seed.displayName;
    if (seed.username) existing.username = seed.username;
    if (seed.pfpUrl) existing.pfpUrl = seed.pfpUrl;
    if (seed.fid !== null) existing.fid = seed.fid;
    existing.verified = existing.verified || seed.verified;
    return existing;
  }
  const person: Person = {
    ...seed,
    received: 0,
    given: 0,
    receivedThisWeek: 0,
    givenThisWeek: 0,
    score: 1000,
    tippedEth: "0",
    tippedUsdc: "0",
  };
  map.set(key, person);
  return person;
}

// ---------- tip totals (exact decimal arithmetic) ----------
//
// Tip amounts are stored as decimal strings ("5", "0.005"). Summing
// them with floats would produce dust (0.1 + 0.2 ≠ 0.3), so totals are
// accumulated as BigInt units at 10^-18 scale — finer than either
// asset's on-chain precision (ETH 18, USDC 6) — and formatted back to
// a plain decimal string with trailing zeros trimmed. A malformed
// stored amount contributes nothing (recordTip's request schema only
// accepts ^\d+(\.\d+)?$, so this is defence in depth).

const TIP_SCALE = 10n ** 18n;

function addTipAmount(totalUnits: bigint, amount: string): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!match) return totalUnits;
  const whole = BigInt(match[1] ?? "0");
  const fracDigits = (match[2] ?? "").slice(0, 18).padEnd(18, "0");
  return totalUnits + whole * TIP_SCALE + BigInt(fracDigits);
}

function formatTipUnits(units: bigint): string {
  const whole = units / TIP_SCALE;
  const frac = units % TIP_SCALE;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(18, "0").replace(/0+$/, "");
  return `${whole.toString()}.${fracStr}`;
}

// ---------- user search (recipient picker) ----------

const searchCache = new Map<string, { at: number; users: FarcasterProfile[] }>();
const SEARCH_CACHE_TTL_MS = 60_000;

async function searchFarcasterUsers(query: string): Promise<FarcasterProfile[]> {
  const key = query.toLowerCase();
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL_MS) return cached.users;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(
      `https://client.warpcast.com/v2/search-users?q=${encodeURIComponent(query)}&limit=8`,
      { headers: { accept: "application/json" }, signal: ctrl.signal },
    );
    if (!res.ok) return cached?.users ?? [];
    const data = (await res.json()) as {
      result?: {
        users?: {
          fid?: unknown;
          username?: unknown;
          displayName?: unknown;
          pfp?: { url?: unknown };
        }[];
      };
    };
    const users: FarcasterProfile[] = [];
    for (const u of data.result?.users ?? []) {
      if (typeof u.fid !== "number" || !Number.isInteger(u.fid) || u.fid <= 0) continue;
      users.push({
        fid: u.fid,
        username:
          typeof u.username === "string" && HANDLE_PATTERN.test(u.username) ? u.username : null,
        displayName:
          typeof u.displayName === "string" && u.displayName.trim()
            ? u.displayName.trim().slice(0, 80)
            : null,
        pfpUrl:
          typeof u.pfp?.url === "string" && u.pfp.url.startsWith("https://")
            ? u.pfp.url.slice(0, 500)
            : null,
        // The search payload carries no wallet data; verified
        // addresses are fetched per picked recipient via
        // getRecipientWallets (the user-by-fid lookup).
        verifiedEthAddresses: [],
      });
    }
    if (searchCache.size > 100) searchCache.clear();
    searchCache.set(key, { at: Date.now(), users });
    return users;
  } catch {
    return cached?.users ?? [];
  } finally {
    clearTimeout(timer);
  }
}

// ---------- write safety ----------
//
// Mirror of the production mutateDoc fix (see the header's
// write-safety note). This store is per-row SQLite, so a single
// insert is already atomic — there is no whole-doc snapshot to
// clobber. The mirror keeps the same contract the production fix
// guarantees: a write's success returns only after the new row is
// confirmed present in a fresh read (by idempotency key for
// credits, by tx hash for tips / contributions), with bounded
// retries, and an honest throw when the row can't be confirmed.
// The unique indexes on idempotency_key and tx_hash are the
// cross-instance guard: a racing insert of the same logical write
// surfaces as a unique-constraint error, which the retry loop
// reads back as "already present" — the duplicate response.
const MUTATE_MAX_ATTEMPTS = 8;
const MUTATE_VERIFY_DELAYS_MS = [200, 400, 800, 1500, 3000, 5000, 8000, 12000];
const MUTATE_UNCONFIRMED_MESSAGE =
  "That save couldn't be confirmed on the shared board — it may still land, so check the board before trying again.";

function mutateSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mutateVerifyDelayMs(attempt: number): number {
  return MUTATE_VERIFY_DELAYS_MS[Math.min(attempt, MUTATE_VERIFY_DELAYS_MS.length - 1)] ?? 2000;
}

function isUniqueViolation(err: unknown): boolean {
  return /unique/i.test(err instanceof Error ? err.message : String(err));
}

// findPresent(rows) → the stored row proving the change is there,
// or null. insert() performs the insert and returns the new row
// (its closure throws the action's usual "could not save" error
// when the store returns none). Each attempt re-checks
// findPresent against a fresh read before inserting again, and
// the insert is verified in another fresh read before success
// returns. `applied` is false when the row was already stored by
// someone else (a retry, or a racing writer) — the caller maps
// that to its duplicate response.
async function insertCreditConfirmed(
  db: PotDb,
  findPresent: (rows: CreditRow[]) => CreditRow | null,
  insert: () => Promise<CreditRow>,
): Promise<{ row: CreditRow; applied: boolean }> {
  let ourInsertLanded = false;
  for (let attempt = 0; attempt < MUTATE_MAX_ATTEMPTS; attempt += 1) {
    const rows = await db.select().from(schema.credits);
    const present = findPresent(rows);
    if (present) return { row: present, applied: ourInsertLanded };
    try {
      await insert();
      ourInsertLanded = true;
    } catch (err) {
      // A unique-constraint failure means a racing writer stored
      // the same logical write first — the verification read
      // below finds it and this call reports it as a duplicate.
      // Anything else is a real failure and propagates.
      if (!isUniqueViolation(err)) throw err;
    }
    await mutateSleep(mutateVerifyDelayMs(attempt));
    const fresh = await db.select().from(schema.credits);
    const confirmed = findPresent(fresh);
    if (confirmed) return { row: confirmed, applied: ourInsertLanded };
  }
  throw new Error(MUTATE_UNCONFIRMED_MESSAGE);
}

// Read-side safety net for the board (same rule as production's
// buildBoard): rows that share an idempotency key, or share a
// tip / contribution tx hash, are one logical write stored
// twice; the board counts the earliest only, so a double-apply
// can never double-count in the feed, standings, or pot.
function dedupeCreditRows(rows: CreditRow[]): CreditRow[] {
  const seenKeys = new Set<string>();
  const seenHashes = new Set<string>();
  const dropped = new Set<CreditRow>();
  const byEarliest = rows
    .slice()
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id);
  for (const row of byEarliest) {
    const key = row.idempotencyKey ? String(row.idempotencyKey) : null;
    const hash = row.txHash ? row.txHash.toLowerCase() : null;
    if ((key && seenKeys.has(key)) || (hash && seenHashes.has(hash))) {
      dropped.add(row);
      continue;
    }
    if (key) seenKeys.add(key);
    if (hash) seenHashes.add(hash);
  }
  return rows.filter((row) => !dropped.has(row));
}

// ---------- shared write guards ----------

function isSameGiver(row: CreditRow, caller: CallerIdentity): boolean {
  return row.giverFid === caller.fid;
}

function assertNotSelf(caller: CallerIdentity, recipient: FarcasterProfile): void {
  if (recipient.fid === caller.fid) {
    throw new Error("Nice try — you can't thank yourself. That's the one rule.");
  }
}

const writeResponse = z.object({ creditId: z.number(), duplicate: z.boolean() });

// ---------- verified tip backfill ----------
//
// Tips that confirmed on-chain but were never recorded: the first
// two are the owner's Dec 14, 2026 tips, whose recordTip call after
// the wallet confirmation never landed (the app's pending-record
// recovery state at the time lived only in component state, so
// closing the app lost them); the third is @nikkiwordsmith's
// Dec 27, 2026 tip to @mehdi-benembarek, whose recordTip hit the
// stale-read confirmation failure this build's widened write-safety
// schedule fixes. Each entry carries its OWN giver — profiles are
// resolved per entry from that entry's giverFid. The transfers are verified on-chain
// (hashes below, supplied by the owner with the bug report), so the
// rows are backfilled here — once. The backfill is keyed by
// transaction hash and guarded by the same one-tip-per-hash rule as
// recordTip (plus the unique index on tx_hash), so re-running it is
// a no-op. Rows are built exactly like recordTip rows: profiles
// resolved server-side from the fids, category "tip", and the score
// effect comes from the board computation itself (a tip credit
// counts +50 received / +20 given, like any credit). created_at is
// the real on-chain time of each transfer, not the backfill time.
const VERIFIED_TIP_BACKFILL = [
  {
    giverFid: 3354673,
    giverUsernameFallback: "bhammond",
    recipientFid: 1087870,
    recipientUsernameFallback: "warfield",
    token: "USDC",
    amount: "1",
    toAddress: "0x9a2A98E4b97eF6fD464cC3ab793D202B19388311",
    txHash: "0x828e54ac362f09eae0042a8c321c3af0600359d2d7111fe2c01c59ebb02ff697",
    createdAt: "2026-12-14T11:51:00.000Z",
  },
  {
    giverFid: 3354673,
    giverUsernameFallback: "bhammond",
    recipientFid: 1104294,
    recipientUsernameFallback: "itsfranco",
    token: "USDC",
    amount: "1",
    toAddress: "0xB5C4fcB47E4243923a5B87548757F5DaF1e7211C",
    txHash: "0x479335b2f717ea6c10d2c0d174bed2a7e38315e9264ff12eaa88a229d09ae610",
    createdAt: "2026-12-14T12:12:00.000Z",
  },
  {
    giverFid: 1143161,
    giverUsernameFallback: "nikkiwordsmith",
    recipientFid: 509587,
    recipientUsernameFallback: "mehdi-benembarek",
    token: "USDC",
    amount: "0.25",
    toAddress: "0x001c213fc52654c2a3dc3ad4f7ac5233f2a31df7",
    txHash: "0xd2ad33f3c13998c322cfae96dc4e2a8066e76d948278d3cbc0b091944b785a2d",
    createdAt: "2026-12-27T10:53:57.000Z",
  },
] as const;

const backfillResponse = z.object({
  inserted: z.number(),
  alreadyPresent: z.number(),
  creditIds: z.array(z.number()),
});

// Inserts any missing VERIFIED_TIP_BACKFILL rows. Idempotent: a tip
// whose hash is already on the board (recorded by recordTip or by an
// earlier backfill run) is skipped and reported as already present.
// The pass repeats (bounded, like insertCreditConfirmed) until a
// fresh read confirms EVERY entry's hash is on the board, and
// throws if they can't be confirmed — success never reports rows
// the board doesn't have.
async function runVerifiedTipBackfill(
  ctx: Ctx,
): Promise<z.infer<typeof backfillResponse>> {
  const db = ctx.db<typeof schema>();
  // Giver profiles are resolved per entry (entries do not all share
  // one giver) and cached by fid; recipient profiles likewise.
  const giverProfiles = new Map<number, FarcasterProfile | null>();
  async function giverFor(entry: (typeof VERIFIED_TIP_BACKFILL)[number]) {
    if (!giverProfiles.has(entry.giverFid)) {
      giverProfiles.set(entry.giverFid, await resolveProfile(entry.giverFid));
    }
    const profile = giverProfiles.get(entry.giverFid) ?? null;
    return {
      fid: entry.giverFid,
      username: profile?.username ?? entry.giverUsernameFallback,
      displayName: profile?.displayName ?? null,
      pfpUrl: profile?.pfpUrl ?? null,
    };
  }
  // Recipient profiles are resolved once and reused across attempts.
  const recipientProfiles = new Map<number, FarcasterProfile | null>();
  // Entries already on the board when this call first looked, and
  // the ids of the rows THIS call inserted, keyed by tx hash.
  let alreadyPresent = 0;
  let baselineTaken = false;
  const insertedIds = new Map<string, number>();
  for (let attempt = 0; attempt < MUTATE_MAX_ATTEMPTS; attempt += 1) {
    const existing = await db.select().from(schema.credits);
    const presentHashes = new Set(
      existing
        .map((row) => row.txHash?.toLowerCase())
        .filter((h): h is string => typeof h === "string"),
    );
    if (!baselineTaken) {
      alreadyPresent = VERIFIED_TIP_BACKFILL.filter((entry) =>
        presentHashes.has(entry.txHash.toLowerCase()),
      ).length;
      baselineTaken = true;
    }
    for (const entry of VERIFIED_TIP_BACKFILL) {
      const hash = entry.txHash.toLowerCase();
      if (presentHashes.has(hash)) continue;
      if (!recipientProfiles.has(entry.recipientFid)) {
        recipientProfiles.set(entry.recipientFid, await resolveProfile(entry.recipientFid));
      }
      const recipientProfile = recipientProfiles.get(entry.recipientFid) ?? null;
      const recipient = {
        fid: entry.recipientFid,
        username: recipientProfile?.username ?? entry.recipientUsernameFallback,
        displayName: recipientProfile?.displayName ?? null,
        pfpUrl: recipientProfile?.pfpUrl ?? null,
      };
      const giver = await giverFor(entry);
      try {
        const [row] = await db
          .insert(schema.credits)
          .values({
            kind: "tip",
            giverFid: giver.fid,
            giverUsername: giver.username,
            giverDisplayName: giver.displayName,
            giverPfpUrl: giver.pfpUrl,
            giverVerified: true,
            recipientFid: recipient.fid,
            recipientUsername: recipient.username,
            recipientDisplayName: recipient.displayName,
            recipientPfpUrl: recipient.pfpUrl,
            category: "tip",
            note: "",
            txHash: hash,
            tipToken: entry.token,
            tipAmount: entry.amount,
            tipAddress: entry.toAddress,
            createdAt: new Date(entry.createdAt),
          })
          .returning();
        if (row) insertedIds.set(hash, row.id);
      } catch (err) {
        // A racing writer stored this tip first; the verification
        // read below counts it as present.
        if (!isUniqueViolation(err)) throw err;
      }
    }
    await mutateSleep(mutateVerifyDelayMs(attempt));
    const fresh = await db.select().from(schema.credits);
    const freshHashes = new Set(
      fresh
        .map((row) => row.txHash?.toLowerCase())
        .filter((h): h is string => typeof h === "string"),
    );
    if (VERIFIED_TIP_BACKFILL.every((entry) => freshHashes.has(entry.txHash.toLowerCase()))) {
      if (insertedIds.size > 0) ctx.invalidateQueries();
      return {
        inserted: insertedIds.size,
        alreadyPresent,
        creditIds: VERIFIED_TIP_BACKFILL.map((entry) =>
          insertedIds.get(entry.txHash.toLowerCase()),
        ).filter((id): id is number => typeof id === "number"),
      };
    }
  }
  throw new Error(MUTATE_UNCONFIRMED_MESSAGE);
}

// ---------- notifications ----------

const APP_HOME_URL = "https://ns-kindness-credits.vercel.app/";
const NOTIFICATION_TITLE = "You got a kindness credit";

// The only host a notification URL may point at: Farcaster's own
// notification endpoint (the mini app specification's
// notificationDetails example is https://api.farcaster.xyz/v1/frame-
// notifications). Enforced when a token is stored AND again before
// every send, so no stored row — however it got there — can make the
// server POST a member's notification to any other host.
const NOTIFICATION_URL_HOST = "api.farcaster.xyz";

function isNotificationUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === NOTIFICATION_URL_HOST;
  } catch {
    return false;
  }
}

const CATEGORY_LABELS: Record<string, string> = {
  helped: "Helped out",
  intro: "Great intro",
  generous: "Generous",
  fixed: "Fixed it",
  gear: "Lent gear",
  knowledge: "Shared knowledge",
  fed: "Fed me",
  day: "Made my day",
  // Retired categories: no longer accepted for new credits, but their
  // labels stay so anything that still references them reads as it
  // was written.
  shift: "Covered a shift",
  ontime: "On time",
  tip: "On-chain tip",
  pot: "Pot contribution",
};

// The notification body names the giver and the reason(s), with the
// note appended only when there is one — e.g.
// "@bhammond thanked you · Generous — 'Brought me dark chocolate from
// Georgia'". A credit can carry several reasons (multi-select); all
// of their labels are listed, joined with " · ". The spec caps the
// body at 128 characters, so a long note is trimmed to fit.
function notificationBody(
  giver: { username: string | null; displayName: string | null },
  categories: string[],
  note: string,
): string {
  const giverLabel = giver.username
    ? `@${giver.username}`
    : (giver.displayName ?? "Someone");
  const label = categories.map((c) => CATEGORY_LABELS[c] ?? "Kindness").join(" · ");
  let body = `${giverLabel} thanked you · ${label}`;
  const trimmed = note.trim();
  if (trimmed) body += ` — '${trimmed}'`;
  return body.length > 128 ? `${body.slice(0, 127)}…` : body;
}

// Sends the recipient one mini app notification for a credit that has
// already been written. Fire-and-forget by contract: every failure —
// no stored token, a network error, a non-200, a malformed response —
// is swallowed so the credit itself can never fail because of it. The
// one state change it may make: when the notification endpoint lists
// the token under `invalidTokens`, the stored token is deleted (the
// spec says it will never work again); `rateLimitedTokens` keeps the
// token untouched.
async function sendCreditNotification(
  ctx: Ctx,
  args: {
    creditId: number;
    recipientFid: number;
    giver: { username: string | null; displayName: string | null };
    categories: string[];
    note: string;
  },
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    const [stored] = await db
      .select()
      .from(schema.notificationTokens)
      .where(eq(schema.notificationTokens.fid, args.recipientFid));
    if (!stored) return;
    if (!isNotificationUrl(stored.notificationUrl)) {
      // Defence in depth: a stored row whose URL is not Farcaster's
      // notification endpoint is never sent to — drop it instead.
      await db
        .delete(schema.notificationTokens)
        .where(eq(schema.notificationTokens.fid, args.recipientFid));
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetch(stored.notificationUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          notificationId: `kindness-credit-${args.creditId}`,
          title: NOTIFICATION_TITLE,
          body: notificationBody(args.giver, args.categories, args.note),
          targetUrl: APP_HOME_URL,
          tokens: [stored.token],
        }),
      });
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as {
        result?: { invalidTokens?: unknown };
        invalidTokens?: unknown;
      } | null;
      const invalid = data?.result?.invalidTokens ?? data?.invalidTokens;
      if (Array.isArray(invalid) && invalid.includes(stored.token)) {
        await db
          .delete(schema.notificationTokens)
          .where(eq(schema.notificationTokens.fid, args.recipientFid));
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // A notification must never fail the credit it celebrates.
  }
}

const webhookEventShape = z.object({
  // JSON Farcaster Signature envelope, as Farcaster clients POST it.
  // This is the ONLY accepted shape: the plain decoded form is not
  // accepted, so an event can only arrive the way a real client
  // sends it.
  header: z.string().trim().max(4096).optional(),
  payload: z.string().trim().max(16384).optional(),
  signature: z.string().trim().max(4096).optional(),
});

const webhookResponse = z.object({ ok: z.literal(true) });

// Applies one decoded webhook event to the token store. Returns
// nothing; unknown events and adds without notificationDetails are
// valid no-ops (a member can add the app with notifications off).
async function applyWebhookEvent(
  ctx: Ctx,
  fid: number,
  event: string,
  details: { token: string; url: string } | undefined,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  if (event === "miniapp_added" || event === "frame_added" || event === "notifications_enabled") {
    // The URL pin is the trust boundary (see NOTIFICATION_URL_HOST):
    // details pointing anywhere but Farcaster's own notification
    // endpoint are dropped, token and all.
    if (!details || !isNotificationUrl(details.url)) return;
    await db
      .insert(schema.notificationTokens)
      .values({ fid, token: details.token, notificationUrl: details.url, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: schema.notificationTokens.fid,
        set: { token: details.token, notificationUrl: details.url, updatedAt: new Date() },
      });
    return;
  }
  if (
    event === "notifications_disabled" ||
    event === "miniapp_removed" ||
    event === "frame_removed"
  ) {
    await db
      .delete(schema.notificationTokens)
      .where(eq(schema.notificationTokens.fid, fid));
  }
}

export const Actions = {
  getBoard: defineAction({
    description:
      "Returns the shared NS Kindness Credits board: the newest credits for the public feed, the Social Credit Standings computed from every credit ever given, the most-thanked members of the last 7 days, the community 'kindness paid' totals — the real ETH and USDC tipped through the app, summed per asset from the recorded tip rows (never converted between assets), plus each person's own tipped totals in the standings, and the Weekly Kindness Pot leaders — the top 3 by credits received in the current calendar week (Monday 00:00 through Sunday 23:59, Asia/Almaty; tips received count the same as regular credits), ties broken by earliest received in that week, with the week's start/end instants and date-range label, plus the pot total and 50/30/20 prizes derived from WEEKLY_KINDNESS_POT_USDC. From week 2 onward (weekId >= 1798398000) the pot counts a credit only when both its recipient and its giver carry the verified Network School flag (profile.networkSchool on Warpcast's user-by-fid, resolved per fid and cached 24h in pot_settings, fail-open while a fid has no resolved status yet); week 1 is never re-filtered on either side, and standings, scores, Most Thanked, the feed, and Kindness paid count every credit regardless. The pot competition starts at WEEKLY_KINDNESS_POT_START_MS (Monday, Dec 21, 2026, 00:00 Asia/Almaty): before that instant hasStarted is false and leaders is empty (credits before the start never count, including the Dec 14–20 week), and from that instant onward the calendar-week logic applies as described. The pot payload also carries the escrow fields: weekId (the current week's Monday 00:00 Asia/Almaty in unix seconds — the KindnessPot contract's weekId), escrowStartsAt (the escrow gate, Monday Dec 21, 2026 00:00 Asia/Almaty), contributions (this week's recorded on-chain pot contributions — kind 'pot' rows, which are excluded from the feed, standings, scores, and Kindness paid; before the board is computed, the list is reconciled against the KindnessPot contract's Contributed events from a stored block watermark, so a contribution whose record call never landed still appears), and lastWeek (the previous calendar week once it was an escrow week: its top 3 by the same ranking plus its finalization record when the owner has finalized it on-chain, otherwise null), plus contractAddress (the KindnessPot escrow contract's address once the owner has deployed it and setPotContractAddress has verified and stored it, otherwise null). When the call carries a Quick Auth token that verifies as the app owner (fid 3354673), the response also includes categorySuggestions — the member-suggested reason categories, newest first; no other caller ever receives that list. Starts empty — there is no sample data.",
    request: z.object({ auth: authShape.optional() }),
    response: boardResponse,
    async handler(ctx, args): Promise<z.infer<typeof boardResponse>> {
      const db = ctx.db<typeof schema>();
      // Owner-only extra: category suggestions are included only
      // when the caller proves they are the app owner with a
      // verified Quick Auth token. A missing or unverifiable token
      // is NOT an error here — the board is public — it just means
      // the suggestions list stays out of the response.
      let viewerIsOwner = false;
      if (args.auth) {
        const viewerFid = await verifyQuickAuthToken(args.auth.token);
        viewerIsOwner = viewerFid === POT_OWNER_FID;
      }
      let rows = await db.select().from(schema.credits).orderBy(desc(schema.credits.createdAt));
      const potContractAddress = await readPotContractAddress(db);
      // Reconcile the pot contributor list from the chain (see
      // syncPotContributionsFromChain): inserts any on-chain
      // contribution whose recordPotContribution call never
      // landed. When it inserted, re-read so this very response
      // already includes the rows, and let other clients refresh.
      if (await syncPotContributionsFromChain(db, potContractAddress, rows)) {
        rows = await db
          .select()
          .from(schema.credits)
          .orderBy(desc(schema.credits.createdAt));
        ctx.invalidateQueries();
      }
      // Read-side safety net (see dedupeCreditRows): a logical
      // write that somehow got stored twice counts once in
      // everything computed below — feed, standings, scores, pot,
      // Kindness paid — with the earliest row kept.
      rows = dedupeCreditRows(rows);
      // Fill the purple-flag cache for this week's (and last
      // week's) pot contenders — recipients and the givers of
      // their in-week credits — before the pot counting and
      // leaders are built, so both can apply the week-2-onward
      // flag rule from the resolved statuses. Never allowed to
      // fail the board (see resolvePotNsFlags).
      const nsFlagCache = await resolvePotNsFlags(db, rows);
      const now = Date.now();
      const weekStart = now - WEEK_MS;
      // The pot's calendar week (Mon 00:00 – Sun 23:59, Asia/Almaty),
      // computed separately from the trailing-7-day window above,
      // which only "Most Thanked this week" uses. Before
      // WEEKLY_KINDNESS_POT_START_MS the pot has not started: the
      // card describes the first pot week (the week containing the
      // start, Dec 21–27) and no credit counts toward it yet.
      const potHasStarted = now >= WEEKLY_KINDNESS_POT_START_MS;
      const potWeek = potHasStarted
        ? calendarWeekRange(now)
        : calendarWeekRange(WEEKLY_KINDNESS_POT_START_MS);
      const potEffectiveStartMs = Math.max(
        potWeek.startMs,
        WEEKLY_KINDNESS_POT_START_MS,
      );
      // The previous calendar week, for the escrow finalize flow:
      // the week that has just ended is the one containing the
      // instant just before this week's Monday. It only becomes a
      // finalizable escrow week when its own start is on/after the
      // escrow start (week 1, Dec 21–27, is an escrow week, so
      // from week 2 on it surfaces here as lastWeek).
      const prevPotWeek = calendarWeekRange(potWeek.startMs - 1);
      const prevPotEffectiveStartMs = Math.max(
        prevPotWeek.startMs,
        WEEKLY_KINDNESS_POT_START_MS,
      );
      const prevWeekIsEscrowWeek =
        potHasStarted && prevPotWeek.startMs >= WEEKLY_KINDNESS_POT_ESCROW_START_MS;

      const people = new Map<string, Person>();
      // Pot standings for the calendar week only: how many credits
      // each person received inside it, and the earliest of those —
      // the pot's tie-breaker (who was thanked first in the week
      // ranks ahead).
      const potReceivedCount = new Map<string, number>();
      const potEarliestReceived = new Map<string, number>();
      // The same pair of maps for the previous week (escrow
      // finalize): who would win the week that just ended.
      const prevPotReceivedCount = new Map<string, number>();
      const prevPotEarliestReceived = new Map<string, number>();
      // Recorded escrow contributions (kind "pot" rows) are not
      // credits: they are collected here and returned separately,
      // never aggregated into people, scores, or totals.
      const potContributionRows: CreditRow[] = [];
      // Tip totals in BigInt units, per giver and for the whole board.
      const tippedUnits = new Map<string, { eth: bigint; usdc: bigint }>();
      let communityEth = 0n;
      let communityUsdc = 0n;
      let tipCount = 0;
      for (const row of rows) {
        if (row.kind === "pot") {
          potContributionRows.push(row);
          continue;
        }
        const ts = row.createdAt.getTime();
        const thisWeek = ts >= weekStart;
        const gKey = giverKey(row);
        const giver = personFrom(people, gKey, {
          key: gKey,
          fid: row.giverFid,
          username: row.giverUsername,
          displayName: row.giverDisplayName,
          pfpUrl: row.giverPfpUrl,
          verified: row.giverVerified,
        });
        giver.given += 1;
        if (thisWeek) giver.givenThisWeek += 1;
        if (row.kind === "tip" && row.tipAmount && row.tipToken) {
          tipCount += 1;
          const mine = tippedUnits.get(gKey) ?? { eth: 0n, usdc: 0n };
          if (row.tipToken === "ETH") {
            mine.eth = addTipAmount(mine.eth, row.tipAmount);
            communityEth = addTipAmount(communityEth, row.tipAmount);
          } else if (row.tipToken === "USDC") {
            mine.usdc = addTipAmount(mine.usdc, row.tipAmount);
            communityUsdc = addTipAmount(communityUsdc, row.tipAmount);
          }
          tippedUnits.set(gKey, mine);
        }
        const rKey = `fid:${row.recipientFid}`;
        const recipient = personFrom(people, rKey, {
          key: rKey,
          fid: row.recipientFid,
          username: row.recipientUsername,
          displayName: row.recipientDisplayName,
          pfpUrl: row.recipientPfpUrl,
          verified: true,
        });
        recipient.received += 1;
        if (thisWeek) {
          recipient.receivedThisWeek += 1;
        }
        // Purple-flag giver gate (flag-gated weeks only — week 2
        // onward): a credit counts toward the pot only when its
        // giver's resolved flag status is not "not flagged". A
        // giver with no resolved status yet keeps the credit
        // counting for this read (fail-open — see
        // resolvePotNsFlags). Week 1 is not flag-gated, so its
        // counting is exactly as before. The recipient-side gate
        // lives in buildPotLeaders below; standings, scores, Most
        // Thanked, and Kindness paid above count every credit
        // regardless.
        const giverFlagEntry = potNsFlagCacheEntry(nsFlagCache, row.giverFid);
        const giverFlaggedOut = giverFlagEntry !== null && giverFlagEntry.flagged === false;
        if (potHasStarted && ts >= potEffectiveStartMs && ts <= potWeek.endMs) {
          const weekFlagGated =
            Math.floor(potWeek.startMs / 1000) >= POT_NS_FLAG_RULE_START_WEEK_ID;
          if (!weekFlagGated || !giverFlaggedOut) {
            potReceivedCount.set(rKey, (potReceivedCount.get(rKey) ?? 0) + 1);
            const prevEarliest = potEarliestReceived.get(rKey);
            if (prevEarliest === undefined || ts < prevEarliest) {
              potEarliestReceived.set(rKey, ts);
            }
          }
        }
        if (potHasStarted && ts >= prevPotEffectiveStartMs && ts <= prevPotWeek.endMs) {
          const prevWeekFlagGated =
            Math.floor(prevPotWeek.startMs / 1000) >= POT_NS_FLAG_RULE_START_WEEK_ID;
          if (!prevWeekFlagGated || !giverFlaggedOut) {
            prevPotReceivedCount.set(rKey, (prevPotReceivedCount.get(rKey) ?? 0) + 1);
            const prevEarliest = prevPotEarliestReceived.get(rKey);
            if (prevEarliest === undefined || ts < prevEarliest) {
              prevPotEarliestReceived.set(rKey, ts);
            }
          }
        }
      }
      for (const person of people.values()) {
        person.score = 1000 + person.received * 50 + person.given * 20;
        const tipped = tippedUnits.get(person.key);
        if (tipped) {
          person.tippedEth = formatTipUnits(tipped.eth);
          person.tippedUsdc = formatTipUnits(tipped.usdc);
        }
      }
      const standings = [...people.values()].sort(
        (a, b) => b.score - a.score || b.received - a.received || b.given - a.given,
      );
      const mostThankedThisWeek = standings
        .filter((p) => p.receivedThisWeek > 0)
        .sort((a, b) => b.receivedThisWeek - a.receivedThisWeek)
        .slice(0, 3)
        .map((p) => ({
          key: p.key,
          fid: p.fid,
          username: p.username,
          displayName: p.displayName,
          pfpUrl: p.pfpUrl,
          count: p.receivedThisWeek,
        }));
      // Weekly Kindness Pot leaders: top 3 by credits received in a
      // calendar week (Mon 00:00 – Sun 23:59, Asia/Almaty), ties
      // broken by earliest received in that week. Prizes are the
      // 50/30/20 split of WEEKLY_KINDNESS_POT_USDC. The same builder
      // serves the current week and the previous (finalize) week.
      // Fids excluded for the week (POT_WEEK_EXCLUDED_FIDS, keyed by
      // the week's weekId) are dropped before ranking, so they can
      // neither place nor be finalized. From week 2 onward (weekId
      // >= POT_NS_FLAG_RULE_START_WEEK_ID) a recipient whose
      // resolved purple-flag status is "not flagged" is dropped the
      // same way, before ranking; a fid with no resolved status yet
      // stays eligible (benefit of the doubt — see
      // resolvePotNsFlags). The counts themselves already exclude
      // credits from resolved-not-flagged givers for those weeks
      // (see the counting loop above). Week 1 predates the flag
      // rule and is never re-filtered on either side.
      const potPrizesUsdc = WEEKLY_KINDNESS_POT_SPLIT.map(
        (share) => Math.round(WEEKLY_KINDNESS_POT_USDC * share * 100) / 100,
      );
      const buildPotLeaders = (
        countMap: Map<string, number>,
        earliestMap: Map<string, number>,
        weekStartMs: number,
      ): z.infer<typeof potLeaderShape>[] => {
        const weekIdSec = Math.floor(weekStartMs / 1000);
        const excludedFids = POT_WEEK_EXCLUDED_FIDS[weekIdSec] ?? [];
        const flagRuleApplies = weekIdSec >= POT_NS_FLAG_RULE_START_WEEK_ID;
        return [...people.values()]
          .filter((p) => p.fid === null || !excludedFids.includes(p.fid))
          .filter((p) => {
            if (!flagRuleApplies) return true;
            const entry = potNsFlagCacheEntry(nsFlagCache, p.fid);
            return !(entry && entry.flagged === false);
          })
          .filter((p) => (countMap.get(p.key) ?? 0) > 0)
          .sort((a, b) => {
            const ca = countMap.get(a.key) ?? 0;
            const cb = countMap.get(b.key) ?? 0;
            if (cb !== ca) return cb - ca;
            const ea = earliestMap.get(a.key) ?? Number.MAX_SAFE_INTEGER;
            const eb = earliestMap.get(b.key) ?? Number.MAX_SAFE_INTEGER;
            return ea - eb;
          })
          .slice(0, 3)
          .map((p, idx) => ({
            key: p.key,
            fid: p.fid,
            username: p.username,
            displayName: p.displayName,
            pfpUrl: p.pfpUrl,
            receivedCount: countMap.get(p.key) ?? 0,
            prizeUsdc: potPrizesUsdc[idx] ?? 0,
            earliestReceivedAt: new Date(
              earliestMap.get(p.key) ?? weekStartMs,
            ).toISOString(),
          }));
      };
      const potLeaders = buildPotLeaders(potReceivedCount, potEarliestReceived, potWeek.startMs);

      // This week's recorded escrow contributions (newest first —
      // rows arrive newest-first from the query above). Matched by
      // the contract weekId stored on each pot row.
      const potWeekIdSec = Math.floor(potWeek.startMs / 1000);
      const potContributions = potContributionRows
        .filter((row) => row.potWeekId === potWeekIdSec)
        .map((row) => ({
          id: row.id,
          fid: row.giverFid ?? 0,
          username: row.giverUsername,
          displayName: row.giverDisplayName,
          pfpUrl: row.giverPfpUrl,
          amountUsdc: row.tipAmount ?? "0",
          txHash: row.txHash,
          createdAt: row.createdAt.toISOString(),
        }));

      // The previous week, once it was an escrow week: its leaders
      // (for the owner's finalize panel) and its finalization record
      // when one exists (for the "Paid out on-chain" display).
      let lastWeek: z.infer<typeof boardResponse>["kindnessPot"]["lastWeek"] = null;
      if (prevWeekIsEscrowWeek) {
        const prevWeekIdSec = Math.floor(prevPotWeek.startMs / 1000);
        const [fin] = await db
          .select()
          .from(schema.potFinalizations)
          .where(eq(schema.potFinalizations.weekId, prevWeekIdSec));
        let finalized: { txHash: string; finalizedAt: string; winners: { fid: number; username: string | null; address: string; amountUsdc: string }[] } | null =
          null;
        if (fin) {
          let winners: { fid: number; username: string | null; address: string; amountUsdc: string }[] =
            [];
          try {
            const parsed: unknown = JSON.parse(fin.winnersJson);
            if (Array.isArray(parsed)) {
              winners = parsed
                .filter(
                  (w): w is { fid: number; username: string | null; address: string; amountUsdc: string } =>
                    typeof w === "object" &&
                    w !== null &&
                    typeof (w as { fid?: unknown }).fid === "number" &&
                    typeof (w as { address?: unknown }).address === "string" &&
                    typeof (w as { amountUsdc?: unknown }).amountUsdc === "string",
                )
                .map((w) => ({
                  fid: w.fid,
                  username: typeof w.username === "string" ? w.username : null,
                  address: w.address,
                  amountUsdc: w.amountUsdc,
                }));
            }
          } catch {
            winners = [];
          }
          finalized = {
            txHash: fin.txHash,
            finalizedAt: fin.createdAt.toISOString(),
            winners,
          };
        }
        lastWeek = {
          weekStart: new Date(prevPotWeek.startMs).toISOString(),
          weekEnd: new Date(prevPotWeek.endMs).toISOString(),
          weekLabel: prevPotWeek.label,
          weekId: prevWeekIdSec,
          leaders: buildPotLeaders(
            prevPotReceivedCount,
            prevPotEarliestReceived,
            prevPotWeek.startMs,
          ),
          finalized,
        };
      }

      // The public feed and the credit total never include pot
      // contribution rows — a contribution is not a credit.
      const feedRows = rows.filter((row) => row.kind !== "pot");
      // Category suggestions: read only for the verified owner;
      // for everyone else the field stays out of the response.
      let categorySuggestions: z.infer<typeof categorySuggestionShape>[] | undefined;
      if (viewerIsOwner) {
        const suggestionRows = await db
          .select()
          .from(schema.categorySuggestions)
          .orderBy(desc(schema.categorySuggestions.createdAt));
        categorySuggestions = suggestionRows.map((row) => ({
          id: row.id,
          fid: row.fid,
          username: row.username,
          displayName: row.displayName,
          text: row.text,
          createdAt: row.createdAt.toISOString(),
        }));
      }
      return {
        categorySuggestions,
        credits: feedRows.slice(0, 60).map((row) => ({
          id: row.id,
          kind: row.kind,
          giverFid: row.giverFid,
          giverUsername: row.giverUsername,
          giverDisplayName: row.giverDisplayName,
          giverPfpUrl: row.giverPfpUrl,
          giverVerified: row.giverVerified,
          recipientFid: row.recipientFid,
          recipientUsername: row.recipientUsername,
          recipientDisplayName: row.recipientDisplayName,
          recipientPfpUrl: row.recipientPfpUrl,
          category: row.category,
          categories: parseStoredCategories(row.categories),
          note: row.note,
          txHash: row.txHash,
          tipToken: row.tipToken,
          tipAmount: row.tipAmount,
          tipAddress: row.tipAddress,
          createdAt: row.createdAt.toISOString(),
        })),
        standings: standings.slice(0, 25),
        mostThankedThisWeek,
        totalCredits: feedRows.length,
        kindnessPaid: {
          tipCount,
          ethTotal: formatTipUnits(communityEth),
          usdcTotal: formatTipUnits(communityUsdc),
        },
        kindnessPot: {
          contractAddress: potContractAddress,
          totalUsdc: WEEKLY_KINDNESS_POT_USDC,
          prizesUsdc: potPrizesUsdc,
          weekStart: new Date(potWeek.startMs).toISOString(),
          weekEnd: new Date(potWeek.endMs).toISOString(),
          weekLabel: potWeek.label,
          weekId: potWeekIdSec,
          hasStarted: potHasStarted,
          startsAt: new Date(WEEKLY_KINDNESS_POT_START_MS).toISOString(),
          startLabel: WEEKLY_KINDNESS_POT_START_LABEL,
          escrowStartsAt: new Date(WEEKLY_KINDNESS_POT_ESCROW_START_MS).toISOString(),
          leaders: potHasStarted ? potLeaders : [],
          contributions: potContributions,
          lastWeek,
        },
      };
    },
  }),

  searchUsers: defineAction({
    description:
      "Searches real Farcaster accounts by name or username for the recipient picker. Returns up to 8 accounts with fid, username, display name, and profile picture; recipients can only be picked from these results.",
    request: z.object({ query: z.string().trim().min(2).max(40) }),
    response: z.object({
      users: z.array(
        z.object({
          fid: z.number(),
          username: z.string().nullable(),
          displayName: z.string().nullable(),
          pfpUrl: z.string().nullable(),
        }),
      ),
    }),
    async handler(_ctx, args) {
      const users = await searchFarcasterUsers(args.query);
      return { users };
    },
  }),

  getRecipientWallets: defineAction({
    description:
      "Returns the Ethereum addresses a Farcaster account has verified on Farcaster (from the same Warpcast user-by-fid lookup used for profiles), so the tip form can pre-fill the recipient's wallet. Returns an empty list when the account has no verified Ethereum wallet; addresses are only ever the ones reported for that fid, never invented.",
    request: z.object({ fid: z.number().int().positive() }),
    response: z.object({
      fid: z.number(),
      username: z.string().nullable(),
      addresses: z.array(z.string()),
    }),
    async handler(_ctx, args) {
      const profile = await resolveProfile(args.fid);
      if (!profile) {
        throw new Error(
          "That Farcaster account couldn't be found — pick someone from the search results.",
        );
      }
      return {
        fid: profile.fid,
        username: profile.username,
        addresses: profile.verifiedEthAddresses,
      };
    },
  }),

  giveCredit: defineAction({
    description:
      "Gives one kindness credit to a Farcaster member picked from user search. The giver's identity comes only from their server-verified Quick Auth token (audience pinned to ns-kindness-credits.vercel.app) — there is no other way to write; self-thanks, exact duplicates within 15 minutes, and rate-limit excesses are rejected server-side, a giver may thank the same recipient at most once per Asia/Almaty calendar day (a second same-day thank-you to that person is rejected with a plain message; tips are exempt from this per-pair daily limit), and a retried submission with the same idempotency key returns the original credit instead of duplicating it. A credit carries one or more reasons: pass `categories` (an array of 1+ reason ids) or the legacy single `category`; the row stores the full list and keeps the first entry in `category`.",
    request: z.object({
      auth: authShape,
      recipientFid: z.number().int().positive(),
      category: z.enum(CATEGORIES).optional(),
      categories: z.array(z.enum(CATEGORIES)).min(1).max(CATEGORIES.length).optional(),
      note: z.string().trim().max(120).default(""),
      idempotencyKey: z.string().trim().min(8).max(64),
    }),
    response: writeResponse,
    async handler(ctx, args): Promise<z.infer<typeof writeResponse>> {
      // Reasons: `categories` (the multi-select form) wins when
      // present; the legacy single `category` still works. The zod
      // schema already rejects an empty array and any unknown id.
      const pickedCategories: string[] = args.categories
        ? [...new Set(args.categories)]
        : args.category
          ? [args.category]
          : [];
      if (pickedCategories.length === 0) {
        throw new Error("Pick what they did.");
      }
      const primaryCategory = pickedCategories[0]!;
      const caller = await resolveCaller(args.auth);
      const db = ctx.db<typeof schema>();

      const existing = await db.select().from(schema.credits);
      const byKey = existing.find((row) => row.idempotencyKey === args.idempotencyKey);
      if (byKey) return { creditId: byKey.id, duplicate: true };

      const recipient = await resolveProfile(args.recipientFid);
      if (!recipient) {
        throw new Error(
          "That Farcaster account couldn't be found — pick someone from the search results.",
        );
      }
      assertNotSelf(caller, recipient);

      const now = Date.now();
      const mine = existing.filter((row) => isSameGiver(row, caller) && row.kind === "credit");
      const lastHour = mine.filter((row) => now - row.createdAt.getTime() < 3600 * 1000);
      if (lastHour.length >= RATE_LIMIT_PER_HOUR) {
        throw new Error("That's a lot of kindness in one hour — take a breather and try again later.");
      }
      // Per-pair daily limit: one regular credit per giver → recipient
      // per Asia/Almaty calendar day. `mine` holds only kind "credit"
      // rows, so tips never count toward it — and recordTip carries
      // no such check at all, so a tip to someone already thanked
      // today still records.
      const dayStartMs = calendarDayStartMs(now);
      const thankedToday = mine.some(
        (row) =>
          row.recipientFid === args.recipientFid && row.createdAt.getTime() >= dayStartMs,
      );
      if (thankedToday) {
        const who = recipient.username
          ? `@${recipient.username}`
          : (recipient.displayName ?? "them");
        throw new Error(
          `You've already thanked ${who} today — you can thank them again tomorrow.`,
        );
      }
      const pairToday = mine.filter(
        (row) =>
          row.recipientFid === args.recipientFid && now - row.createdAt.getTime() < 24 * 3600 * 1000,
      );
      if (pairToday.length >= PAIR_LIMIT_PER_DAY) {
        throw new Error(
          "You've thanked them plenty today — spread the kindness around and try them again tomorrow.",
        );
      }
      const duplicate = mine.find(
        (row) =>
          row.recipientFid === args.recipientFid &&
          row.category === primaryCategory &&
          now - row.createdAt.getTime() < DUPLICATE_WINDOW_MS,
      );
      if (duplicate) {
        throw new Error(
          "You just thanked them for that — give it a little while before thanking them for the same thing again.",
        );
      }

      // Through insertCreditConfirmed (see the write-safety
      // section): success returns only after the row is confirmed
      // present in a fresh read by its idempotency key. A racing
      // insert of the same key turns into the duplicate response
      // instead of a second row.
      const confirmed = await insertCreditConfirmed(
        db,
        (rows) => rows.find((r) => r.idempotencyKey === args.idempotencyKey) ?? null,
        async () => {
          const [insertedRow] = await db
            .insert(schema.credits)
            .values({
              kind: "credit",
              giverFid: caller.fid,
              giverUsername: caller.username,
              giverDisplayName: caller.displayName,
              giverPfpUrl: caller.pfpUrl,
              giverVerified: true,
              recipientFid: recipient.fid,
              recipientUsername: recipient.username,
              recipientDisplayName: recipient.displayName,
              recipientPfpUrl: recipient.pfpUrl,
              category: primaryCategory,
              categories: JSON.stringify(pickedCategories),
              note: args.note,
              idempotencyKey: args.idempotencyKey,
            })
            .returning();
          if (!insertedRow) throw new Error("Could not save that credit.");
          return insertedRow;
        },
      );
      if (!confirmed.applied) return { creditId: confirmed.row.id, duplicate: true };
      const row = confirmed.row;
      ctx.invalidateQueries();
      // Notify the recipient if they've added the app and enabled
      // notifications. This runs strictly after the write and swallows
      // every error — a failed notification never fails the credit.
      await sendCreditNotification(ctx, {
        creditId: row.id,
        recipientFid: recipient.fid,
        giver: { username: caller.username, displayName: caller.displayName },
        categories: pickedCategories,
        note: args.note,
      });
      return { creditId: row.id, duplicate: false };
    },
  }),

  suggestCategory: defineAction({
    description:
      "Suggests a new reason category for the give form. The suggester's identity comes only from their server-verified Quick Auth token (audience pinned to ns-kindness-credits.vercel.app), exactly like giveCredit. The text is trimmed and must be 2–60 characters; a member may suggest more than one reason, but an identical suggestion from the same member within 24 hours is rejected. Suggestions are stored for the app owner to review — getBoard returns them only to the owner (fid 3354673). Returns the stored suggestion.",
    request: z.object({
      auth: authShape,
      text: z.string().trim().min(2, "That suggestion is too short — give it a few more characters.").max(60, "Keep the suggestion to 60 characters or fewer."),
    }),
    response: categorySuggestionShape,
    async handler(ctx, args): Promise<z.infer<typeof categorySuggestionShape>> {
      const caller = await resolveCaller(args.auth);
      const db = ctx.db<typeof schema>();
      const text = args.text.trim();
      const now = Date.now();
      // Identical repeat from the same member within 24 hours is
      // rejected (compared case-insensitively on the trimmed text);
      // different suggestions from the same member are welcome.
      const existing = await db.select().from(schema.categorySuggestions);
      const repeat = existing.some(
        (row) =>
          row.fid === caller.fid &&
          row.text.trim().toLowerCase() === text.toLowerCase() &&
          now - row.createdAt.getTime() < 24 * 3600 * 1000,
      );
      if (repeat) {
        throw new Error("You've already suggested that one — thanks, it's noted.");
      }
      const suggestion = {
        id:
          typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `sug-${now}-${Math.floor(Math.random() * 1e9)}`,
        fid: caller.fid,
        username: caller.username,
        displayName: caller.displayName,
        text,
        createdAt: new Date(now),
      };
      // Confirm-before-success, the same discipline as the credit
      // writes (see insertCreditConfirmed): the insert counts only
      // once a fresh read shows the suggestion stored, with bounded
      // retries, and an honest throw when it can't be confirmed.
      let confirmed: typeof suggestion | null = null;
      for (let attempt = 0; attempt < MUTATE_MAX_ATTEMPTS && !confirmed; attempt += 1) {
        const rowsNow = await db.select().from(schema.categorySuggestions);
        const present = rowsNow.find((row) => row.id === suggestion.id);
        if (present) {
          confirmed = {
            id: present.id,
            fid: present.fid,
            username: present.username,
            displayName: present.displayName,
            text: present.text,
            createdAt: present.createdAt,
          };
          break;
        }
        try {
          await db.insert(schema.categorySuggestions).values(suggestion);
        } catch (err) {
          if (!isUniqueViolation(err)) throw err;
        }
        await mutateSleep(mutateVerifyDelayMs(attempt));
        const fresh = await db.select().from(schema.categorySuggestions);
        const found = fresh.find((row) => row.id === suggestion.id);
        if (found) {
          confirmed = {
            id: found.id,
            fid: found.fid,
            username: found.username,
            displayName: found.displayName,
            text: found.text,
            createdAt: found.createdAt,
          };
        }
      }
      if (!confirmed) throw new Error(MUTATE_UNCONFIRMED_MESSAGE);
      ctx.invalidateQueries();
      return {
        id: confirmed.id,
        fid: confirmed.fid,
        username: confirmed.username,
        displayName: confirmed.displayName,
        text: confirmed.text,
        createdAt: confirmed.createdAt.toISOString(),
      };
    },
  }),

  handleWebhook: defineAction({
    description:
      "Receives Farcaster mini app webhook events (the production endpoint is https://ns-kindness-credits.vercel.app/api/webhook, wired to this same logic): miniapp_added / frame_added and notifications_enabled store the fid's notification token + URL, notifications_disabled and miniapp_removed / frame_removed delete it. Only the signed JSON Farcaster Signature envelope ({ header, payload, signature }) is accepted — the plain decoded shape is not — and a notification URL is stored only when it is an https URL on Farcaster's own notification endpoint host (api.farcaster.xyz), so a forged event cannot redirect a member's notifications or token to an attacker host. Always succeeds for a well-formed event so the client stops retrying.",
    request: webhookEventShape,
    response: webhookResponse,
    async handler(ctx, args): Promise<z.infer<typeof webhookResponse>> {
      let fid: number | undefined;
      let event: string | undefined;
      let details: { token: string; url: string } | undefined;
      if (args.header && args.payload) {
        const header = b64urlJson(args.header);
        const payload = b64urlJson(args.payload);
        const headerFid = Number(header?.fid);
        if (Number.isInteger(headerFid) && headerFid > 0) fid = headerFid;
        if (typeof payload?.event === "string") event = payload.event;
        const rawDetails = payload?.notificationDetails as
          | { token?: unknown; url?: unknown }
          | undefined;
        if (
          rawDetails &&
          typeof rawDetails.token === "string" &&
          rawDetails.token.length > 0 &&
          rawDetails.token.length <= 4096 &&
          typeof rawDetails.url === "string" &&
          rawDetails.url.length <= 1024 &&
          isNotificationUrl(rawDetails.url)
        ) {
          details = { token: rawDetails.token, url: rawDetails.url };
        }
      }
      if (fid !== undefined && event) {
        await applyWebhookEvent(ctx, fid, event, details);
      }
      return { ok: true as const };
    },
  }),

  recordTip: defineAction({
    description:
      "Records an on-chain Base tip as a kindness credit after the sender's wallet has confirmed a successful transaction receipt. The tx hash is unique — the same transaction can never be recorded twice — and the tip's recipient is a Farcaster member picked from user search, never the giver themselves; a tip whose destination is one of the giver's own verified Farcaster wallet addresses is also rejected as a self-tip.",
    request: z.object({
      auth: authShape,
      recipientFid: z.number().int().positive(),
      txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "That transaction hash doesn't look right."),
      token: z.enum(["ETH", "USDC"]),
      amount: z
        .string()
        .trim()
        .regex(/^\d+(\.\d+)?$/, "That tip amount doesn't look right.")
        .max(16),
      toAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "That wallet address doesn't look right."),
    }),
    response: writeResponse,
    async handler(ctx, args): Promise<z.infer<typeof writeResponse>> {
      const caller = await resolveCaller(args.auth);
      const db = ctx.db<typeof schema>();

      const existing = await db.select().from(schema.credits);
      const byHash = existing.find(
        (row) => row.txHash !== null && row.txHash.toLowerCase() === args.txHash.toLowerCase(),
      );
      if (byHash) return { creditId: byHash.id, duplicate: true };

      const recipient = await resolveProfile(args.recipientFid);
      if (!recipient) {
        throw new Error(
          "That Farcaster account couldn't be found — pick someone from the search results.",
        );
      }
      assertNotSelf(caller, recipient);
      // Self-tip by wallet: the destination being one of the giver's
      // own verified Farcaster addresses is a self-tip too, whether
      // the address was auto-filled from a profile or pasted by hand.
      const destLower = args.toAddress.toLowerCase();
      if (caller.verifiedEthAddresses.some((a) => a.toLowerCase() === destLower)) {
        throw new Error("That's your own wallet address — tipping yourself doesn't count.");
      }

      // Through insertCreditConfirmed: the tip counts only once
      // its row is confirmed present in a fresh read by tx hash.
      const confirmed = await insertCreditConfirmed(
        db,
        (rows) =>
          rows.find(
            (r) => r.txHash !== null && r.txHash.toLowerCase() === args.txHash.toLowerCase(),
          ) ?? null,
        async () => {
          const [insertedRow] = await db
            .insert(schema.credits)
            .values({
              kind: "tip",
              giverFid: caller.fid,
              giverUsername: caller.username,
              giverDisplayName: caller.displayName,
              giverPfpUrl: caller.pfpUrl,
              giverVerified: true,
              recipientFid: recipient.fid,
              recipientUsername: recipient.username,
              recipientDisplayName: recipient.displayName,
              recipientPfpUrl: recipient.pfpUrl,
              category: "tip",
              note: "",
              txHash: args.txHash.toLowerCase(),
              tipToken: args.token,
              tipAmount: args.amount,
              tipAddress: args.toAddress,
            })
            .returning();
          if (!insertedRow) throw new Error("Could not record that tip.");
          return insertedRow;
        },
      );
      if (!confirmed.applied) return { creditId: confirmed.row.id, duplicate: true };
      ctx.invalidateQueries();
      return { creditId: confirmed.row.id, duplicate: false };
    },
  }),

  backfillVerifiedTips: defineAction({
    description:
      "Backfills owner-verified on-chain tips whose recordTip step never landed after the wallets confirmed: two from Dec 14, 2026 (1 USDC each from @bhammond to @warfield and @itsfranco on Base) and one from Dec 27, 2026 (0.25 USDC from @nikkiwordsmith to @mehdi-benembarek). The tip data is fixed in code — nothing caller-supplied is inserted — each entry's giver and recipient profiles are resolved server-side from that entry's own fids exactly like recordTip, and each insert is keyed by its transaction hash under the same one-tip-per-hash guard, so re-running returns alreadyPresent for all of them and inserts nothing.",
    request: z.object({}),
    response: backfillResponse,
    async handler(ctx): Promise<z.infer<typeof backfillResponse>> {
      return runVerifiedTipBackfill(ctx);
    },
  }),

  recordPotContribution: defineAction({
    description:
      "Records one confirmed on-chain contribution to the Weekly Kindness Pot escrow (KindnessPot contract on Base) as a kind 'pot' row, after the contributor's wallet has seen a successful transaction receipt. The contributor's identity comes only from their server-verified Quick Auth token. The weekId must be the current calendar week's Monday 00:00 Asia/Almaty in unix seconds and the escrow must have started (Monday, Dec 21, 2026); a contribution to an already-finalized week is rejected. The tx hash is unique — one row per transaction, so a retry returns the existing row instead of double-counting. Pot rows never count as kindness credits and never affect scores, standings, or Kindness paid.",
    request: z.object({
      auth: authShape,
      txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "That transaction hash doesn't look right."),
      amount: z
        .string()
        .trim()
        .regex(/^\d+(\.\d+)?$/, "That contribution amount doesn't look right.")
        .max(16),
      weekId: z.number().int().positive(),
    }),
    response: writeResponse,
    async handler(ctx, args): Promise<z.infer<typeof writeResponse>> {
      const caller = await resolveCaller(args.auth);
      const db = ctx.db<typeof schema>();

      const existing = await db.select().from(schema.credits);
      const byHash = existing.find(
        (row) => row.txHash !== null && row.txHash.toLowerCase() === args.txHash.toLowerCase(),
      );
      if (byHash) return { creditId: byHash.id, duplicate: true };

      const now = Date.now();
      if (now < WEEKLY_KINDNESS_POT_ESCROW_START_MS) {
        throw new Error(
          "The on-chain pot opens Monday, Dec 21 — contributions aren't being recorded yet.",
        );
      }
      // Contributions land in the CURRENT week's bucket only: the
      // weekId the client passes must be this week's Monday, derived
      // here with the same calendar-week helper the pot ranking
      // uses, so a stale or hand-made weekId can't file a
      // contribution into the wrong week.
      const currentWeekId = Math.floor(calendarWeekRange(now).startMs / 1000);
      if (args.weekId !== currentWeekId) {
        throw new Error(
          "That contribution is for a different week — reopen the app so it records against the current week's pot.",
        );
      }
      const [fin] = await db
        .select()
        .from(schema.potFinalizations)
        .where(eq(schema.potFinalizations.weekId, args.weekId));
      if (fin) {
        throw new Error("This week's pot has already been finalized — contributions are closed.");
      }

      // Through insertCreditConfirmed: the contribution counts
      // only once its row is confirmed present in a fresh read by
      // tx hash — the same presence key the chain sync dedupes on.
      const confirmed = await insertCreditConfirmed(
        db,
        (rows) =>
          rows.find(
            (r) => r.txHash !== null && r.txHash.toLowerCase() === args.txHash.toLowerCase(),
          ) ?? null,
        async () => {
          const [insertedRow] = await db
            .insert(schema.credits)
            .values({
              kind: "pot",
              giverFid: caller.fid,
              giverUsername: caller.username,
              giverDisplayName: caller.displayName,
              giverPfpUrl: caller.pfpUrl,
              giverVerified: true,
              // A contribution is to the pot, not to a person: the
              // contributor fills the recipient snapshot too. getBoard
              // excludes kind "pot" rows from every person aggregate,
              // so this self-snapshot never scores.
              recipientFid: caller.fid,
              recipientUsername: caller.username,
              recipientDisplayName: caller.displayName,
              recipientPfpUrl: caller.pfpUrl,
              category: "pot",
              note: "",
              txHash: args.txHash.toLowerCase(),
              tipToken: "USDC",
              tipAmount: args.amount,
              potWeekId: args.weekId,
            })
            .returning();
          if (!insertedRow) throw new Error("Could not record that contribution.");
          return insertedRow;
        },
      );
      if (!confirmed.applied) return { creditId: confirmed.row.id, duplicate: true };
      ctx.invalidateQueries();
      return { creditId: confirmed.row.id, duplicate: false };
    },
  }),

  markPotFinalized: defineAction({
    description:
      "Marks one Weekly Kindness Pot week as finalized on-chain, after the owner's KindnessPot finalize transaction has confirmed on Base. Only the pot owner (fid 3354673, @bhammond — verified from the Quick Auth token, never from a client-supplied fid) can call it. The week must be an escrow week (its Monday on/after Dec 21, 2026, 00:00 Asia/Almaty) that has fully ended and has not already been finalized; the winners and the exact USDC amount each received are stored verbatim so the pot card can show 'Paid out on-chain' with the transaction. A retry with the same week and transaction hash returns the existing record.",
    request: z.object({
      auth: authShape,
      weekId: z.number().int().positive(),
      txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "That transaction hash doesn't look right."),
      winners: z
        .array(
          z.object({
            fid: z.number().int().positive(),
            address: z
              .string()
              .regex(/^0x[0-9a-fA-F]{40}$/, "That wallet address doesn't look right."),
            amountUsdc: z
              .string()
              .trim()
              .regex(/^\d+(\.\d+)?$/, "That payout amount doesn't look right.")
              .max(16),
          }),
        )
        .min(1)
        .max(3),
    }),
    response: z.object({ ok: z.literal(true), duplicate: z.boolean() }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; duplicate: boolean }> {
      const caller = await resolveCaller(args.auth);
      if (caller.fid !== POT_OWNER_FID) {
        throw new Error("Only the pot owner can finalize a week.");
      }
      const db = ctx.db<typeof schema>();

      const weekStartMs = args.weekId * 1000;
      if (weekStartMs < WEEKLY_KINDNESS_POT_ESCROW_START_MS) {
        throw new Error("That week predates the on-chain pot — it was paid manually.");
      }
      // The weekId must be a real pot-week Monday (the same calendar
      // math as the ranking) and the week must have fully ended.
      if (calendarWeekRange(weekStartMs + 1).startMs !== weekStartMs) {
        throw new Error("That week doesn't line up with a pot week.");
      }
      if (Date.now() < weekStartMs + WEEK_MS) {
        throw new Error("That week hasn't ended yet — finalize it after Sunday night.");
      }

      // The finalization record is written with the same
      // confirm-before-success discipline as the credit writes:
      // the insert is verified in a fresh read (bounded retries)
      // before success returns, and a racing record of the same
      // week + transaction reads back as the duplicate response.
      // Winners' usernames are resolved server-side from their
      // fids for display — the client supplies only fid + address
      // + amount, and a name it made up is never stored — resolved
      // once, lazily, only when this call is about to insert.
      let winners: { fid: number; username: string | null; address: string; amountUsdc: string }[] | null =
        null;
      let weInserted = false;
      for (let attempt = 0; attempt < MUTATE_MAX_ATTEMPTS; attempt += 1) {
        const [existingFin] = await db
          .select()
          .from(schema.potFinalizations)
          .where(eq(schema.potFinalizations.weekId, args.weekId));
        if (existingFin) {
          if (existingFin.txHash.toLowerCase() === args.txHash.toLowerCase()) {
            return { ok: true as const, duplicate: !weInserted };
          }
          throw new Error("That week has already been finalized on-chain.");
        }
        if (!weInserted) {
          if (!winners) {
            winners = [];
            for (const winner of args.winners) {
              const profile = await resolveProfile(winner.fid);
              winners.push({
                fid: winner.fid,
                username: profile?.username ?? null,
                address: winner.address,
                amountUsdc: winner.amountUsdc,
              });
            }
          }
          try {
            await db.insert(schema.potFinalizations).values({
              weekId: args.weekId,
              txHash: args.txHash.toLowerCase(),
              winnersJson: JSON.stringify(winners),
            });
            weInserted = true;
          } catch (err) {
            if (!isUniqueViolation(err)) throw err;
          }
        }
        await mutateSleep(mutateVerifyDelayMs(attempt));
        const [verifyFin] = await db
          .select()
          .from(schema.potFinalizations)
          .where(eq(schema.potFinalizations.weekId, args.weekId));
        if (verifyFin && verifyFin.txHash.toLowerCase() === args.txHash.toLowerCase()) {
          ctx.invalidateQueries();
          return { ok: true as const, duplicate: !weInserted };
        }
      }
      throw new Error(MUTATE_UNCONFIRMED_MESSAGE);
    },
  }),

  setPotContractAddress: defineAction({
    description:
      "Stores the KindnessPot escrow contract's address after the pot owner deploys it from his wallet inside the mini app — the one-time setup that lets the client's escrow mode switch on (together with the escrow-start gate). Only the pot owner (fid 3354673, @bhammond — verified from the Quick Auth token, never from a client-supplied fid) can call it. The address is never taken on the client's word: the server fetches the deployment transaction's receipt from the public Base RPC and stores the address only when the receipt exists, succeeded, and names exactly this address as its contractAddress. Once an address is stored it cannot be replaced from the app — the same address again succeeds idempotently, a different one is rejected.",
    request: z.object({
      auth: authShape,
      address: z
        .string()
        .regex(/^0x[0-9a-fA-F]{40}$/, "That contract address doesn't look right."),
      txHash: z
        .string()
        .regex(/^0x[0-9a-fA-F]{64}$/, "That transaction hash doesn't look right."),
    }),
    response: z.object({
      ok: z.literal(true),
      duplicate: z.boolean(),
      contractAddress: z.string(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; duplicate: boolean; contractAddress: string }> {
      const caller = await resolveCaller(args.auth);
      if (caller.fid !== POT_OWNER_FID) {
        throw new Error("Only the pot owner can set the pot contract address.");
      }
      const db = ctx.db<typeof schema>();

      const existing = await readPotContractAddress(db);
      if (existing) {
        if (existing.toLowerCase() === args.address.toLowerCase()) {
          return { ok: true as const, duplicate: true, contractAddress: existing };
        }
        throw new Error(
          "A pot contract is already set — it can't be replaced from the app.",
        );
      }

      // Verify the deployment on Base before storing anything: the
      // receipt for the submitted transaction must exist, must have
      // succeeded, and must name the submitted address as the
      // contract it created. Anything else — a plain transfer, a
      // failed deployment, a hash that isn't mined yet — stores
      // nothing.
      let receipt: unknown = null;
      try {
        receipt = await baseRpc("eth_getTransactionReceipt", [args.txHash]);
      } catch {
        receipt = null;
      }
      const receiptObj = (receipt ?? null) as {
        status?: unknown;
        contractAddress?: unknown;
      } | null;
      const deployedAddress =
        receiptObj && typeof receiptObj.contractAddress === "string"
          ? receiptObj.contractAddress
          : null;
      if (
        !receiptObj ||
        receiptObj.status !== "0x1" ||
        deployedAddress === null ||
        deployedAddress.toLowerCase() !== args.address.toLowerCase()
      ) {
        throw new Error(
          "That deployment couldn't be verified on Base — the transaction receipt doesn't name this contract address. Nothing was saved.",
        );
      }

      // Store with the same confirm-before-success discipline as
      // the credit writes: the address counts as set only once a
      // fresh read shows it stored (bounded retries, honest throw
      // when it can't be confirmed). A racing store of the same
      // address reads back as the duplicate response; a different
      // address is rejected, exactly as the pre-check above does.
      let weStored = false;
      for (let attempt = 0; attempt < MUTATE_MAX_ATTEMPTS; attempt += 1) {
        const current = await readPotContractAddress(db);
        if (current) {
          if (current.toLowerCase() === args.address.toLowerCase()) {
            if (weStored) ctx.invalidateQueries();
            return { ok: true as const, duplicate: !weStored, contractAddress: current };
          }
          throw new Error(
            "A pot contract is already set — it can't be replaced from the app.",
          );
        }
        if (!weStored) {
          try {
            await db.insert(schema.potSettings).values({
              key: POT_CONTRACT_ADDRESS_KEY,
              value: args.address,
            });
            await db.insert(schema.potSettings).values({
              key: POT_CONTRACT_TX_HASH_KEY,
              value: args.txHash.toLowerCase(),
            });
            weStored = true;
          } catch (err) {
            if (!isUniqueViolation(err)) throw err;
          }
        }
        await mutateSleep(mutateVerifyDelayMs(attempt));
        const verified = await readPotContractAddress(db);
        if (verified && verified.toLowerCase() === args.address.toLowerCase()) {
          ctx.invalidateQueries();
          return { ok: true as const, duplicate: false, contractAddress: args.address };
        }
      }
      throw new Error(MUTATE_UNCONFIRMED_MESSAGE);
    },
  }),
} satisfies ActionsModule;
