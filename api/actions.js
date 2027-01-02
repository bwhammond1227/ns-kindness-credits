import crypto from "node:crypto";
import fs from "node:fs";

// NS Kindness Credits v2 — shared board API (Vercel port).
//
// This is the production server from the hardened v2 build, ported 1:1
// from the artifact's TypeScript actions (server/src/actions.ts in this
// repo is the canonical source; the logic, limits, guard order, and
// error messages below match it exactly). One endpoint:
//
//   POST /api/actions { action: "getBoard" | "searchUsers" |
//                       "getRecipientWallets" | "giveCredit" |
//                       "suggestCategory" | "recordTip" |
//                       "backfillVerifiedTips" |
//                       "recordPotContribution" | "markPotFinalized" |
//                       "setPotContractAddress",
//                       args: {...} }
//
// The board is shared: every credit lives in one server-side store, so
// the feed, standings, scores, and "most thanked this week" are computed
// from the same rows for every viewer. There is no seed or sample data
// anywhere — the board starts empty.
//
// Identity is never taken on the client's word. Every write requires a
// Farcaster Quick Auth token. The server verifies it itself — RS256
// signature against Farcaster's JWKS, issuer / audience / expiry
// checked, audience pinned to ns-kindness-credits.vercel.app — and
// takes the giver's fid from the token's `sub` claim. The giver's
// username / display name / pfp stored with the credit are resolved
// server-side from that verified fid via Warpcast's public
// user-by-fid endpoint. The request carries no giver name fields at
// all, so there is nothing to spoof. There is no preview / typed-name
// fallback: a write without a verified token is rejected, and every
// credit on the board is from a verified giver.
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
// reports for that fid — never invented, guessed, or derived. A tip
// whose destination is one of the giver's own verified addresses is
// rejected as a self-tip.
//
// Anti-spam, all enforced server-side:
// - Nobody can thank themselves (verified fid equality).
// - Idempotency: the client generates one key per form submission; a
//   retried / double-submitted write returns the existing credit
//   instead of inserting a second row.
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
//   from the server runtime, so receipt confirmation stays with the
//   wallet provider, exactly as in the artifact build; the guards
//   above are what the server itself enforces.
//
// Weekly Kindness Pot escrow (from week 1): from Monday Dec 21,
// 2026 the pot lives in the KindnessPot escrow contract on Base
// (contracts/KindnessPot.sol in this repo). Anyone can contribute
// USDC to the current week's bucket on-chain; the app only RECORDS
// contributions after the contributor's wallet has confirmed the
// transaction, as kind "pot" rows in doc.credits (tx hash unique —
// one row per transaction, same guard as tips). Pot rows are not
// kindness credits: buildBoard excludes them from the feed,
// standings, scores, Most Thanked, and Kindness paid, and returns
// them separately as the week's contributor list. That record is
// only the fast path: getBoard also reconciles the list from the
// contract's Contributed events (syncPotContributionsFromChain
// below — an incremental eth_getLogs scan from the doc's stored
// block watermark), so a contribution whose record call never
// landed still appears and the list can't drift from the chain.
// markPotFinalized records a week's on-chain payout after the
// owner's finalize transaction confirms: caller must be the pot
// owner (fid 3354673, @bhammond — the contract's owner is his
// wallet), the week must
// have ended and not already be finalized, and the winners +
// amounts are stored in doc.potFinalizations so the card can show
// "Paid out on-chain". Week 1 (Dec 21–27, 2026) is untouched by all
// of this: Ben-funded, paid manually, exactly as announced.
// setPotContractAddress is the one-time setup that turns the
// escrow on: Ben deploys KindnessPot from his wallet inside the
// mini app (his pot wallet lives only in his Farcaster wallet, so
// there is no external deploy step), then the client reports the
// deployment transaction here. Only the pot owner (fid 3354673,
// from the verified token) can call it; the server verifies on
// Base — via the public RPC's eth_getTransactionReceipt — that
// the transaction really deployed a contract at the submitted
// address before storing it as doc.potContractAddress, and
// buildBoard returns it as kindnessPot.contractAddress. Once set
// it cannot be changed through the API: the same address again is
// an idempotent success, a different one is rejected.
//
// Notifications: notification tokens live in the same JSON doc
// (doc.notificationTokens, keyed by fid). api/webhook.js receives the
// Farcaster client lifecycle events and stores/deletes tokens via the
// loadDoc/saveDoc/applyNotificationEvent exports below; giveCredit
// sends the recipient a notification after a successful write via
// sendCreditNotification (never allowed to fail the credit; a token
// the notification endpoint reports as invalid is deleted, a
// rate-limited one is kept).
//
// Webhook trust boundary: events are accepted ONLY as the signed
// JSON Farcaster Signature envelope (no plain decoded shape), and a
// notification URL is stored — and later sent to — only when it is an
// https URL on Farcaster's own notification endpoint host
// (api.farcaster.xyz, the host in the mini app specification's
// notificationDetails example). The envelope's JFS signature is not
// verified (that needs a hub / key-registry lookup this deployment
// has no key for), so the host pin is what stops a forged event from
// redirecting a member's notifications — giver name, category, note,
// and the member's token — to an attacker-controlled host: a forged
// event can at worst register the genuine endpoint (with a token
// that endpoint itself rejects) or delete a token. Credits and
// identity never depend on the webhook at all.
//
// Storage: one JSON doc at key `kindness-credits:v2`.
//   1. Upstash Redis REST when KV_REST_API_URL / KV_REST_API_TOKEN
//      (or the UPSTASH_REDIS_REST_* names) are set — the store pattern
//      used by the sibling NS apps (Marketplace / Hub Vote /
//      Predictions).
//   2. Vercel Blob (private store, BLOB_READ_WRITE_TOKEN) otherwise.
//   3. In-memory + /tmp file fallback for local dev only.
// Connect one of 1/2 to the Vercel project before launch — without a
// store the board is per-instance memory and not shared.
//
// Write safety (Dec 25, 2026): the doc store can serve a copy that
// is seconds-to-a-minute stale, so a plain load-modify-save from a
// stale snapshot silently erases a concurrent write that already
// confirmed — that race ate a real credit (@bhammond →
// @nikkiwordsmith, Dec 25, 2026: the server returned a creditId,
// the banner showed, and the row was never on the board). Every
// board write now goes through mutateDoc below: load a FRESH doc,
// skip the change if it is already present (idempotency key for
// credits, tx hash for tips / contributions, the stored value for
// the pot contract address), apply it if absent, save, then
// re-load after a short delay and verify the change is actually
// present in the fresh read. If a concurrent writer clobbered it,
// the change is re-applied onto the newest doc and saved again —
// bounded retries with short increasing delays. If the change
// still can't be confirmed, mutateDoc throws, so the action
// returns an honest error instead of a false success. As a
// read-side safety net, buildBoard also dedupes rows that share
// an idempotency key or a tip tx hash (keeping the earliest), so
// a rare double-apply during a repair can never double-count in
// the feed, standings, or pot.
//
// Category suggestions (Dec 27, 2026): members propose new reason
// categories from the Give tab via suggestCategory (Quick Auth
// required, like every write; text trimmed to 2–60 chars; an
// identical repeat from the same fid within 24 hours is
// rejected). Suggestions live in doc.categorySuggestions with the
// suggester's server-resolved identity snapshot, written through
// mutateDoc like every other board write. They are not credits
// and never score. getBoard returns them ONLY to the app owner
// (fid 3354673, proven by a verified Quick Auth token on the
// read); no other caller ever receives the list.

const KEY = "kindness-credits:v2";
const BLOB_PATH = "kindness-credits-v2.json";
const CATEGORIES = ["helped", "intro", "generous", "fixed", "gear", "knowledge", "fed", "day"];
const WEEK_MS = 7 * 24 * 3600 * 1000;
// The UTC instant of 00:00 today in POT_TIME_ZONE (Asia/Almaty) —
// the day boundary for the per-pair daily thank-you limit, derived
// with the same Intl helpers as the pot's calendar week so no fixed
// UTC offset is assumed.
function calendarDayStartMs(nowMs) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: POT_TIME_ZONE,
    year: "numeric",
    month: "numeric",
    day: "numeric"
  });
  const parts = dtf.formatToParts(new Date(nowMs));
  const get = (type) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return wallMidnightToUtcMs(POT_TIME_ZONE, get("year"), get("month"), get("day"));
}
// Weekly Kindness Pot — the single place the pot size lives. Change
// this one constant and the split, the prizes, and the card all
// follow. Display only: the app never custodies money; the owner
// pays winners manually with the existing tip feature.
const WEEKLY_KINDNESS_POT_USDC = 10;
const WEEKLY_KINDNESS_POT_SPLIT = [0.5, 0.3, 0.2];
// The Weekly Kindness Pot runs on a true calendar week in Astana:
// Monday 00:00 through Sunday 23:59, Asia/Almaty. ("Most Thanked
// this week" deliberately keeps its separate trailing-7-day window.)
const POT_TIME_ZONE = "Asia/Almaty";

// How far a time zone's wall clock is ahead of UTC at an instant, in
// ms — derived from Intl formatting so no fixed offset is assumed.
function tzOffsetMs(timeZone, dateMs) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  const parts = dtf.formatToParts(new Date(dateMs));
  const get = (type) => {
    const part = parts.find((p) => p.type === type);
    return part ? Number(part.value) : 0;
  };
  const hourRaw = get("hour");
  const hour = hourRaw === 24 ? 0 : hourRaw;
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    hour,
    get("minute"),
    get("second")
  );
  return asUtc - Math.floor(dateMs / 1000) * 1000;
}

