// Drizzle schema for NS Kindness Credits v2.
//
// One table: `credits`. Every row is one kindness credit on the shared
// board — either a plain thank-you (kind = "credit") or an on-chain tip
// that confirmed on Base (kind = "tip", category = "tip", tx_hash set).
// There are deliberately no seed/sample rows anywhere: the board starts
// empty and nothing re-creates starter content.
//
// Identity columns are snapshots resolved server-side at write time:
// the giver comes only from a verified Farcaster Quick Auth token (fid
// from the token, profile resolved from that fid), so giver_fid is set
// and giver_verified is 1 on every row — the production build has no
// typed-name fallback. The recipient is always a real Farcaster account
// picked from user search, resolved server-side from the recipient fid
// the client picked.
//
// Weekly Kindness Pot escrow rows (from week 1, Dec 21, 2026):
// a contribution to the on-chain KindnessPot contract is recorded as a
// credit row with kind = "pot" — the contributor fills BOTH the giver
// and recipient snapshot columns (a contribution is to the pot, not to
// a person), category is "pot", tip_token is "USDC", tip_amount is the
// contributed amount, tx_hash is the contribute transaction (unique —
// one row per transaction), and pot_week_id is the week's Monday
// 00:00 Asia/Almaty as a unix timestamp in seconds (the contract's
// weekId). Pot rows are NOT kindness credits: getBoard excludes them
// from the feed, standings, scores, and Kindness paid, and returns
// them separately as the current week's contributor list.
//
// A third table, `pot_finalizations`, holds one row per finalized pot
// week: the weekId (unix seconds, primary key), the finalize
// transaction hash, and the winners + amounts actually paid, stored
// as JSON ([{ fid, username, address, amountUsdc }]). A row exists
// only after the owner's finalize transaction confirmed on Base.
//
// A fourth table, `pot_settings`, is a tiny key/value store for the
// pot's one-time setup facts. Its first entries are the KindnessPot
// escrow contract's address and deployment transaction hash, written
// once by setPotContractAddress after Ben deploys the contract from
// inside the app and the server verifies the deployment receipt on
// Base. getBoard reads the address back out and returns it as
// kindnessPot.contractAddress, so the client learns where the pot
// contract lives without a rebuild. A third entry is the pot chain
// sync's block watermark (pot_chain_sync_last_block): the last Base
// block getBoard has fully scanned for the contract's Contributed
// events while reconciling the contributor list from the chain.
//
// A second table, `notification_tokens`, holds one Farcaster mini app
// notification token per fid — the token + notification URL a Farcaster
// client issued when that member added the app / enabled notifications,
// delivered to the webhook (see handleWebhook in actions.ts). It is the
// same shared store as the board: giveCredit looks the recipient's fid
// up here after a write and sends them a notification when a row
// exists. Rows are deleted when the member disables notifications or
// removes the app, or when the notification endpoint reports the token
// as invalid.

import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const credits = sqliteTable(
  "credits",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind", { enum: ["credit", "tip", "pot"] }).notNull().default("credit"),
    giverFid: integer("giver_fid"),
    giverUsername: text("giver_username"),
    giverDisplayName: text("giver_display_name"),
    giverPfpUrl: text("giver_pfp_url"),
    giverVerified: integer("giver_verified", { mode: "boolean" }).notNull().default(false),
    recipientFid: integer("recipient_fid").notNull(),
    recipientUsername: text("recipient_username"),
    recipientDisplayName: text("recipient_display_name"),
    recipientPfpUrl: text("recipient_pfp_url"),
    category: text("category").notNull(),
    // Multi-reason credits (Dec 27, 2026): the full list of reason
    // category ids the giver picked, as a JSON array string. Null on
    // every row stored before multi-select existed (and on tip / pot
    // rows); `category` always holds the first picked reason so older
    // readers keep working.
    categories: text("categories"),
    note: text("note").notNull().default(""),
    txHash: text("tx_hash"),
    tipToken: text("tip_token"),
    tipAmount: text("tip_amount"),
    tipAddress: text("tip_address"),
    // Kind "pot" rows only: the escrow week this contribution belongs
    // to — the week's Monday 00:00 Asia/Almaty as a unix timestamp in
    // SECONDS (the KindnessPot contract's weekId). Null on every
    // credit / tip row.
    potWeekId: integer("pot_week_id"),
    idempotencyKey: text("idempotency_key"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("credits_tx_hash_unique").on(table.txHash),
    uniqueIndex("credits_idempotency_key_unique").on(table.idempotencyKey),
    index("credits_created_at_idx").on(table.createdAt),
  ],
);

export const potFinalizations = sqliteTable(
  "pot_finalizations",
  {
    // The finalized week: Monday 00:00 Asia/Almaty as a unix
    // timestamp in seconds (the contract's weekId). One row per week.
    weekId: integer("week_id").primaryKey(),
    txHash: text("tx_hash").notNull(),
    // JSON: [{ fid, username, address, amountUsdc }] — the winners
    // the finalize transaction paid and the exact USDC amount each
    // received (decimal string), as computed from the contract's
    // week balance at finalize time.
    winnersJson: text("winners_json").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [uniqueIndex("pot_finalizations_tx_hash_unique").on(table.txHash)],
);

export const potSettings = sqliteTable("pot_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// Member-suggested reason categories (Dec 27, 2026): one row per
// suggestion from the Give tab's "Suggest a new reason" field. The
// suggester's identity is a snapshot resolved server-side from their
// verified Quick Auth token, exactly like a credit's giver columns.
// Suggestions are not credits: they never score, and getBoard only
// ever returns them to the app owner (fid 3354673).
export const categorySuggestions = sqliteTable("category_suggestions", {
  id: text("id").primaryKey(),
  fid: integer("fid").notNull(),
  username: text("username"),
  displayName: text("display_name"),
  text: text("text").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const notificationTokens = sqliteTable("notification_tokens", {
  fid: integer("fid").primaryKey(),
  token: text("token").notNull(),
  notificationUrl: text("notification_url").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
