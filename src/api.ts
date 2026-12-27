// Typed client for the Vercel API in api/actions.js.
//
// In the Muse artifact build this module was generated from the server
// actions by @hatch/space-sdk. The Vercel port keeps the exact same call
// surface — api.getBoard({}), api.searchUsers({ query }),
// api.getRecipientWallets({ fid }), api.giveCredit({...}),
// api.recordTip({...}), api.backfillVerifiedTips({}),
// api.recordPotContribution({...}), api.markPotFinalized({...}),
// api.setPotContractAddress({...}) —
// implemented as a POST to /api/actions with
// { action, args }. Response shapes are identical to the artifact's
// server actions (see server/src/actions.ts, the canonical TypeScript
// source this port mirrors).

export interface Credit {
  id: number;
  kind: "credit" | "tip" | "pot";
  giverFid: number | null;
  giverUsername: string | null;
  giverDisplayName: string | null;
  giverPfpUrl: string | null;
  giverVerified: boolean;
  recipientFid: number;
  recipientUsername: string | null;
  recipientDisplayName: string | null;
  recipientPfpUrl: string | null;
  category: string;
  // All reasons picked for a multi-reason credit; null on rows
  // stored before multi-select existed (their `category` is the
  // whole story).
  categories: string[] | null;
  note: string;
  txHash: string | null;
  tipToken: string | null;
  tipAmount: string | null;
  tipAddress: string | null;
  createdAt: string;
}

export interface Person {
  key: string;
  fid: number | null;
  username: string | null;
  displayName: string | null;
  pfpUrl: string | null;
  verified: boolean;
  received: number;
  given: number;
  receivedThisWeek: number;
  givenThisWeek: number;
  score: number;
  // Real money this person has tipped through the app, per asset, as
  // exact decimal strings ("0" when they have never tipped that asset).
  tippedEth: string;
  tippedUsdc: string;
}

export interface CategorySuggestion {
  id: string;
  fid: number;
  username: string | null;
  displayName: string | null;
  text: string;
  createdAt: string;
}

export interface Board {
  // Member-suggested reason categories, newest first — present
  // ONLY when the board was read with the app owner's verified
  // Quick Auth token; absent for every other caller.
  categorySuggestions?: CategorySuggestion[];
  credits: Credit[];
  standings: Person[];
  mostThankedThisWeek: {
    key: string;
    fid: number | null;
    username: string | null;
    displayName: string | null;
    pfpUrl: string | null;
    count: number;
  }[];
  totalCredits: number;
  // Community "kindness paid": real ETH and USDC tipped through the
  // app, summed per asset from the recorded tip rows (never converted
  // between assets); tipCount counts tip credits only.
  kindnessPaid: {
    tipCount: number;
    ethTotal: string;
    usdcTotal: string;
  };
  // Weekly Kindness Pot: top 3 by credits received in the current
  // calendar week (Monday 00:00 – Sunday 23:59, Asia/Almaty), ties
  // by earliest received; prizes are the 50/30/20 split of
  // totalUsdc (WEEKLY_KINDNESS_POT_USDC server-side). weekStart /
  // weekEnd are the week's boundary instants; weekLabel is its
  // short date range (e.g. "Dec 14–20"). Before the official
  // start (WEEKLY_KINDNESS_POT_START_MS — Monday, Dec 21, 2026,
  // 00:00 Asia/Almaty) hasStarted is false, startsAt / startLabel
  // name that start, weekStart / weekEnd / weekLabel describe
  // the first pot week (Dec 21–27), and leaders is empty.
  // Escrow fields (from week 1): weekId is the current pot week's
  // Monday 00:00 Asia/Almaty in unix SECONDS (the KindnessPot
  // contract's weekId); escrowStartsAt is the escrow gate instant
  // (Monday, Dec 21, 2026, 00:00 Asia/Almaty); contributions are
  // this week's recorded on-chain pot contributions (kind "pot"
  // rows — excluded from the feed, standings, scores, and Kindness
  // paid); lastWeek is the previous calendar week once it was an
  // escrow week — its top 3 by the same ranking plus its
  // finalization record when the owner has finalized it on-chain —
  // and null before the first escrow week has ended.
  // contractAddress is the KindnessPot escrow contract's address
  // once the owner has deployed it in-app and the server has
  // verified and stored it — null until then.
  kindnessPot: {
    contractAddress: string | null;
    totalUsdc: number;
    prizesUsdc: number[];
    weekStart: string;
    weekEnd: string;
    weekLabel: string;
    weekId: number;
    hasStarted: boolean;
    startsAt: string;
    startLabel: string;
    escrowStartsAt: string;
    leaders: PotLeader[];
    contributions: {
      id: number;
      fid: number;
      username: string | null;
      displayName: string | null;
      pfpUrl: string | null;
      amountUsdc: string;
      txHash: string | null;
      createdAt: string;
    }[];
    lastWeek: {
      weekStart: string;
      weekEnd: string;
      weekLabel: string;
      weekId: number;
      leaders: PotLeader[];
      finalized: {
        txHash: string;
        finalizedAt: string;
        winners: {
          fid: number;
          username: string | null;
          address: string;
          amountUsdc: string;
        }[];
      } | null;
    } | null;
  };
}