// The UTC instant of 00:00 wall-clock time on a calendar date in a
// time zone. The offset is resolved twice so a zone change at
// midnight still lands on the right instant.
function wallMidnightToUtcMs(timeZone, year, month, day) {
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
function calendarWeekRange(nowMs) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: POT_TIME_ZONE,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short"
  });
  const parts = dtf.formatToParts(new Date(nowMs));
  const getStr = (type) => {
    const part = parts.find((p) => p.type === type);
    return part ? part.value : "";
  };
  const year = Number(getStr("year"));
  const month = Number(getStr("month"));
  const day = Number(getStr("day"));
  const weekdayIndex = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  const daysSinceMonday = weekdayIndex[getStr("weekday")] || 0;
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
    nextMonday.getUTCDate()
  );
  const endMs = nextMs - 1;
  const mdFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: POT_TIME_ZONE,
    month: "numeric",
    day: "numeric"
  });
  const startMd = mdFmt.formatToParts(new Date(startMs));
  const endMd = mdFmt.formatToParts(new Date(endMs));
  const mdGet = (mdParts, type) => {
    const part = mdParts.find((p) => p.type === type);
    return part ? Number(part.value) : 0;
  };
  const startMonth = mdGet(startMd, "month");
  const endMonth = mdGet(endMd, "month");
  const endDay = mdGet(endMd, "day");
  const labelFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: POT_TIME_ZONE,
    month: "short",
    day: "numeric"
  });
  const startLabel = labelFmt.format(new Date(startMs));
  const endLabel = labelFmt.format(new Date(endMs));
  const label =
    startMonth === endMonth
      ? startLabel + "–" + endDay
      : startLabel + " – " + endLabel;
  return { startMs, endMs, label };
}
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
const WEEKLY_KINDNESS_POT_START_MS = wallMidnightToUtcMs(
  POT_TIME_ZONE,
  2026,
  12,
  21
);
const WEEKLY_KINDNESS_POT_START_LABEL = "Monday, Dec 21";
const WEEKLY_KINDNESS_POT_STARTS_LABEL = "Starts Monday, Dec 21";
// Weekly Kindness Pot escrow start — from Monday, Dec 21, 2026
// (00:00 Asia/Almaty = 2026-12-20T19:00:00.000Z) the pot is the
// on-chain KindnessPot escrow: anyone can contribute USDC to the
// current week's bucket and the owner finalizes each week on-chain.
// The escrow was originally scheduled to start with week 2
// (Dec 28), but Ben switched it on during week 1 (Dec 22, 2026),
// so the escrow start is the same instant as the pot start.
// Computed with the same Intl wall-midnight helper as the pot
// start, so the two gates can never disagree about the calendar.
const WEEKLY_KINDNESS_POT_ESCROW_START_MS = wallMidnightToUtcMs(
  POT_TIME_ZONE,
  2026,
  12,
  21
);
// The pot owner's Farcaster fid (@bhammond). The KindnessPot
// contract's owner is his wallet (0x222f…3969, his verified Farcaster
// wallet); markPotFinalized accepts calls only from this fid.
const POT_OWNER_FID = 3354673;
// Pot winner exclusions, by week: a pot week's weekId (its Monday
// 00:00 Asia/Almaty as unix seconds) mapped to the fids that cannot
// win that week's pot. Exactly one entry: week 1 (Dec 21–27, 2026)
// excludes fid 37 (@balajis.eth), at Ben's request. buildPotLeaders
// drops an excluded fid from that week's leaders before ranking, so
// the finalize winner list — which derives from those leaders —
// excludes him too. The exclusion is pot-only: his credits still
// count in standings, scores, Most Thanked, the feed, and Kindness
// paid. Every other week has no exclusions.
const POT_WEEK_EXCLUDED_FIDS = {
  1797793200: [37]
};
// Purple-flag pot eligibility, from week 2 onward: from the week
// whose weekId is 1798398000 (Dec 28, 2026 – Jan 3, 2027) the pot
// counts a credit only when BOTH sides of it carry the verified
// Network School flag — the Farcaster profile field
// profile.networkSchool === true, read per fid from Warpcast's
// public user-by-fid endpoint. The recipient side: buildPotLeaders
// drops a recipient whose resolved status is "not flagged" before
// ranking, alongside the per-week exclusions above, so they can
// neither place nor appear in the finalize list, which derives
// from the leaders. The giver side: the pot counting itself skips
// a credit whose GIVER's resolved status is "not flagged", so an
// unflagged member's thank-you still counts in standings, scores,
// Most Thanked, the feed, and Kindness paid, but adds nothing to
// anyone's pot total. The rule is pot-only, and week 1 (weekId
// 1797793200, already finalized and paid) is never re-filtered on
// either side. Resolved statuses are cached per fid on the board
// doc (doc.nsFlagByFid — { [fid]: { flagged, checkedAt } }),
// refreshed after 24 hours; resolvePotNsFlags below fills the
// cache for the fids actually in contention — the recipients of
// in-week credits and the givers of those same credits — before
// the board is built. A failed lookup keeps the last known status,
// and a fid with no resolved status yet stays eligible for that
// read — a Warpcast outage can never break or distort the board —
// and is retried on a later read.
const POT_NS_FLAG_RULE_START_WEEK_ID = 1798398000;
const POT_NS_FLAG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const POT_NS_FLAG_LOOKUP_TIMEOUT_MS = 2500;
const POT_NS_FLAG_LOOKUP_CONCURRENCY = 4;
// Pot contributor chain sync (see syncPotContributionsFromChain
// below): keccak256("Contributed(uint256,address,uint256)") — the
// KindnessPot contract's contribution event topic; the block its
// deployment transaction was mined in (receipt read from Base on
// Dec 22, 2026), where the first scan starts; and the scan tuning
// (chunked eth_getLogs, per-run cap, 2-block confirmation lag,
// per-process throttle).
const POT_CONTRIBUTED_EVENT_TOPIC =
  "0xb2ed2e021651f85a4754a44651fc09ac5141bc0329ce4dfe8dd712a5d04a8b39";
const POT_CONTRACT_DEPLOY_BLOCK = 73686270;
const POT_SYNC_CHUNK_BLOCKS = 2000;
const POT_SYNC_MAX_CHUNKS = 12;
const POT_SYNC_CONFIRMATIONS = 2;
const POT_SYNC_THROTTLE_MS = 20 * 1000;
const POT_SYNC_MAX_PROFILE_LOOKUPS = 20;
const POT_ADDRESS_BOOK_TTL_MS = 10 * 60 * 1000;
const DUPLICATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_PER_HOUR = 20;
const PAIR_LIMIT_PER_DAY = 5;
const HANDLE_PATTERN = /^[A-Za-z0-9._-]+$/;
const ETH_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

// Keeps only well-formed Ethereum addresses from a Warpcast payload,
// de-duplicated case-insensitively, order preserved.
function sanitizeEthAddresses(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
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

function seed() {
  return {
    credits: [],
    seq: 0,
    notificationTokens: {},
    potFinalizations: [],
    potContractAddress: null,
    potContractTxHash: null,
    potChainSyncLastBlock: null,
    categorySuggestions: [],
    nsFlagByFid: {}
  };
}

// Older stored docs predate notifications — fill in any missing
// fields so the board and the token store always have their shape.
function normalizeDoc(doc) {
  if (!doc || typeof doc !== "object") return seed();
  if (!Array.isArray(doc.credits)) doc.credits = [];
  if (typeof doc.seq !== "number") doc.seq = doc.credits.length;
  if (!doc.notificationTokens || typeof doc.notificationTokens !== "object") {
    doc.notificationTokens = {};
  }
  if (!Array.isArray(doc.potFinalizations)) doc.potFinalizations = [];
  if (typeof doc.potContractAddress !== "string") doc.potContractAddress = null;
  if (typeof doc.potContractTxHash !== "string") doc.potContractTxHash = null;
  if (typeof doc.potChainSyncLastBlock !== "number") doc.potChainSyncLastBlock = null;
  if (!Array.isArray(doc.categorySuggestions)) doc.categorySuggestions = [];
  if (
    !doc.nsFlagByFid ||
    typeof doc.nsFlagByFid !== "object" ||
    Array.isArray(doc.nsFlagByFid)
  ) {
    doc.nsFlagByFid = {};
  }
  return doc;
}

// ---------- storage ----------
function redisEnv() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : null;
}

async function redisCmd(env, cmd) {
  const r = await fetch(env.url, {
    method: "POST",
    headers: { Authorization: "Bearer " + env.token, "Content-Type": "application/json" },
    body: JSON.stringify(cmd)
  });
  if (!r.ok) throw new Error("redis " + r.status);
  return r.json();
}

function blobToken() {
  return process.env.BLOB_READ_WRITE_TOKEN || null;
}

function blobStoreId(token) {
  return String(token).split("_")[3] || "";
}

async function blobRead(token) {
  // Cache-buster: the private blob read can serve a stale copy of
  // the doc for a while after an overwrite, which made mutateDoc's
  // confirm-by-reread fail on writes that had actually landed
  // (Dec 27, 2026 — a confirmed tip reported as unrecordable). A
  // unique query string on every read keeps each read from being
  // served a cached copy; cache: "no-store" stays as well.
  const bust = "?t=" + Date.now() + "-" + Math.random().toString(36).slice(2);
  const r = await fetch(
    "https://" + blobStoreId(token) + ".private.blob.vercel-storage.com/" + BLOB_PATH + bust,
    {
      headers: { Authorization: "Bearer " + token },
      cache: "no-store"
    }
  );
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("blob read " + r.status);
  return r.text();
}

async function blobWrite(token, text) {
  const r = await fetch("https://blob.vercel-storage.com/" + BLOB_PATH, {
    method: "PUT",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "x-add-random-suffix": "0",
      "x-allow-overwrite": "1",
      "x-vercel-blob-access": "private",
      "Cache-Control": "no-store"
    },
    body: text
  });
  if (!r.ok) throw new Error("blob write " + r.status);
  return r.json();
}

let memDoc = null;
export async function loadDoc() {
  const env = redisEnv();
  if (env) {
    const out = await redisCmd(env, ["GET", KEY]);
    if (out && out.result) {
      try { return normalizeDoc(JSON.parse(out.result)); } catch (e) { /* fall through to seed */ }
    }
    const doc = seed();
    await redisCmd(env, ["SET", KEY, JSON.stringify(doc)]);
    return doc;
  }
  const token = blobToken();
  if (token) {
    const text = await blobRead(token);
    if (text) {
      try { return normalizeDoc(JSON.parse(text)); } catch (e) { /* fall through to seed */ }
    }
    const doc = seed();
    await blobWrite(token, JSON.stringify(doc));
    return doc;
  }
  if (!memDoc) {
    try {
      memDoc = JSON.parse(fs.readFileSync("/tmp/ns-kindness-credits-v2.json", "utf8"));
    } catch (e) {
      memDoc = seed();
    }
  }
  return normalizeDoc(memDoc);
}

export async function saveDoc(doc) {
  const env = redisEnv();
  if (env) {
    await redisCmd(env, ["SET", KEY, JSON.stringify(doc)]);
    return;
  }
  const token = blobToken();
  if (token) {
    await blobWrite(token, JSON.stringify(doc));
    return;
  }
  memDoc = doc;
  try {
    fs.writeFileSync("/tmp/ns-kindness-credits-v2.json", JSON.stringify(doc));
  } catch (e) { /* in-memory only */ }
}

// ---------- write safety: mutateDoc ----------
// The one safe way to change the shared doc (see the header's
// write-safety note). Callers describe their change as two
// functions over a doc:
//   findPresent(doc) → the stored row / value proving the change
//     is already in the doc, or null when it is absent. Credits
//     are found by idempotency key, tips and pot contributions by
//     tx hash, the pot contract address by its stored value.
//   applyChange(doc) → mutates the doc to add the change and
//     returns a result value (usually the new row). It re-runs on
//     every attempt against the freshest doc, so any validation
//     that reads the doc belongs inside it. It may be async.
// mutateDoc loads a fresh doc; when the change is already present
// it returns without saving ({ applied: false } — the caller maps
// that to its duplicate response). Otherwise it applies the
// change, saves, waits a short delay, and re-loads to verify the
// change survived in a fresh read. A failed verification means a
// concurrent writer saved a stale snapshot over this one, so the
// loop re-applies onto the newest doc — up to MUTATE_MAX_ATTEMPTS
// attempts with short increasing delays. When no attempt can be
// confirmed it throws: the caller surfaces an honest error rather
// than a success the board can't back up. Resolves
// { doc, present, result, applied } — `doc` is the fresh doc the
// change was confirmed in, `present` is findPresent's value from
// that doc, `result` is the last applyChange return value (null
// when the change was already present before this call), and
// `applied` says whether THIS call put the change there. The
// optional third argument swaps the store (the write-safety test
// harness drives it with a fake store whose reads can be forced
// stale); production callers omit it.
const MUTATE_MAX_ATTEMPTS = 8;
const MUTATE_VERIFY_DELAYS_MS = [200, 400, 800, 1500, 3000, 5000, 8000, 12000];
const MUTATE_UNCONFIRMED_MESSAGE =
  "That save couldn't be confirmed on the shared board — it may still land, so check the board before trying again.";

function mutateSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function mutateDoc(findPresent, applyChange, store) {
  const load = store && store.load ? store.load : loadDoc;
  const save = store && store.save ? store.save : saveDoc;
  let result = null;
  for (let attempt = 0; attempt < MUTATE_MAX_ATTEMPTS; attempt += 1) {
    const doc = normalizeDoc(await load());
    const present = findPresent(doc);
    if (present) return { doc, present, result, applied: result !== null };
    result = await applyChange(doc);
    await save(doc);
    await mutateSleep(
      MUTATE_VERIFY_DELAYS_MS[
        Math.min(attempt, MUTATE_VERIFY_DELAYS_MS.length - 1)
      ]
    );
    const fresh = normalizeDoc(await load());
    const confirmed = findPresent(fresh);
    if (confirmed) return { doc: fresh, present: confirmed, result, applied: true };
  }
  throw new Error(MUTATE_UNCONFIRMED_MESSAGE);
}

// Read-side safety net for the board: rows that share an
// idempotency key, or share a tip / contribution tx hash, are one
// logical write stored twice (a repair inside mutateDoc can
// re-apply a change whose first save actually landed but whose
// verification read was served stale). The board counts each
// logical write once — the earliest stored row wins — so a
// double-apply can never double-count in the feed, standings,
// scores, or pot. Rows with neither key always pass through.
function dedupeCreditRows(rows) {
  const seenKeys = new Set();
  const seenHashes = new Set();
  const dropped = new Set();
  const byEarliest = rows
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  for (const row of byEarliest) {
    const key = row.idempotencyKey ? String(row.idempotencyKey) : null;
    const hash = row.txHash ? String(row.txHash).toLowerCase() : null;
    if ((key && seenKeys.has(key)) || (hash && seenHashes.has(hash))) {
      dropped.add(row);
      continue;
    }
    if (key) seenKeys.add(key);
    if (hash) seenHashes.add(hash);
  }
  return rows.filter((row) => !dropped.has(row));
}

