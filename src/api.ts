// Typed client for the Vercel API in api/actions.js.
//
// In the Muse artifact build this module was generated from the server
// actions by @hatch/space-sdk. The Vercel port keeps the exact same call
// surface — api.getBoard({}), api.searchUsers({ query }),
// api.getRecipientWallets({ fid }), api.giveCredit({...}),
// api.recordTip({...}), api.backfillVerifiedTips({}) — implemented as a POST to /api/actions with
// { action, args }. Response shapes are identical to the artifact's
// server actions (see server/src/actions.ts, the canonical TypeScript
// source this port mirrors).

export interface Credit {
  id: number;
  kind: "credit" | "tip";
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

export interface Board {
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
  getBoard: (_args: Record<string, never>) => call<Board>("getBoard", {}),
  searchUsers: (args: { query: string }) =>
    call<{ users: SearchUserResult[] }>("searchUsers", args),
  getRecipientWallets: (args: { fid: number }) =>
    call<RecipientWallets>("getRecipientWallets", args),
  giveCredit: (args: {
    auth: { token: string };
    recipientFid: number;
    category: string;
    note: string;
    idempotencyKey: string;
  }) => call<WriteResult>("giveCredit", args),
  recordTip: (args: {
    auth: { token: string };
    recipientFid: number;
    txHash: string;
    token: "ETH" | "USDC";
    amount: string;
    toAddress: string;
  }) => call<WriteResult>("recordTip", args),
  // One-off verified backfill of the two Dec 14, 2026 tips whose
  // recordTip never landed; the tip data is fixed server-side and
  // the call is idempotent (keyed by tx hash).
  backfillVerifiedTips: (_args: Record<string, never>) =>
    call<BackfillResult>("backfillVerifiedTips", {}),
};