export interface PotLeader {
  key: string;
  fid: number | null;
  username: string | null;
  displayName: string | null;
  pfpUrl: string | null;
  receivedCount: number;
  prizeUsdc: number;
  earliestReceivedAt: string;
}

export interface SearchUserResult {
  fid: number;
  username: string | null;
  displayName: string | null;
  pfpUrl: string | null;
}

export interface WriteResult {
  creditId: number;
  duplicate: boolean;
}

export interface BackfillResult {
  inserted: number;
  alreadyPresent: number;
  creditIds: number[];
}

export interface RecipientWallets {
  fid: number;
  username: string | null;
  // Ethereum addresses this account has verified on Farcaster, in the
  // order Warpcast reports them; empty when it has none.
  addresses: string[];
}

async function call<T>(action: string, args: Record<string, unknown>): Promise<T> {
  const res = await fetch("/api/actions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, args }),
  });
  const data = (await res.json().catch(() => null)) as
    | (T & { error?: unknown })
    | { error?: unknown }
    | null;
  if (!res.ok) {
    const message =
      data && typeof data.error === "string" && data.error
        ? data.error
        : "Something went wrong — try again.";
    throw new Error(message);
  }
  return data as T;
}

export const api = {
  getBoard: (args: { auth?: { token: string } }) =>
    call<Board>("getBoard", args.auth ? { auth: args.auth } : {}),
  searchUsers: (args: { query: string }) =>
    call<{ users: SearchUserResult[] }>("searchUsers", args),
  getRecipientWallets: (args: { fid: number }) =>
    call<RecipientWallets>("getRecipientWallets", args),
  giveCredit: (args: {
    auth: { token: string };
    recipientFid: number;
    category?: string;
    categories?: string[];
    note: string;
    idempotencyKey: string;
  }) => call<WriteResult>("giveCredit", args),
  // Suggests a new reason category (Quick Auth required, like
  // giveCredit). Returns the stored suggestion; the list itself is
  // only ever returned by getBoard to the app owner.
  suggestCategory: (args: { auth: { token: string }; text: string }) =>
    call<CategorySuggestion>("suggestCategory", args),
  recordTip: (args: {
    auth: { token: string };
    recipientFid: number;
    txHash: string;
    token: "ETH" | "USDC";
    amount: string;
    toAddress: string;
  }) => call<WriteResult>("recordTip", args),
  // One-off verified backfill of the confirmed tips whose
  // recordTip never landed (two from Dec 14, 2026, one from
  // Dec 27, 2026); the tip data is fixed server-side and the call
  // is idempotent (keyed by tx hash).
  backfillVerifiedTips: (_args: Record<string, never>) =>
    call<BackfillResult>("backfillVerifiedTips", {}),
  // Records one confirmed on-chain contribution to the KindnessPot
  // escrow as a kind "pot" row (one row per tx hash). Contributions
  // never count as kindness credits.
  recordPotContribution: (args: {
    auth: { token: string };
    txHash: string;
    amount: string;
    weekId: number;
  }) => call<WriteResult>("recordPotContribution", args),
  // Marks a pot week finalized on-chain (owner only, fid 3354673 —
  // enforced server-side from the verified token).
  markPotFinalized: (args: {
    auth: { token: string };
    weekId: number;
    txHash: string;
    winners: { fid: number; address: string; amountUsdc: string }[];
  }) => call<{ ok: true; duplicate: boolean }>("markPotFinalized", args),
  // Stores the KindnessPot contract's address after the owner's
  // in-app deployment (owner only, fid 3354673 — enforced
  // server-side from the verified token, and the server verifies
  // the deployment receipt on Base before storing).
  setPotContractAddress: (args: {
    auth: { token: string };
    address: string;
    txHash: string;
  }) =>
    call<{ ok: true; duplicate: boolean; contractAddress: string }>(
      "setPotContractAddress",
      args,
    ),
};