// ---------- identity ----------
// Quick Auth verification (same checks as the artifact build): the
// token is a JWT issued by https://auth.farcaster.xyz, signed RS256.
// JWKS is cached for an hour; a kid miss forces one refetch for key
// rotation. Issuer / audience / expiry are checked, the signature is
// verified with Node's built-in crypto, and the fid comes from `sub`.
const QA_ISSUER = "https://auth.farcaster.xyz";
const QA_JWKS_URL = QA_ISSUER + "/.well-known/jwks.json";
// Quick Auth tokens are scoped to the app domain in the `aud` claim.
// Production pins the audience to ns-kindness-credits.vercel.app: a
// token minted for any other domain is rejected, even when its issuer,
// expiry, and signature are otherwise valid.
const QA_AUDIENCE = "ns-kindness-credits.vercel.app";
let jwksCache = { keys: null, fetchedAt: 0 };
const JWKS_TTL_MS = 60 * 60 * 1000;

async function fetchJwks(force) {
  if (!force && jwksCache.keys && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS) {
    return jwksCache.keys;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(QA_JWKS_URL, { signal: ctrl.signal });
    if (!res.ok) return jwksCache.keys;
    const data = await res.json();
    if (data && Array.isArray(data.keys) && data.keys.length > 0) {
      jwksCache = { keys: data.keys, fetchedAt: Date.now() };
    }
  } catch (e) {
    /* keep any cached keys */
  } finally {
    clearTimeout(timer);
  }
  return jwksCache.keys;
}

function b64urlJson(part) {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch (e) {
    return null;
  }
}

// Returns the verified fid from a Quick Auth token, or null when the
// token is malformed, expired, wrong-issuer, wrong-audience, or badly
// signed.
async function verifyQuickAuthToken(token) {
  if (typeof token !== "string" || !token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const header = b64urlJson(parts[0]);
  const payload = b64urlJson(parts[1]);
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
  let jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  if (!jwk && header.kid) {
    keys = await fetchJwks(true);
    if (!keys) return null;
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk && !header.kid && keys.length === 1) jwk = keys[0];
  if (!jwk || jwk.kty !== "RSA" || !jwk.n || !jwk.e) return null;

  let keyObj;
  try {
    keyObj = crypto.createPublicKey({ key: jwk, format: "jwk" });
  } catch (e) { return null; }
  let ok = false;
  try {
    ok = crypto.verify(
      "RSA-SHA256",
      Buffer.from(parts[0] + "." + parts[1]),
      keyObj,
      Buffer.from(parts[2], "base64url")
    );
  } catch (e) { ok = false; }
  return ok ? fid : null;
}

// Resolves the public profile for a fid from Warpcast's public
// user-by-fid endpoint. Returns null only when the account doesn't
// exist (404); on a network failure returns a fid-only profile so a
// verified write never hangs or dies on the lookup (the row is
// labelled "Farcaster member #<fid>" until a later write resolves
// the name).
async function resolveProfile(fid) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch("https://api.warpcast.com/v2/user-by-fid?fid=" + fid, {
      headers: { accept: "application/json" },
      signal: ctrl.signal
    });
    if (res.status === 404) return null;
    if (!res.ok)
      return { fid, username: null, displayName: null, pfpUrl: null, verifiedEthAddresses: [] };
    const data = await res.json();
    const user = data && data.result && data.result.user;
    if (!user) return null;
    return {
      fid,
      username:
        typeof user.username === "string" && HANDLE_PATTERN.test(user.username)
          ? user.username
          : null,
      displayName:
        typeof user.displayName === "string" && user.displayName.trim()
          ? user.displayName.trim().slice(0, 80)
          : null,
      pfpUrl:
        user.pfp && typeof user.pfp.url === "string" && user.pfp.url.startsWith("https://")
          ? user.pfp.url.slice(0, 500)
          : null,
      verifiedEthAddresses: sanitizeEthAddresses(
        data.result.extras ? data.result.extras.ethWallets : null
      )
    };
  } catch (e) {
    return { fid, username: null, displayName: null, pfpUrl: null, verifiedEthAddresses: [] };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- pot purple-flag eligibility ----------
// The cached flag status for a fid, or null when no status has
// been resolved yet. A status counts as resolved whenever its
// `flagged` is a real boolean — even a stale one: a failed refresh
// keeps the last known status (see resolvePotNsFlags).
function potNsFlagCacheEntry(doc, fid) {
  const entry = (doc.nsFlagByFid || {})[String(fid)];
  if (!entry || typeof entry !== "object" || typeof entry.flagged !== "boolean") {
    return null;
  }
  return entry;
}

// The fids actually in contention for a flag-filtered pot week:
// every recipient with at least one received credit inside the
// current week's window, plus the previous week's window when
// that week is a flag-filtered escrow week (its leaders drive the
// finalize list) — and, for those same in-week credits to those
// recipients, every GIVER fid, because a credit counts toward the
// pot only when its giver is flagged too. Weeks before the rule
// starts contribute nobody, so week 1 never triggers a lookup.
function potNsFlagCandidateFids(doc) {
  const now = Date.now();
  if (now < WEEKLY_KINDNESS_POT_START_MS) return [];
  const potWeek = calendarWeekRange(now);
  const weeks = [];
  if (Math.floor(potWeek.startMs / 1000) >= POT_NS_FLAG_RULE_START_WEEK_ID) {
    weeks.push({
      startMs: Math.max(potWeek.startMs, WEEKLY_KINDNESS_POT_START_MS),
      endMs: potWeek.endMs
    });
  }
  const prevPotWeek = calendarWeekRange(potWeek.startMs - 1);
  if (
    prevPotWeek.startMs >= WEEKLY_KINDNESS_POT_ESCROW_START_MS &&
    Math.floor(prevPotWeek.startMs / 1000) >= POT_NS_FLAG_RULE_START_WEEK_ID
  ) {
    weeks.push({
      startMs: Math.max(prevPotWeek.startMs, WEEKLY_KINDNESS_POT_START_MS),
      endMs: prevPotWeek.endMs
    });
  }
  if (weeks.length === 0) return [];
  const fids = new Set();
  for (const row of dedupeCreditRows(doc.credits)) {
    if (row.kind === "pot") continue;
    if (!Number.isInteger(row.recipientFid) || row.recipientFid <= 0) continue;
    const inWindow = weeks.some(
      (week) => row.createdAt >= week.startMs && row.createdAt <= week.endMs
    );
    if (!inWindow) continue;
    fids.add(row.recipientFid);
    if (Number.isInteger(row.giverFid) && row.giverFid > 0) {
      fids.add(row.giverFid);
    }
  }
  return Array.from(fids).sort((a, b) => a - b);
}

// One flag lookup against Warpcast's public user-by-fid endpoint:
// true when the profile carries networkSchool === true, false when
// the account resolves without the flag, and null when the lookup
// itself failed (network error, timeout, non-OK or malformed
// response) — null is never stored, so the fid keeps its last known
// status, or stays eligible when it has none, and is retried on a
// later read.
async function fetchNetworkSchoolFlag(fid) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), POT_NS_FLAG_LOOKUP_TIMEOUT_MS);
  try {
    const res = await fetch("https://api.warpcast.com/v2/user-by-fid?fid=" + fid, {
      headers: { accept: "application/json" },
      signal: ctrl.signal
    });
    if (!res.ok) return null;
    const data = await res.json();
    const user = data && data.result && data.result.user;
    if (!user || typeof user !== "object") return null;
    return !!(user.profile && user.profile.networkSchool === true);
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Resolves flag statuses for a list of fids with bounded
// concurrency. Only successful lookups land in the returned map.
async function lookupNetworkSchoolFlags(fids) {
  const resolved = new Map();
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < fids.length) {
      const fid = fids[nextIndex];
      nextIndex += 1;
      const flagged = await fetchNetworkSchoolFlag(fid);
      if (flagged !== null) resolved.set(fid, flagged);
    }
  };
  const workerCount = Math.min(POT_NS_FLAG_LOOKUP_CONCURRENCY, fids.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return resolved;
}

// Fills doc.nsFlagByFid for the pot contenders whose cached status
// is missing or older than the TTL, and persists the fresh results
// through mutateDoc — the same safe save path as every other board
// write, so a cache refresh can never clobber a concurrent credit.
// Nothing here may fail the board: any error leaves the doc's last
// known statuses in place (freshly resolved ones are still applied
// to the in-memory doc for this read) and the next read retries.
async function resolvePotNsFlags(doc) {
  normalizeDoc(doc);
  const candidateFids = potNsFlagCandidateFids(doc);
  if (candidateFids.length === 0) return;
  const now = Date.now();
  const staleFids = candidateFids.filter((fid) => {
    const entry = potNsFlagCacheEntry(doc, fid);
    return !(
      entry &&
      typeof entry.checkedAt === "number" &&
      now - entry.checkedAt < POT_NS_FLAG_CACHE_TTL_MS
    );
  });
  if (staleFids.length === 0) return;
  let resolved = null;
  try {
    resolved = await lookupNetworkSchoolFlags(staleFids);
  } catch (e) {
    resolved = null;
  }
  if (!resolved || resolved.size === 0) return;
  const checkedAt = Date.now();
  const updates = {};
  for (const [fid, flagged] of resolved) {
    updates[String(fid)] = { flagged, checkedAt };
  }
  // A stored entry stamped at or after this run's checkedAt is
  // newer than anything this run learned and always wins.
  const hasCurrentEntries = (d) =>
    Object.keys(updates).every((fidKey) => {
      const stored = d.nsFlagByFid[fidKey];
      return (
        stored &&
        typeof stored.checkedAt === "number" &&
        stored.checkedAt >= checkedAt
      );
    });
  try {
    const outcome = await mutateDoc(
      (d) => {
        normalizeDoc(d);
        return hasCurrentEntries(d) ? updates : null;
      },
      (d) => {
        normalizeDoc(d);
        for (const fidKey of Object.keys(updates)) {
          const stored = d.nsFlagByFid[fidKey];
          if (
            stored &&
            typeof stored.checkedAt === "number" &&
            stored.checkedAt >= checkedAt
          ) {
            continue;
          }
          d.nsFlagByFid[fidKey] = { ...updates[fidKey] };
        }
        return updates;
      }
    );
    doc.nsFlagByFid = outcome.doc.nsFlagByFid;
  } catch (e) {
    doc.nsFlagByFid = { ...doc.nsFlagByFid, ...updates };
  }
}

// Turns a write's auth payload into a caller identity. The token is
// the only way in: a token that fails verification is a hard
// rejection.
async function resolveCaller(auth) {
  const token = auth && typeof auth.token === "string" ? auth.token.trim() : "";
  if (!token || token.length > 4096) {
    throw new Error(
      "That Farcaster sign-in couldn't be verified. Reopen the app inside Farcaster and try again."
    );
  }
  const fid = await verifyQuickAuthToken(token);
  if (fid === null) {
    throw new Error(
      "That Farcaster sign-in couldn't be verified. Reopen the app inside Farcaster and try again."
    );
  }
  const profile = await resolveProfile(fid);
  return {
    fid,
    username: profile ? profile.username : null,
    displayName: profile ? profile.displayName : null,
    pfpUrl: profile ? profile.pfpUrl : null,
    verifiedEthAddresses: profile ? profile.verifiedEthAddresses : []
  };
}

// ---------- user search (recipient picker) ----------
const searchCache = new Map();
const SEARCH_CACHE_TTL_MS = 60 * 1000;

async function searchFarcasterUsers(query) {
  const key = query.toLowerCase();
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL_MS) return cached.users;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(
      "https://client.warpcast.com/v2/search-users?q=" + encodeURIComponent(query) + "&limit=8",
      { headers: { accept: "application/json" }, signal: ctrl.signal }
    );
    if (!res.ok) return cached ? cached.users : [];
    const data = await res.json();
    const rawUsers = (data && data.result && data.result.users) || [];
    const users = [];
    for (const u of rawUsers) {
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
          u.pfp && typeof u.pfp.url === "string" && u.pfp.url.startsWith("https://")
            ? u.pfp.url.slice(0, 500)
            : null,
        // The search payload carries no wallet data; verified
        // addresses are fetched per picked recipient via
        // getRecipientWallets (the user-by-fid lookup).
        verifiedEthAddresses: []
      });
    }
    if (searchCache.size > 100) searchCache.clear();
    searchCache.set(key, { at: Date.now(), users });
    return users;
  } catch (e) {
    return cached ? cached.users : [];
  } finally {
    clearTimeout(timer);
  }
}

// ---------- board computation ----------
function giverKey(row) {
  // Every writable row carries a verified giver fid. The legacy branch
  // only aggregates rows written before the production hardening (none
  // exist on the production board, which starts empty).
  return row.giverFid !== null && row.giverFid !== undefined
    ? "fid:" + row.giverFid
    : "legacy:" + String(row.giverUsername || "").toLowerCase();
}

function personFrom(map, key, seed) {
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
  const person = Object.assign({}, seed, {
    received: 0,
    given: 0,
    receivedThisWeek: 0,
    givenThisWeek: 0,
    score: 1000,
    tippedEth: "0",
    tippedUsdc: "0"
  });
  map.set(key, person);
  return person;
}

// ---------- tip totals (exact decimal arithmetic) ----------
// Tip amounts are stored as decimal strings ("5", "0.005"). Totals are
// accumulated as BigInt units at 10^-18 scale — finer than either
// asset's on-chain precision (ETH 18, USDC 6) — and formatted back to
// a plain decimal string with trailing zeros trimmed, so sums never
// pick up floating-point dust. A malformed stored amount contributes
// nothing (recordTip's validation only accepts ^\d+(\.\d+)?$).
const TIP_SCALE = 10n ** 18n;

function addTipAmount(totalUnits, amount) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(amount).trim());
  if (!match) return totalUnits;
  const whole = BigInt(match[1] || "0");
  const fracDigits = (match[2] || "").slice(0, 18).padEnd(18, "0");
  return totalUnits + whole * TIP_SCALE + BigInt(fracDigits);
}

function formatTipUnits(units) {
  const whole = units / TIP_SCALE;
  const frac = units % TIP_SCALE;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(18, "0").replace(/0+$/, "");
  return whole.toString() + "." + fracStr;
}

function buildBoard(doc, viewerFid) {
  // Dedupe first (see dedupeCreditRows): every count below — feed,
  // standings, scores, pot, Kindness paid — is computed from the
  // deduped rows, so a double-stored write counts exactly once.
  const rows = dedupeCreditRows(doc.credits).sort((a, b) => b.createdAt - a.createdAt);
  // Category suggestions are OWNER-ONLY: the field is included
  // only when the caller proved (verified Quick Auth token) they
  // are the app owner (fid 3354673). Everyone else's board never
  // carries the list. Newest first.
  const categorySuggestions =
    viewerFid === POT_OWNER_FID
      ? (doc.categorySuggestions || [])
          .slice()
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((s) => ({
            id: s.id,
            fid: s.fid,
            username: s.username !== undefined ? s.username : null,
            displayName: s.displayName !== undefined ? s.displayName : null,
            text: s.text,
            createdAt: new Date(s.createdAt).toISOString()
          }))
      : undefined;
  const now = Date.now();
  const weekStart = now - WEEK_MS;
  // The pot's calendar week (Mon 00:00 – Sun 23:59, Asia/Almaty),
  // computed separately from the trailing-7-day window above, which
  // only "Most Thanked this week" uses. Before
  // WEEKLY_KINDNESS_POT_START_MS the pot has not started: the
  // card describes the first pot week (the week containing the
  // start, Dec 21–27) and no credit counts toward it yet.
  const potHasStarted = now >= WEEKLY_KINDNESS_POT_START_MS;
  const potWeek = potHasStarted
    ? calendarWeekRange(now)
    : calendarWeekRange(WEEKLY_KINDNESS_POT_START_MS);
  const potEffectiveStartMs = Math.max(
    potWeek.startMs,
    WEEKLY_KINDNESS_POT_START_MS
  );
  // The previous calendar week, for the escrow finalize flow: the
  // week that has just ended is the one containing the instant just
  // before this week's Monday. It only becomes a finalizable escrow
  // week when its own start is on/after the escrow start (week 1,
  // Dec 21–27, was manual — it is never surfaced as lastWeek).
  const prevPotWeek = calendarWeekRange(potWeek.startMs - 1);
  const prevPotEffectiveStartMs = Math.max(
    prevPotWeek.startMs,
    WEEKLY_KINDNESS_POT_START_MS
  );
  const prevWeekIsEscrowWeek =
    potHasStarted && prevPotWeek.startMs >= WEEKLY_KINDNESS_POT_ESCROW_START_MS;

  const people = new Map();
  // Pot standings for the calendar week only: how many credits each
  // person received inside it, and the earliest of those — the pot's
  // tie-breaker (who was thanked first in the week ranks ahead).
  const potReceivedCount = new Map();
  const potEarliestReceived = new Map();
  // The same pair of maps for the previous week (escrow finalize).
  const prevPotReceivedCount = new Map();
  const prevPotEarliestReceived = new Map();
  // Recorded escrow contributions (kind "pot" rows) are not credits:
  // collected here and returned separately, never aggregated.
  const potContributionRows = [];
  // Tip totals in BigInt units, per giver and for the whole board.
  const tippedUnits = new Map();
  let communityEth = 0n;
  let communityUsdc = 0n;
  let tipCount = 0;
  for (const row of rows) {
    if (row.kind === "pot") {
      potContributionRows.push(row);
      continue;
    }
    const thisWeek = row.createdAt >= weekStart;
    const gKey = giverKey(row);
    const giver = personFrom(people, gKey, {
      key: gKey,
      fid: row.giverFid !== undefined ? row.giverFid : null,
      username: row.giverUsername,
      displayName: row.giverDisplayName,
      pfpUrl: row.giverPfpUrl,
      verified: !!row.giverVerified
    });
    giver.given += 1;
    if (thisWeek) giver.givenThisWeek += 1;
    if (row.kind === "tip" && row.tipAmount && row.tipToken) {
      tipCount += 1;
      const mine = tippedUnits.get(gKey) || { eth: 0n, usdc: 0n };
      if (row.tipToken === "ETH") {
        mine.eth = addTipAmount(mine.eth, row.tipAmount);
        communityEth = addTipAmount(communityEth, row.tipAmount);
      } else if (row.tipToken === "USDC") {
        mine.usdc = addTipAmount(mine.usdc, row.tipAmount);
        communityUsdc = addTipAmount(communityUsdc, row.tipAmount);
      }
      tippedUnits.set(gKey, mine);
    }
    const rKey = "fid:" + row.recipientFid;
    const recipient = personFrom(people, rKey, {
      key: rKey,
      fid: row.recipientFid,
      username: row.recipientUsername,
      displayName: row.recipientDisplayName,
      pfpUrl: row.recipientPfpUrl,
      verified: true
    });
    recipient.received += 1;
    if (thisWeek) {
      recipient.receivedThisWeek += 1;
    }
    // Purple-flag giver gate (flag-gated weeks only — week 2
    // onward): a credit counts toward the pot only when its
    // giver's resolved flag status is not "not flagged". A giver
    // with no resolved status yet keeps the credit counting for
    // this read (fail-open — see resolvePotNsFlags). Week 1 is not
    // flag-gated, so its counting is exactly as before. The
    // recipient-side gate lives in buildPotLeaders below;
    // standings, scores, Most Thanked, and Kindness paid above
    // count every credit regardless.
    const giverFlagEntry = potNsFlagCacheEntry(doc, row.giverFid);
    const giverFlaggedOut = !!giverFlagEntry && giverFlagEntry.flagged === false;
    if (potHasStarted && row.createdAt >= potEffectiveStartMs && row.createdAt <= potWeek.endMs) {
      const weekFlagGated =
        Math.floor(potWeek.startMs / 1000) >= POT_NS_FLAG_RULE_START_WEEK_ID;
      if (!weekFlagGated || !giverFlaggedOut) {
        potReceivedCount.set(rKey, (potReceivedCount.get(rKey) || 0) + 1);
        const prevEarliest = potEarliestReceived.get(rKey);
        if (prevEarliest === undefined || row.createdAt < prevEarliest) {
          potEarliestReceived.set(rKey, row.createdAt);
        }
      }
    }
    if (potHasStarted && row.createdAt >= prevPotEffectiveStartMs && row.createdAt <= prevPotWeek.endMs) {
      const prevWeekFlagGated =
        Math.floor(prevPotWeek.startMs / 1000) >= POT_NS_FLAG_RULE_START_WEEK_ID;
      if (!prevWeekFlagGated || !giverFlaggedOut) {
        prevPotReceivedCount.set(rKey, (prevPotReceivedCount.get(rKey) || 0) + 1);
        const prevEarliest = prevPotEarliestReceived.get(rKey);
        if (prevEarliest === undefined || row.createdAt < prevEarliest) {
          prevPotEarliestReceived.set(rKey, row.createdAt);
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
  const standings = Array.from(people.values()).sort(
    (a, b) => b.score - a.score || b.received - a.received || b.given - a.given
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
      count: p.receivedThisWeek
    }));
  const potPrizesUsdc = WEEKLY_KINDNESS_POT_SPLIT.map(
    (share) => Math.round(WEEKLY_KINDNESS_POT_USDC * share * 100) / 100
  );
  // Top 3 by credits received in a pot week, ties broken by earliest
  // received in that week. The same builder serves the current week
  // and the previous (finalize) week. Fids excluded for the week
  // (POT_WEEK_EXCLUDED_FIDS, keyed by the week's weekId) are dropped
  // before ranking, so they can neither place nor be finalized.
  // From week 2 onward (weekId >= POT_NS_FLAG_RULE_START_WEEK_ID) a
  // recipient whose resolved purple-flag status is "not flagged" is
  // dropped the same way, before ranking; a fid with no resolved
  // status yet stays eligible (benefit of the doubt — see
  // resolvePotNsFlags). The counts themselves already exclude
  // credits from resolved-not-flagged givers for those weeks (see
  // the counting loop above). Week 1 predates the rule and is never
  // re-filtered on either side.
  const buildPotLeaders = (countMap, earliestMap, weekStartMs) => {
    const weekIdSec = Math.floor(weekStartMs / 1000);
    const excludedFids = POT_WEEK_EXCLUDED_FIDS[weekIdSec] || [];
    const flagRuleApplies = weekIdSec >= POT_NS_FLAG_RULE_START_WEEK_ID;
    return Array.from(people.values())
      .filter((p) => !excludedFids.includes(p.fid))
      .filter((p) => {
        if (!flagRuleApplies) return true;
        const entry = potNsFlagCacheEntry(doc, p.fid);
        return !(entry && entry.flagged === false);
      })
      .filter((p) => (countMap.get(p.key) || 0) > 0)
      .sort((a, b) => {
        const ca = countMap.get(a.key) || 0;
        const cb = countMap.get(b.key) || 0;
        if (cb !== ca) return cb - ca;
        const ea = earliestMap.has(a.key)
          ? earliestMap.get(a.key)
          : Number.MAX_SAFE_INTEGER;
        const eb = earliestMap.has(b.key)
          ? earliestMap.get(b.key)
          : Number.MAX_SAFE_INTEGER;
        return ea - eb;
      })
      .slice(0, 3)
      .map((p, idx) => ({
        key: p.key,
        fid: p.fid,
        username: p.username,
        displayName: p.displayName,
        pfpUrl: p.pfpUrl,
        receivedCount: countMap.get(p.key) || 0,
        prizeUsdc: potPrizesUsdc[idx] || 0,
        earliestReceivedAt: new Date(
          earliestMap.has(p.key) ? earliestMap.get(p.key) : weekStartMs
        ).toISOString()
      }));
  };
  const potLeaders = buildPotLeaders(potReceivedCount, potEarliestReceived, potWeek.startMs);

  // This week's recorded escrow contributions (rows arrive
  // newest-first from the sort above). Matched by the contract
  // weekId stored on each pot row.
  const potWeekIdSec = Math.floor(potWeek.startMs / 1000);
  const potContributions = potContributionRows
    .filter((row) => row.potWeekId === potWeekIdSec)
    .map((row) => ({
      id: row.id,
      fid: row.giverFid !== undefined && row.giverFid !== null ? row.giverFid : 0,
      username: row.giverUsername,
      displayName: row.giverDisplayName,
      pfpUrl: row.giverPfpUrl,
      amountUsdc: row.tipAmount || "0",
      txHash: row.txHash,
      createdAt: new Date(row.createdAt).toISOString()
    }));

  // The previous week, once it was an escrow week: its leaders (for
  // the owner's finalize panel) and its finalization record when one
  // exists (for the "Paid out on-chain" display).
  let lastWeek = null;
  if (prevWeekIsEscrowWeek) {
    const prevWeekIdSec = Math.floor(prevPotWeek.startMs / 1000);
    const fin = (doc.potFinalizations || []).find((f) => f.weekId === prevWeekIdSec) || null;
    lastWeek = {
      weekStart: new Date(prevPotWeek.startMs).toISOString(),
      weekEnd: new Date(prevPotWeek.endMs).toISOString(),
      weekLabel: prevPotWeek.label,
      weekId: prevWeekIdSec,
      leaders: buildPotLeaders(
        prevPotReceivedCount,
        prevPotEarliestReceived,
        prevPotWeek.startMs
      ),
      finalized: fin
        ? {
            txHash: fin.txHash,
            finalizedAt: new Date(fin.createdAt).toISOString(),
            winners: (fin.winners || []).map((w) => ({
              fid: w.fid,
              username: typeof w.username === "string" ? w.username : null,
              address: w.address,
              amountUsdc: w.amountUsdc
            }))
          }
        : null
    };
  }

  // The public feed and the credit total never include pot
  // contribution rows — a contribution is not a credit.
  const feedRows = rows.filter((row) => row.kind !== "pot");
  return {
    categorySuggestions,
    credits: feedRows.slice(0, 60).map((row) => ({
      id: row.id,
      kind: row.kind,
      giverFid: row.giverFid !== undefined ? row.giverFid : null,
      giverUsername: row.giverUsername,
      giverDisplayName: row.giverDisplayName,
      giverPfpUrl: row.giverPfpUrl,
      giverVerified: !!row.giverVerified,
      recipientFid: row.recipientFid,
      recipientUsername: row.recipientUsername,
      recipientDisplayName: row.recipientDisplayName,
      recipientPfpUrl: row.recipientPfpUrl,
      category: row.category,
      categories:
        Array.isArray(row.categories) && row.categories.length > 0 ? row.categories : null,
      note: row.note,
      txHash: row.txHash,
      tipToken: row.tipToken,
      tipAmount: row.tipAmount,
      tipAddress: row.tipAddress,
      createdAt: new Date(row.createdAt).toISOString()
    })),
    standings: standings.slice(0, 25),
    mostThankedThisWeek,
    totalCredits: feedRows.length,
    kindnessPaid: {
      tipCount,
      ethTotal: formatTipUnits(communityEth),
      usdcTotal: formatTipUnits(communityUsdc)
    },
    kindnessPot: {
      contractAddress: doc.potContractAddress || null,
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
      lastWeek
    }
  };
}

// ---------- shared write guards ----------
function assertNotSelf(caller, recipient) {
  if (recipient.fid === caller.fid) {
    throw new Error("Nice try — you can't thank yourself. That's the one rule.");
  }
}

// ---------- notifications ----------
// Farcaster mini app notifications. Tokens live in the same shared
// doc as the board (doc.notificationTokens, keyed by fid string):
// api/webhook.js stores them from client events, and giveCredit sends
// to them after a write. See the artifact's server/src/actions.ts for
// the canonical description — the logic here matches it 1:1.
const APP_HOME_URL = "https://ns-kindness-credits.vercel.app/";
const NOTIFICATION_TITLE = "You got a kindness credit";

// The only host a notification URL may point at: Farcaster's own
// notification endpoint (the mini app specification's
// notificationDetails example is https://api.farcaster.xyz/v1/frame-
// notifications). Enforced when a token is stored AND again before
// every send, so no stored row — however it got there — can make the
// server POST a member's notification to any other host.
const NOTIFICATION_URL_HOST = "api.farcaster.xyz";

export function isNotificationUrl(raw) {
  try {
    const url = new URL(String(raw));
    return url.protocol === "https:" && url.hostname === NOTIFICATION_URL_HOST;
  } catch (e) {
    return false;
  }
}
const CATEGORY_LABELS = {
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
  pot: "Pot contribution"
};

// The notification body names the giver and the reason(s), with the
// note appended only when there is one — e.g.
// "@bhammond thanked you · Generous — 'Brought me dark chocolate from
// Georgia'". A credit can carry several reasons (multi-select); all
// of their labels are listed, joined with " · ". The spec caps the
// body at 128 characters.
function notificationBody(giver, categories, note) {
  const giverLabel = giver.username
    ? "@" + giver.username
    : giver.displayName || "Someone";
  const list = Array.isArray(categories) ? categories : [categories];
  const label = list.map((c) => CATEGORY_LABELS[c] || "Kindness").join(" · ");
  let body = giverLabel + " thanked you · " + label;
  const trimmed = typeof note === "string" ? note.trim() : "";
  if (trimmed) body += " — '" + trimmed + "'";
  return body.length > 128 ? body.slice(0, 127) + "…" : body;
}

// Applies one decoded webhook event to the token store inside `doc`.
// Returns true when the doc changed. Unknown events and adds without
// notificationDetails are valid no-ops.
export function applyNotificationEvent(doc, fid, event, details) {
  normalizeDoc(doc);
  if (event === "miniapp_added" || event === "frame_added" || event === "notifications_enabled") {
    // The URL pin is the trust boundary (see NOTIFICATION_URL_HOST):
    // details pointing anywhere but Farcaster's own notification
    // endpoint are dropped, token and all.
    if (!details || !details.token || !details.url) return false;
    if (!isNotificationUrl(details.url)) return false;
    doc.notificationTokens[String(fid)] = {
      token: details.token,
      url: details.url,
      updatedAt: Date.now()
    };
    return true;
  }
  if (
    event === "notifications_disabled" ||
    event === "miniapp_removed" ||
    event === "frame_removed"
  ) {
    if (doc.notificationTokens[String(fid)]) {
      delete doc.notificationTokens[String(fid)];
      return true;
    }
  }
  return false;
}

// Whether a webhook event's effect is already fully reflected in
// the doc — the findPresent half of the webhook's mutateDoc call
// (api/webhook.js). No-op events (unknown events, adds without
// usable details, adds the URL pin rejects) count as settled: they
// change nothing, so there is nothing to save or confirm.
export function notificationEventSettled(doc, fid, event, details) {
  normalizeDoc(doc);
  if (event === "miniapp_added" || event === "frame_added" || event === "notifications_enabled") {
    if (!details || !details.token || !details.url) return true;
    if (!isNotificationUrl(details.url)) return true;
    const cur = doc.notificationTokens[String(fid)];
    return !!cur && cur.token === details.token && cur.url === details.url;
  }
  if (
    event === "notifications_disabled" ||
    event === "miniapp_removed" ||
    event === "frame_removed"
  ) {
    return !doc.notificationTokens[String(fid)];
  }
  return true;
}

// Deletes one fid's stored notification token through mutateDoc:
// the token store lives in the same shared doc as the board, so
// even this small write must re-read and merge rather than save a
// possibly stale snapshot over a fresh credit.
async function deleteNotificationToken(fid) {
  await mutateDoc(
    (doc) => (doc.notificationTokens[String(fid)] ? null : true),
    (doc) => {
      delete doc.notificationTokens[String(fid)];
      return true;
    }
  );
}

// Sends the recipient one mini app notification for a credit that has
// already been written. Fire-and-forget by contract: every failure is
// swallowed so the credit itself can never fail because of it. When
// the notification endpoint lists the token under `invalidTokens`,
// the stored token is deleted (through mutateDoc, like every board
// write); a `rateLimitedTokens` listing leaves the token untouched.
export async function sendCreditNotification(doc, args) {
  try {
    normalizeDoc(doc);
    const stored = doc.notificationTokens[String(args.recipientFid)];
    if (!stored) return;
    if (!isNotificationUrl(stored.url)) {
      // Defence in depth: a stored row whose URL is not Farcaster's
      // notification endpoint is never sent to — drop it instead.
      await deleteNotificationToken(args.recipientFid);
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetch(stored.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          notificationId: "kindness-credit-" + args.creditId,
          title: NOTIFICATION_TITLE,
          body: notificationBody(args.giver, args.categories, args.note),
          targetUrl: APP_HOME_URL,
          tokens: [stored.token]
        })
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const result = data && data.result ? data.result : data;
      const invalid = result ? result.invalidTokens : null;
      if (Array.isArray(invalid) && invalid.includes(stored.token)) {
        await deleteNotificationToken(args.recipientFid);
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    // A notification must never fail the credit it celebrates.
  }
}

// ---------- actions ----------
// Returns the Ethereum addresses a Farcaster account has verified on
// Farcaster, so the tip form can pre-fill the recipient's wallet.
// Empty list when the account has no verified Ethereum wallet.
async function getRecipientWallets(args) {
  const fid = args.fid;
  if (!Number.isInteger(fid) || fid <= 0) {
    throw new Error("Pick someone from the search results.");
  }
  const profile = await resolveProfile(fid);
  if (!profile) {
    throw new Error(
      "That Farcaster account couldn't be found — pick someone from the search results."
    );
  }
  return { fid: profile.fid, username: profile.username, addresses: profile.verifiedEthAddresses };
}

async function giveCredit(args) {
  // Request validation (mirrors the artifact's zod schema):
  // recipientFid positive int; reasons from `categories` (an array
  // of 1+ ids from CATEGORIES — the multi-select form) or the
  // legacy single `category`; note trimmed, max 120;
  // idempotencyKey trimmed, 8–64 chars.
  const recipientFid = args.recipientFid;
  if (!Number.isInteger(recipientFid) || recipientFid <= 0) {
    throw new Error("Pick someone from the search results.");
  }
  let pickedCategories = null;
  if (args.categories !== undefined && args.categories !== null) {
    if (
      !Array.isArray(args.categories) ||
      args.categories.length === 0 ||
      args.categories.length > CATEGORIES.length ||
      args.categories.some((c) => !CATEGORIES.includes(c))
    ) {
      throw new Error("Pick what they did.");
    }
    pickedCategories = [...new Set(args.categories)];
  } else if (CATEGORIES.includes(args.category)) {
    pickedCategories = [args.category];
  } else {
    throw new Error("Pick what they did.");
  }
  const primaryCategory = pickedCategories[0];
  const note = typeof args.note === "string" ? args.note.trim().slice(0, 120) : "";
  const idempotencyKey =
    typeof args.idempotencyKey === "string" ? args.idempotencyKey.trim() : "";
  if (idempotencyKey.length < 8 || idempotencyKey.length > 64) {
    throw new Error("That submission couldn't be identified — try sending it again.");
  }

  const caller = await resolveCaller(args.auth);

  // The write goes through mutateDoc (see the write-safety note in
  // the header): success returns only after the new row is
  // confirmed present in a fresh read, so a concurrent writer's
  // stale save can no longer erase a credit this call confirmed.
  // Every guard below runs inside the mutation, against the
  // freshest doc on each attempt; the recipient profile is
  // resolved once, on the first attempt, after the idempotency
  // check has had its chance to short-circuit.
  let recipient = null;
  const outcome = await mutateDoc(
    (doc) => doc.credits.find((row) => row.idempotencyKey === idempotencyKey) || null,
    async (doc) => {
      if (!recipient) {
        recipient = await resolveProfile(recipientFid);
        if (!recipient) {
          throw new Error(
            "That Farcaster account couldn't be found — pick someone from the search results."
          );
        }
        assertNotSelf(caller, recipient);
      }

      const now = Date.now();
      const mine = doc.credits.filter((row) => row.giverFid === caller.fid && row.kind === "credit");
      const lastHour = mine.filter((row) => now - row.createdAt < 3600 * 1000);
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
        (row) => row.recipientFid === recipientFid && row.createdAt >= dayStartMs
      );
      if (thankedToday) {
        const who = recipient.username ? `@${recipient.username}` : (recipient.displayName ?? "them");
        throw new Error(`You've already thanked ${who} today — you can thank them again tomorrow.`);
      }
      const pairToday = mine.filter(
        (row) => row.recipientFid === recipientFid && now - row.createdAt < 24 * 3600 * 1000
      );
      if (pairToday.length >= PAIR_LIMIT_PER_DAY) {
        throw new Error(
          "You've thanked them plenty today — spread the kindness around and try them again tomorrow."
        );
      }
      const duplicate = mine.find(
        (row) =>
          row.recipientFid === recipientFid &&
          row.category === primaryCategory &&
          now - row.createdAt < DUPLICATE_WINDOW_MS
      );
      if (duplicate) {
        throw new Error(
          "You just thanked them for that — give it a little while before thanking them for the same thing again."
        );
      }

      const row = {
        id: ++doc.seq,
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
        categories: pickedCategories,
        note,
        txHash: null,
        tipToken: null,
        tipAmount: null,
        tipAddress: null,
        potWeekId: null,
        idempotencyKey,
        createdAt: now
      };
      doc.credits.push(row);
      return row;
    }
  );
  const row = outcome.present;
  if (!outcome.applied) return { creditId: row.id, duplicate: true };
  // Notify the recipient if they've added the app and enabled
  // notifications. Strictly after the confirmed write;
  // sendCreditNotification swallows every error, so a failed
  // notification never fails the credit.
  await sendCreditNotification(outcome.doc, {
    creditId: row.id,
    recipientFid: row.recipientFid,
    giver: { username: caller.username, displayName: caller.displayName },
    categories: pickedCategories,
    note
  });
  return { creditId: row.id, duplicate: false };
}

// Suggests a new reason category for the give form (Dec 27, 2026).
// Quick Auth required, exactly like giveCredit: the suggester's
// identity comes only from the verified token. Text is trimmed and
// must be 2–60 characters; an identical suggestion from the same
// member within 24 hours is rejected (a member may suggest more
// than one different reason). The write goes through mutateDoc
// like every other board write — success returns only after the
// suggestion is confirmed present in a fresh read. Suggestions
// live in doc.categorySuggestions and are returned by getBoard
// ONLY to the app owner (see buildBoard).
async function suggestCategory(args) {
  const text = typeof args.text === "string" ? args.text.trim() : "";
  if (text.length < 2) {
    throw new Error("That suggestion is too short — give it a few more characters.");
  }
  if (text.length > 60) {
    throw new Error("Keep the suggestion to 60 characters or fewer.");
  }
  const caller = await resolveCaller(args.auth);
  const suggestion = {
    id: crypto.randomUUID(),
    fid: caller.fid,
    username: caller.username,
    displayName: caller.displayName,
    text,
    createdAt: Date.now()
  };
  const outcome = await mutateDoc(
    (doc) => (doc.categorySuggestions || []).find((s) => s.id === suggestion.id) || null,
    (doc) => {
      const now = Date.now();
      const repeat = (doc.categorySuggestions || []).some(
        (s) =>
          s.fid === caller.fid &&
          String(s.text).trim().toLowerCase() === text.toLowerCase() &&
          now - s.createdAt < 24 * 3600 * 1000
      );
      if (repeat) {
        throw new Error("You've already suggested that one — thanks, it's noted.");
      }
      doc.categorySuggestions.push(suggestion);
      return suggestion;
    }
  );
  const stored = outcome.present;
  return {
    id: stored.id,
    fid: stored.fid,
    username: stored.username !== undefined ? stored.username : null,
    displayName: stored.displayName !== undefined ? stored.displayName : null,
    text: stored.text,
    createdAt: new Date(stored.createdAt).toISOString()
  };
}

async function recordTip(args) {
  // Request validation (mirrors the artifact's zod schema): txHash
  // 0x + 64 hex; token ETH | USDC; amount a plain decimal string, max
  // 16 chars; toAddress 0x + 40 hex.
  const txHash = typeof args.txHash === "string" ? args.txHash : "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error("That transaction hash doesn't look right.");
  }
  if (args.token !== "ETH" && args.token !== "USDC") {
    throw new Error("That tip token doesn't look right.");
  }
  const amount = typeof args.amount === "string" ? args.amount.trim() : "";
  if (!/^\d+(\.\d+)?$/.test(amount) || amount.length > 16) {
    throw new Error("That tip amount doesn't look right.");
  }
  const toAddress = typeof args.toAddress === "string" ? args.toAddress : "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(toAddress)) {
    throw new Error("That wallet address doesn't look right.");
  }
  const recipientFid = args.recipientFid;
  if (!Number.isInteger(recipientFid) || recipientFid <= 0) {
    throw new Error("Pick someone from the search results.");
  }

  const caller = await resolveCaller(args.auth);

  // Through mutateDoc like giveCredit: the tip row counts only
  // once it is confirmed present in a fresh read. Presence is the
  // tx hash — the same one-tip-per-hash guard as before.
  let recipient = null;
  const outcome = await mutateDoc(
    (doc) =>
      doc.credits.find(
        (row) => row.txHash !== null && row.txHash !== undefined &&
          row.txHash.toLowerCase() === txHash.toLowerCase()
      ) || null,
    async (doc) => {
      if (!recipient) {
        recipient = await resolveProfile(recipientFid);
        if (!recipient) {
          throw new Error(
            "That Farcaster account couldn't be found — pick someone from the search results."
          );
        }
        assertNotSelf(caller, recipient);
        // Self-tip by wallet: the destination being one of the giver's own
        // verified Farcaster addresses is a self-tip too, whether the
        // address was auto-filled from a profile or pasted by hand.
        const destLower = toAddress.toLowerCase();
        if ((caller.verifiedEthAddresses || []).some((a) => a.toLowerCase() === destLower)) {
          throw new Error("That's your own wallet address — tipping yourself doesn't count.");
        }
      }

      const row = {
        id: ++doc.seq,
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
        txHash: txHash.toLowerCase(),
        tipToken: args.token,
        tipAmount: amount,
        tipAddress: toAddress,
        potWeekId: null,
        idempotencyKey: null,
        createdAt: Date.now()
      };
      doc.credits.push(row);
      return row;
    }
  );
  if (!outcome.applied) return { creditId: outcome.present.id, duplicate: true };
  return { creditId: outcome.present.id, duplicate: false };
}

// ---------- verified tip backfill ----------
// Tips that confirmed on-chain but were never recorded: the first
// two are the owner's Dec 14, 2026 tips, whose recordTip call after
// the wallet confirmation never landed (the app's pending-record
// recovery state at the time lived only in component state, so
// closing the app lost them); the third is @nikkiwordsmith's
// Dec 27, 2026 tip to @mehdi-benembarek, whose recordTip hit the
// stale-read confirmation failure this build's widened write-safety
// schedule fixes. Each entry carries its OWN giver — profiles are
// resolved per entry from that entry's giverFid. The transfers are
// verified on-chain (hashes below, supplied by the owner with the
// bug reports), so the rows are backfilled here — once. Keyed by
// transaction hash under the same one-tip-per-hash rule as
// recordTip, so re-running is a no-op. Rows are built exactly like
// recordTip rows (profiles resolved server-side from the fids,
// category "tip", score effect from the board computation: +50
// received / +20 given), with createdAt set to each transfer's
// real on-chain time.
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
    createdAt: "2026-12-14T11:51:00.000Z"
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
    createdAt: "2026-12-14T12:12:00.000Z"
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
    createdAt: "2026-12-27T10:53:57.000Z"
  }
];

async function backfillVerifiedTips() {
  // Giver profiles are resolved per entry (entries do not all
  // share one giver) and cached by fid; recipient profiles
  // likewise. Both are resolved once and reused across mutateDoc
  // attempts.
  const giverProfiles = new Map();
  async function giverFor(entry) {
    if (!giverProfiles.has(entry.giverFid)) {
      giverProfiles.set(entry.giverFid, await resolveProfile(entry.giverFid));
    }
    const profile = giverProfiles.get(entry.giverFid);
    return {
      fid: entry.giverFid,
      username: profile && profile.username ? profile.username : entry.giverUsernameFallback,
      displayName: profile ? profile.displayName : null,
      pfpUrl: profile ? profile.pfpUrl : null
    };
  }
  const recipientProfiles = new Map();
  // Through mutateDoc: the backfill counts as done only once a
  // fresh read shows EVERY entry's tip hash on the board.
  const outcome = await mutateDoc(
    (doc) =>
      VERIFIED_TIP_BACKFILL.every((entry) =>
        doc.credits.some(
          (row) => row.txHash && String(row.txHash).toLowerCase() === entry.txHash.toLowerCase()
        )
      )
        ? true
        : null,
    async (doc) => {
      const presentHashes = new Set(
        doc.credits
          .map((row) => (row.txHash ? String(row.txHash).toLowerCase() : null))
          .filter((h) => typeof h === "string")
      );
      let inserted = 0;
      const creditIds = [];
      for (const entry of VERIFIED_TIP_BACKFILL) {
        if (presentHashes.has(entry.txHash.toLowerCase())) continue;
        if (!recipientProfiles.has(entry.recipientFid)) {
          recipientProfiles.set(entry.recipientFid, await resolveProfile(entry.recipientFid));
        }
        const recipientProfile = recipientProfiles.get(entry.recipientFid);
        const giver = await giverFor(entry);
        const row = {
          id: ++doc.seq,
          kind: "tip",
          giverFid: giver.fid,
          giverUsername: giver.username,
          giverDisplayName: giver.displayName,
          giverPfpUrl: giver.pfpUrl,
          giverVerified: true,
          recipientFid: entry.recipientFid,
          recipientUsername:
            recipientProfile && recipientProfile.username
              ? recipientProfile.username
              : entry.recipientUsernameFallback,
          recipientDisplayName: recipientProfile ? recipientProfile.displayName : null,
          recipientPfpUrl: recipientProfile ? recipientProfile.pfpUrl : null,
          category: "tip",
          note: "",
          txHash: entry.txHash.toLowerCase(),
          tipToken: entry.token,
          tipAmount: entry.amount,
          tipAddress: entry.toAddress,
          potWeekId: null,
          idempotencyKey: null,
          createdAt: Date.parse(entry.createdAt)
        };
        doc.credits.push(row);
        inserted += 1;
        creditIds.push(row.id);
        presentHashes.add(entry.txHash.toLowerCase());
      }
      return { inserted, creditIds };
    }
  );
  const inserted = outcome.result ? outcome.result.inserted : 0;
  const creditIds = outcome.result ? outcome.result.creditIds : [];
  return {
    inserted,
    alreadyPresent: VERIFIED_TIP_BACKFILL.length - inserted,
    creditIds
  };
}

// ---------- pot escrow (record + finalize) ----------
// Records one confirmed on-chain contribution to the KindnessPot
// escrow as a kind "pot" row, after the contributor's wallet has
// seen a successful receipt. Mirrors the artifact's
// recordPotContribution 1:1: verified-token identity only, the
// weekId must be the current calendar week's Monday (unix seconds)
// and the escrow must have started, a finalized week rejects, and
// the tx hash is unique — one row per transaction.
async function recordPotContribution(args) {
  const txHash = typeof args.txHash === "string" ? args.txHash : "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error("That transaction hash doesn't look right.");
  }
  const amount = typeof args.amount === "string" ? args.amount.trim() : "";
  if (!/^\d+(\.\d+)?$/.test(amount) || amount.length > 16) {
    throw new Error("That contribution amount doesn't look right.");
  }
  const weekId = args.weekId;
  if (!Number.isInteger(weekId) || weekId <= 0) {
    throw new Error("That week doesn't look right.");
  }

  const caller = await resolveCaller(args.auth);

  // Through mutateDoc: the contribution counts only once its row
  // is confirmed present in a fresh read. Presence is the tx
  // hash — the same one-row-per-transaction guard as before.
  const outcome = await mutateDoc(
    (doc) =>
      doc.credits.find(
        (row) => row.txHash !== null && row.txHash !== undefined &&
          row.txHash.toLowerCase() === txHash.toLowerCase()
      ) || null,
    (doc) => {
      normalizeDoc(doc);
      const now = Date.now();
      if (now < WEEKLY_KINDNESS_POT_ESCROW_START_MS) {
        throw new Error(
          "The on-chain pot opens Monday, Dec 21 — contributions aren't being recorded yet."
        );
      }
      const currentWeekId = Math.floor(calendarWeekRange(now).startMs / 1000);
      if (weekId !== currentWeekId) {
        throw new Error(
          "That contribution is for a different week — reopen the app so it records against the current week's pot."
        );
      }
      const fin = (doc.potFinalizations || []).find((f) => f.weekId === weekId);
      if (fin) {
        throw new Error("This week's pot has already been finalized — contributions are closed.");
      }

      const row = {
        id: ++doc.seq,
        kind: "pot",
        giverFid: caller.fid,
        giverUsername: caller.username,
        giverDisplayName: caller.displayName,
        giverPfpUrl: caller.pfpUrl,
        giverVerified: true,
        // A contribution is to the pot, not to a person: the contributor
        // fills the recipient snapshot too. buildBoard excludes kind
        // "pot" rows from every person aggregate, so this never scores.
        recipientFid: caller.fid,
        recipientUsername: caller.username,
        recipientDisplayName: caller.displayName,
        recipientPfpUrl: caller.pfpUrl,
        category: "pot",
        note: "",
        txHash: txHash.toLowerCase(),
        tipToken: "USDC",
        tipAmount: amount,
        tipAddress: null,
        potWeekId: weekId,
        idempotencyKey: null,
        createdAt: now
      };
      doc.credits.push(row);
      return row;
    }
  );
  if (!outcome.applied) return { creditId: outcome.present.id, duplicate: true };
  return { creditId: outcome.present.id, duplicate: false };
}

// Marks one pot week as finalized on-chain, after the owner's
// KindnessPot finalize transaction has confirmed. Mirrors the
// artifact's markPotFinalized 1:1: only the pot owner (fid
// 3354673, from the verified token), an escrow week that has fully
// ended and is not already finalized, winners + amounts stored
// verbatim (usernames resolved server-side from the fids).
async function markPotFinalized(args) {
  const weekId = args.weekId;
  if (!Number.isInteger(weekId) || weekId <= 0) {
    throw new Error("That week doesn't look right.");
  }
  const txHash = typeof args.txHash === "string" ? args.txHash : "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error("That transaction hash doesn't look right.");
  }
  if (!Array.isArray(args.winners) || args.winners.length < 1 || args.winners.length > 3) {
    throw new Error("A payout needs 1 to 3 winners.");
  }
  for (const w of args.winners) {
    if (!w || !Number.isInteger(w.fid) || w.fid <= 0) {
      throw new Error("That winner doesn't look right.");
    }
    if (typeof w.address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(w.address)) {
      throw new Error("That wallet address doesn't look right.");
    }
    const amt = typeof w.amountUsdc === "string" ? w.amountUsdc.trim() : "";
    if (!/^\d+(\.\d+)?$/.test(amt) || amt.length > 16) {
      throw new Error("That payout amount doesn't look right.");
    }
  }

  const caller = await resolveCaller(args.auth);
  if (caller.fid !== POT_OWNER_FID) {
    throw new Error("Only the pot owner can finalize a week.");
  }

  const weekStartMs = weekId * 1000;
  if (weekStartMs < WEEKLY_KINDNESS_POT_ESCROW_START_MS) {
    throw new Error("That week predates the on-chain pot — it was paid manually.");
  }
  if (calendarWeekRange(weekStartMs + 1).startMs !== weekStartMs) {
    throw new Error("That week doesn't line up with a pot week.");
  }
  if (Date.now() < weekStartMs + WEEK_MS) {
    throw new Error("That week hasn't ended yet — finalize it after Sunday night.");
  }

  // Through mutateDoc: the finalization record counts only once
  // it is confirmed present in a fresh read. Winners' profiles
  // are resolved once and reused across attempts.
  let winners = null;
  const outcome = await mutateDoc(
    (doc) =>
      (doc.potFinalizations || []).find(
        (f) => f.weekId === weekId && String(f.txHash).toLowerCase() === txHash.toLowerCase()
      ) || null,
    async (doc) => {
      normalizeDoc(doc);
      const existingFin = (doc.potFinalizations || []).find((f) => f.weekId === weekId);
      if (existingFin) {
        throw new Error("That week has already been finalized on-chain.");
      }
      if (!winners) {
        winners = [];
        for (const winner of args.winners) {
          const profile = await resolveProfile(winner.fid);
          winners.push({
            fid: winner.fid,
            username: profile ? profile.username : null,
            address: winner.address,
            amountUsdc: winner.amountUsdc.trim()
          });
        }
      }
      const fin = {
        weekId,
        txHash: txHash.toLowerCase(),
        winners,
        createdAt: Date.now()
      };
      doc.potFinalizations.push(fin);
      return fin;
    }
  );
  if (!outcome.applied) return { ok: true, duplicate: true };
  return { ok: true, duplicate: false };
}

// ---------- pot contract setup (one-time) ----------
// Public Base RPC — used server-side for the pot escrow's plain
// chain reads: verifying a KindnessPot deployment receipt before
// its address is stored (setPotContractAddress), plus the
// contributor sync's block-number and block-timestamp reads. The
// sync's eth_getLogs scans use their own multi-endpoint fetcher
// (fetchPotContributionLogs below): the public endpoints ration
// eth_getLogs far harder than these plain reads. Everything else
// on-chain stays with the client's wallet provider, as before.
const BASE_RPC_URL = "https://mainnet.base.org";

async function baseRpcTo(url, method, params, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error("Base RPC answered " + res.status);
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || "Base RPC error");
    return data.result !== undefined && data.result !== null ? data.result : null;
  } finally {
    clearTimeout(timer);
  }
}

async function baseRpc(method, params) {
  return baseRpcTo(BASE_RPC_URL, method, params, 5000);
}

// Stores the KindnessPot escrow contract's address after the pot
// owner deploys it from his wallet inside the mini app. Mirrors
// the artifact's setPotContractAddress 1:1: only the pot owner
// (fid 3354673, from the verified token); the address is verified
// against the deployment transaction's receipt on Base before
// anything is stored; once set it cannot be replaced — the same
// address again succeeds idempotently, a different one rejects.
async function setPotContractAddress(args) {
  const address = typeof args.address === "string" ? args.address : "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error("That contract address doesn't look right.");
  }
  const txHash = typeof args.txHash === "string" ? args.txHash : "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error("That transaction hash doesn't look right.");
  }

  const caller = await resolveCaller(args.auth);
  if (caller.fid !== POT_OWNER_FID) {
    throw new Error("Only the pot owner can set the pot contract address.");
  }
  const doc = await loadDoc();
  normalizeDoc(doc);

  if (doc.potContractAddress) {
    if (doc.potContractAddress.toLowerCase() === address.toLowerCase()) {
      return { ok: true, duplicate: true, contractAddress: doc.potContractAddress };
    }
    throw new Error("A pot contract is already set — it can't be replaced from the app.");
  }

  // Verify the deployment on Base before storing anything: the
  // receipt for the submitted transaction must exist, must have
  // succeeded, and must name the submitted address as the
  // contract it created. Anything else — a plain transfer, a
  // failed deployment, a hash that isn't mined yet — stores
  // nothing.
  let receipt = null;
  try {
    receipt = await baseRpc("eth_getTransactionReceipt", [txHash]);
  } catch (e) {
    receipt = null;
  }
  const deployedAddress =
    receipt && typeof receipt.contractAddress === "string"
      ? receipt.contractAddress
      : null;
  if (
    !receipt ||
    receipt.status !== "0x1" ||
    deployedAddress === null ||
    deployedAddress.toLowerCase() !== address.toLowerCase()
  ) {
    throw new Error(
      "That deployment couldn't be verified on Base — the transaction receipt doesn't name this contract address. Nothing was saved."
    );
  }

  // Store through mutateDoc: the address counts as set only once
  // a fresh read shows it stored. Presence is the stored value
  // itself; a different address landing first is rejected inside
  // the mutation, against the freshest doc.
  const outcome = await mutateDoc(
    (d) =>
      d.potContractAddress &&
      d.potContractAddress.toLowerCase() === address.toLowerCase()
        ? d.potContractAddress
        : null,
    (d) => {
      normalizeDoc(d);
      if (d.potContractAddress) {
        throw new Error("A pot contract is already set — it can't be replaced from the app.");
      }
      d.potContractAddress = address;
      d.potContractTxHash = txHash.toLowerCase();
      return address;
    }
  );
  if (!outcome.applied) {
    return { ok: true, duplicate: true, contractAddress: outcome.present };
  }
  return { ok: true, duplicate: false, contractAddress: address };
}

// ---------- pot contributor chain sync ----------
// recordPotContribution is only the fast path — the record call
// can silently never land after a wallet confirms (Ben's 10 USDC
// seed, Dec 22, 2026: on-chain in the contract, missing from the
// board). getBoard therefore reconciles the contributor list from
// the chain itself before building the board: an incremental
// eth_getLogs scan of the KindnessPot contract's Contributed
// events, from the doc's stored block watermark
// (potChainSyncLastBlock) forward, inserts any missing
// contribution in exactly the row shape recordPotContribution
// writes. Mirrors the artifact's syncPotContributionsFromChain
// 1:1. Idempotency is the tx hash — the same one-row-per-
// transaction guard recordPotContribution enforces — so repeated
// or concurrent runs can never double-insert. The scan is
// chunked, capped per run, throttled per process, and fully
// failure-swallowing: a Base RPC hiccup aborts the run with the
// watermark wherever the last fully scanned chunk left it, and
// the next getBoard retries. The eth_getLogs calls themselves go
// through a multi-endpoint fetcher (fetchPotContributionLogs
// below): the public endpoints ration eth_getLogs far harder
// than plain reads, and a single-endpoint scan silently starved
// in production.

// USDC amounts from the chain arrive as integer base units (6
// decimals). Stored contribution amounts use the same plain
// decimal strings recordPotContribution accepts ("10", "10.5").
function formatUsdcBaseUnits(raw) {
  const whole = raw / 1000000n;
  const frac = raw % 1000000n;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(6, "0").replace(/0+$/, "");
  return whole.toString() + "." + fracStr;
}

// "0x222f…3969" — the display identity for a contributor whose
// wallet no known Farcaster account has verified.
function shortAddress(addressLower) {
  return addressLower.slice(0, 6) + "…" + addressLower.slice(-4);
}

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
// sync run — with the watermark unmoved. Mirrors the artifact's
// fetchPotContributionLogs 1:1.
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
  "https://base-pokt.nodies.app"
];
const POT_LOG_MIN_RANGE_BLOCKS = 50;
const POT_LOG_MAX_CALLS = 24;
const POT_LOG_TIMEOUT_MS = 6000;
let potLogRpcPreferred = 0;

// One rotation pass over the endpoint list for a single range,
// starting at the last endpoint that answered. Resolves the logs
// array, or null when every endpoint refused or errored (rate
// limit, range cap, transport failure, or a non-array result —
// an empty-but-successful answer IS an array and counts).
async function tryPotLogsOnce(contractAddress, fromBlock, toBlock, budget) {
  for (let i = 0; i < POT_LOG_RPC_URLS.length; i += 1) {
    if (budget.calls <= 0) return null;
    budget.calls -= 1;
    const idx = (potLogRpcPreferred + i) % POT_LOG_RPC_URLS.length;
    try {
      const result = await baseRpcTo(
        POT_LOG_RPC_URLS[idx],
        "eth_getLogs",
        [
          {
            address: contractAddress,
            fromBlock: "0x" + fromBlock.toString(16),
            toBlock: "0x" + toBlock.toString(16),
            topics: [POT_CONTRIBUTED_EVENT_TOPIC]
          }
        ],
        POT_LOG_TIMEOUT_MS
      );
      if (Array.isArray(result)) {
        potLogRpcPreferred = idx;
        return result;
      }
    } catch (e) {
      // Refused or unreachable — try the next endpoint.
    }
  }
  return null;
}

async function fetchPotLogsRange(contractAddress, fromBlock, toBlock, budget) {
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
async function fetchPotContributionLogs(contractAddress, fromBlock, toBlock) {
  return fetchPotLogsRange(contractAddress, fromBlock, toBlock, {
    calls: POT_LOG_MAX_CALLS
  });
}

// The block timestamp (unix seconds) for a log's block, cached
// per sync run — contributions are rare, so this is a call or
// two, never one per log.
async function baseBlockTimestampSec(blockNumber, cache) {
  if (cache.has(blockNumber)) return cache.get(blockNumber);
  const block = await baseRpc("eth_getBlockByNumber", [
    "0x" + blockNumber.toString(16),
    false
  ]);
  const ts =
    block && typeof block.timestamp === "string"
      ? parseInt(block.timestamp, 16)
      : NaN;
  if (!Number.isInteger(ts) || ts <= 0) return null;
  cache.set(blockNumber, ts);
  return ts;
}

// Address → Farcaster profile, built from the verified Ethereum
// addresses of the fids this board already knows (the pot owner
// first, then everyone who has given or received a credit) — the
// same Warpcast extras.ethWallets data that powers the tip form's
// wallet auto-link, walked in reverse. Cached in-process: each
// known fid is looked up at most once per TTL window.
let potAddressBook = null;

async function resolvePotContributor(addressLower, candidateFids) {
  if (!potAddressBook || Date.now() - potAddressBook.builtAt > POT_ADDRESS_BOOK_TTL_MS) {
    potAddressBook = { builtAt: Date.now(), byAddress: new Map(), checkedFids: new Set() };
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
    for (const addr of profile.verifiedEthAddresses || []) {
      book.byAddress.set(String(addr).toLowerCase(), profile);
    }
    const hit = book.byAddress.get(addressLower);
    if (hit) return hit;
  }
  return null;
}

// One reconciliation pass over the doc. Each chunk's inserts and
// watermark advance are written through mutateDoc (confirmed in a
// fresh read, or not at all), and the caller's doc is updated from
// the confirmed doc so the board response includes the inserts.
// Throws on RPC/store errors — the wrapper below swallows them.
async function runPotChainSync(doc) {
  const contractAddress = doc.potContractAddress;
  // Watermark: the last fully scanned block. On the first run it
  // starts just before the contract's deployment block — read
  // back from the stored deployment transaction's receipt when
  // possible, else the known deployment block constant.
  let watermark =
    typeof doc.potChainSyncLastBlock === "number" ? doc.potChainSyncLastBlock : NaN;
  if (!Number.isInteger(watermark) || watermark < 0) {
    let startBlock = POT_CONTRACT_DEPLOY_BLOCK;
    if (doc.potContractTxHash) {
      try {
        const receipt = await baseRpc("eth_getTransactionReceipt", [
          doc.potContractTxHash
        ]);
        const bn =
          receipt && typeof receipt.blockNumber === "string"
            ? parseInt(receipt.blockNumber, 16)
            : NaN;
        if (Number.isInteger(bn) && bn > 0) startBlock = bn;
      } catch (e) {
        // Keep the constant fallback.
      }
    }
    watermark = startBlock - 1;
  }

  const headHex = await baseRpc("eth_blockNumber", []);
  const head = typeof headHex === "string" ? parseInt(headHex, 16) : NaN;
  if (!Number.isInteger(head)) return;
  const target = head - POT_SYNC_CONFIRMATIONS;
  if (target <= watermark) {
    // Nothing to scan — but pin a first-run watermark so the
    // start block is stored even before any chunk is scanned.
    // Through mutateDoc like every board write; a failure here
    // throws to the wrapper, which swallows it — the board read
    // is unaffected and the next read retries the pin.
    if (doc.potChainSyncLastBlock !== watermark) {
      const pinned = await mutateDoc(
        (d) => (d.potChainSyncLastBlock === watermark ? true : null),
        (d) => {
          d.potChainSyncLastBlock = watermark;
          return true;
        }
      );
      doc.potChainSyncLastBlock = pinned.doc.potChainSyncLastBlock;
    }
    return;
  }

  // Only escrow-era weeks are synced: the contract itself was
  // deployed after the escrow start, so this is defence in depth.
  const escrowWeekIdSec = Math.floor(WEEKLY_KINDNESS_POT_ESCROW_START_MS / 1000);
  const knownTx = new Set();
  for (const row of doc.credits) {
    if (row.txHash) knownTx.add(String(row.txHash).toLowerCase());
  }
  // Candidate fids for contributor resolution: the pot owner
  // first, then everyone the board already knows.
  const candidateFids = [POT_OWNER_FID];
  const seenFids = new Set(candidateFids);
  for (const row of doc.credits) {
    for (const fid of [row.giverFid, row.recipientFid]) {
      if (typeof fid === "number" && fid > 0 && !seenFids.has(fid)) {
        seenFids.add(fid);
        candidateFids.push(fid);
      }
    }
  }

  const blockTsCache = new Map();
  let cursor = watermark;
  let chunks = 0;
  while (cursor < target && chunks < POT_SYNC_MAX_CHUNKS) {
    const chunkEnd = Math.min(cursor + POT_SYNC_CHUNK_BLOCKS, target);
    const logs = await fetchPotContributionLogs(
      contractAddress,
      cursor + 1,
      chunkEnd
    );
    // This chunk's inserts are collected first and written at the
    // end of the chunk through mutateDoc (ids are assigned there,
    // from the fresh doc's seq): the chunk's rows and its
    // watermark advance land — and are confirmed — together, or
    // not at all.
    const chunkRows = [];
    for (const log of logs) {
      if (!log || log.removed === true) continue;
      const topics = Array.isArray(log.topics) ? log.topics : [];
      const weekTopic = topics[1];
      const fromTopic = topics[2];
      if (
        typeof weekTopic !== "string" ||
        typeof fromTopic !== "string" ||
        typeof log.transactionHash !== "string" ||
        typeof log.blockNumber !== "string"
      ) {
        continue;
      }
      let weekId = 0;
      let amountRaw = 0n;
      try {
        weekId = Number(BigInt(weekTopic));
        amountRaw = BigInt(typeof log.data === "string" ? log.data : "0x0");
      } catch (e) {
        continue;
      }
      const fromAddress = ("0x" + fromTopic.slice(-40)).toLowerCase();
      const txHash = log.transactionHash.toLowerCase();
      if (!Number.isInteger(weekId) || weekId < escrowWeekIdSec) continue;
      if (!ETH_ADDRESS_PATTERN.test(fromAddress) || amountRaw <= 0n) continue;
      if (!/^0x[0-9a-f]{64}$/.test(txHash) || knownTx.has(txHash)) continue;
      const blockNumber = parseInt(log.blockNumber, 16);
      if (!Number.isInteger(blockNumber)) continue;
      // The row's createdAt is the contribution's block time.
      // Some RPCs stamp logs directly; otherwise fetch the block.
      // If neither works, stop BEFORE the watermark can pass
      // this log — a later run retries with the date intact.
      let tsSec = await baseBlockTimestampSec(blockNumber, blockTsCache);
      if (tsSec === null && typeof log.blockTimestamp === "string") {
        const parsed = parseInt(log.blockTimestamp, 16);
        if (Number.isInteger(parsed) && parsed > 0) tsSec = parsed;
      }
      if (tsSec === null) return;
      const profile = await resolvePotContributor(fromAddress, candidateFids);
      const displayName = profile ? profile.displayName : shortAddress(fromAddress);
      chunkRows.push({
        kind: "pot",
        giverFid: profile ? profile.fid : null,
        giverUsername: profile ? profile.username : null,
        giverDisplayName: displayName,
        giverPfpUrl: profile ? profile.pfpUrl : null,
        giverVerified: !!profile,
        // Same self-snapshot recordPotContribution writes: a
        // contribution is to the pot, not to a person, and
        // buildBoard excludes kind "pot" rows from every person
        // aggregate. An unresolved contributor files under fid 0
        // with the shortened address as the display name.
        recipientFid: profile ? profile.fid : 0,
        recipientUsername: profile ? profile.username : null,
        recipientDisplayName: displayName,
        recipientPfpUrl: profile ? profile.pfpUrl : null,
        category: "pot",
        note: "",
        txHash: txHash,
        tipToken: "USDC",
        tipAmount: formatUsdcBaseUnits(amountRaw),
        tipAddress: null,
        potWeekId: weekId,
        idempotencyKey: null,
        createdAt: tsSec * 1000
      });
      knownTx.add(txHash);
    }
    // Write the chunk through mutateDoc: presence is every chunk
    // row's tx hash stored AND the watermark at chunkEnd. If the
    // write can't be confirmed, mutateDoc throws — the wrapper
    // swallows it, the stored watermark stays behind this chunk,
    // and the next getBoard retries the chunk (its inserts dedupe
    // by tx hash, so a partially landed chunk can't double-count).
    const synced = await mutateDoc(
      (d) => {
        const wm =
          typeof d.potChainSyncLastBlock === "number" ? d.potChainSyncLastBlock : -1;
        const allIn = chunkRows.every((r) =>
          d.credits.some(
            (c) => c.txHash && String(c.txHash).toLowerCase() === r.txHash
          )
        );
        return allIn && wm >= chunkEnd ? true : null;
      },
      (d) => {
        for (const r of chunkRows) {
          if (
            !d.credits.some(
              (c) => c.txHash && String(c.txHash).toLowerCase() === r.txHash
            )
          ) {
            d.credits.push({ ...r, id: ++d.seq });
          }
        }
        if (
          typeof d.potChainSyncLastBlock !== "number" ||
          d.potChainSyncLastBlock < chunkEnd
        ) {
          d.potChainSyncLastBlock = chunkEnd;
        }
        return true;
      }
    );
    // Keep the caller's doc in step with the confirmed write:
    // getBoard builds its response from it, so it must carry the
    // rows this run just landed.
    doc.credits = synced.doc.credits;
    doc.seq = synced.doc.seq;
    doc.potChainSyncLastBlock = synced.doc.potChainSyncLastBlock;
    cursor = chunkEnd;
    chunks += 1;
  }
}

let potSyncInFlight = null;
let potSyncLastStartedAt = 0;

// The getBoard-facing entry: at most one run per throttle window
// per process, concurrent callers share the in-flight run, and no
// failure ever reaches the board.
async function syncPotContributionsFromChain(doc) {
  if (!doc.potContractAddress) return;
  if (potSyncInFlight) {
    await potSyncInFlight;
    return;
  }
  if (Date.now() - potSyncLastStartedAt < POT_SYNC_THROTTLE_MS) return;
  potSyncLastStartedAt = Date.now();
  potSyncInFlight = (async () => {
    try {
      await runPotChainSync(doc);
    } catch (e) {
      // The board must never break because Base is unreachable;
      // the watermark simply stays put and the next read retries.
    } finally {
      potSyncInFlight = null;
    }
  })();
  await potSyncInFlight;
}

// ---------- handler ----------
export default async (req, res) => {
  try {
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed." });
    }
    const body = req.body || {};
    const action = String(body.action || "");
    const args = body.args && typeof body.args === "object" ? body.args : {};

    if (action === "getBoard") {
      const doc = await loadDoc();
      normalizeDoc(doc);
      // Reconcile the pot contributor list from the chain first
      // (see syncPotContributionsFromChain): inserts any on-chain
      // contribution whose recordPotContribution call never
      // landed, so this response already includes it.
      await syncPotContributionsFromChain(doc);
      // Fill the purple-flag cache for this week's (and last
      // week's) pot contenders before the leaders are built, so
      // buildPotLeaders can apply the week-2-onward flag rule from
      // doc.nsFlagByFid. Never allowed to fail the board.
      await resolvePotNsFlags(doc);
      // Category suggestions ride along ONLY for the verified
      // owner: an optional Quick Auth token on the read is
      // verified (a bad or missing token is not an error — the
      // board is public — it just means no suggestions).
      let viewerFid = null;
      const boardToken =
        args.auth && typeof args.auth.token === "string" ? args.auth.token.trim() : "";
      if (boardToken) {
        viewerFid = await verifyQuickAuthToken(boardToken);
      }
      return res.status(200).json(buildBoard(doc, viewerFid));
    }
    if (action === "searchUsers") {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (query.length < 2 || query.length > 40) {
        return res.status(400).json({ error: "Type at least 2 characters to search." });
      }
      const users = await searchFarcasterUsers(query);
      return res.status(200).json({ users });
    }
    if (action === "getRecipientWallets") {
      return res.status(200).json(await getRecipientWallets(args));
    }
    if (action === "giveCredit") {
      return res.status(200).json(await giveCredit(args));
    }
    if (action === "suggestCategory") {
      return res.status(200).json(await suggestCategory(args));
    }
    if (action === "recordTip") {
      return res.status(200).json(await recordTip(args));
    }
    if (action === "backfillVerifiedTips") {
      return res.status(200).json(await backfillVerifiedTips());
    }
    if (action === "recordPotContribution") {
      return res.status(200).json(await recordPotContribution(args));
    }
    if (action === "markPotFinalized") {
      return res.status(200).json(await markPotFinalized(args));
    }
    if (action === "setPotContractAddress") {
      return res.status(200).json(await setPotContractAddress(args));
    }
    return res.status(400).json({ error: "Unknown action." });
  } catch (e) {
    const message = e && e.message ? e.message : "Something went wrong — try again.";
    return res.status(400).json({ error: message });
  }
};
