import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

// Packaging note (Vercel export): in the Muse artifact build this import
// came from @hatch/space-sdk. Here it is a tiny local equivalent — a fixed
// top scrim that keeps content clear of the device safe area.
function SafeAreaTopScrim() {
  return (
    <div
      aria-hidden="true"
      className="fixed top-0 left-0 right-0 z-40 pointer-events-none"
      style={{
        height: "env(safe-area-inset-top)",
        background: "var(--bg)",
      }}
    />
  );
}

// Input limits below mirror the server request schema in api/actions.js
// (search query max 40, note max 120, tip amount max 16, address 42 chars,
// category suggestion 2–60 chars)
// — the artifact build injected them from the schema via a macro; the
// values are written out here so the page and the server can't disagree.
import {
Backpack,
BadgeCheck,
Bell,
BookOpen,
ChevronDown,
ChevronUp,
Clock,
Coins,
ExternalLink,
Gift,
Handshake,
Heart,
Repeat,
Rss,
Search,
Sun,
Trophy,
UserPlus,
UtensilsCrossed,
Wallet,
Wrench,
X,
} from "lucide-react";
import { api, type Board } from "./api";
import {
addMiniApp,
composeCast,
detectFarcasterUser,
getEthereumProvider,
getQuickAuthToken,
isInFarcasterHost,
openFarcasterProfile,
profileUrlFor,
type EthProvider,
type FarcasterUser,
} from "./farcaster";

type Credit = Board["credits"][number];
type Person = Board["standings"][number];
// One row of the Standings tab's weekly view: the Social Credit
// formula applied to the current calendar week only (see
// weeklyStandings in the component). allTimeScore and earliestMs
// are ranking tie-breakers, not displayed.
type WeeklyStanding = {
  key: string;
  fid: number | null;
  username: string | null;
  displayName: string | null;
  pfpUrl: string | null;
  received: number;
  given: number;
  gained: number;
  allTimeScore: number;
  earliestMs: number;
};
type SearchUser = Awaited<ReturnType<typeof api.searchUsers>>["users"][number];
type CategoryId = "helped" | "intro" | "generous" | "fixed" | "gear" | "knowledge" | "fed" | "day";
type AuthPayload = { token: string };

const CATEGORIES: { id: CategoryId; label: string; cast: string; Icon: typeof Handshake }[] = [
  { id: "helped", label: "Helped out", cast: "for helping out", Icon: Handshake },
  { id: "intro", label: "Great intro", cast: "for a great intro", Icon: UserPlus },
  { id: "generous", label: "Generous", cast: "for being generous", Icon: Gift },
  { id: "fixed", label: "Fixed it", cast: "for fixing it", Icon: Wrench },
  { id: "gear", label: "Lent gear", cast: "for lending me gear", Icon: Backpack },
  { id: "knowledge", label: "Shared knowledge", cast: "for sharing what you know", Icon: BookOpen },
  { id: "fed", label: "Fed me", cast: "for feeding me", Icon: UtensilsCrossed },
  { id: "day", label: "Made my day", cast: "for making my day", Icon: Sun },
];
const TIP_CATEGORY = { label: "On-chain tip", Icon: Wallet };
// Retired categories stay resolvable so credits already on the board keep
// displaying with their original label — history is never rewritten.
const LEGACY_CATEGORIES: { id: string; label: string; Icon: typeof Handshake }[] = [
  { id: "shift", label: "Covered a shift", Icon: Repeat },
  { id: "ontime", label: "On time", Icon: Clock },
];
function categoryMeta(id: string): { label: string; Icon: typeof Handshake } {
  if (id === "tip") return TIP_CATEGORY;
  return CATEGORIES.find((c) => c.id === id) ?? LEGACY_CATEGORIES.find((c) => c.id === id) ?? CATEGORIES[0]!;
}

// The reasons on a stored credit: the multi-select list when the row
// carries one, otherwise its single category — rows stored before
// multi-select render exactly as they always did.
function creditCategories(credit: Credit): string[] {
  return credit.categories && credit.categories.length > 0
    ? credit.categories
    : [credit.category];
}
function creditCategoryLabel(credit: Credit): string {
  return creditCategories(credit)
    .map((id) => categoryMeta(id).label)
    .join(" · ");
}

// When the shared board can't confirm a save (the server's
// "couldn't be confirmed" error), the write may still land — and
// the idempotency key / tx hash makes retrying the IDENTICAL call
// safe: the server returns the already-stored write instead of
// double-counting it. Retry a few times, a few seconds apart,
// before the error is shown; a success on any retry is just a
// normal success. The pending-tip record stays in localStorage
// until the board confirms the tip, so nothing is lost either way.
const UNCONFIRMED_SAVE_RETRIES = 3;
const UNCONFIRMED_SAVE_DELAY_MS = 5000;
async function withUnconfirmedRetry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      const unconfirmed =
        error instanceof Error &&
        error.message.includes("couldn't be confirmed on the shared board");
      if (!unconfirmed || attempt >= UNCONFIRMED_SAVE_RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, UNCONFIRMED_SAVE_DELAY_MS));
    }
  }
}

// Rank tiers, unchanged from v1.
const TIERS = [
  { min: 1200, label: "Supreme Kindness Comrade" },
  { min: 1150, label: "Pillar of the Community" },
  { min: 1100, label: "Model Citizen" },
  { min: 1050, label: "Good Citizen" },
  { min: 1000, label: "Certified Decent Human" },
];
function tierFor(score: number): { label: string; min: number; next: number | null } {
  for (const tier of TIERS) {
    if (score >= tier.min) {
      const idx = TIERS.indexOf(tier);
      return { label: tier.label, min: tier.min, next: idx > 0 ? TIERS[idx - 1]!.min : null };
    }
  }
  return { label: TIERS[TIERS.length - 1]!.label, min: 1000, next: 1050 };
}
function tierLabelAt(score: number): string {
  return tierFor(score).label;
}

function personName(displayName: string | null, username: string | null, fid: number | null): string {
  if (displayName) return displayName;
  if (username) return `@${username}`;
  if (fid !== null) return `Farcaster member #${fid}`;
  return "Someone";
}

const AV_COLORS = ["#7C5CFC", "#0A8A4B", "#D97706", "#2563EB", "#DB2777", "#0891B2", "#9333EA", "#C2410C", "#4D7C0F", "#B45309"];
function avatarColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return AV_COLORS[h % AV_COLORS.length]!;
}
function initials(name: string): string {
  const parts = name.replace(/^@/, "").split(/\s+/).filter(Boolean);
  const first = parts[0]?.charAt(0) ?? "?";
  const second = parts[1]?.charAt(0) ?? "";
  return (first + second).toUpperCase();
}

function Avatar({
  name,
  pfpUrl,
  size = 36,
}: {
  name: string;
  pfpUrl: string | null;
  size?: number;
}) {
  const [imgOk, setImgOk] = useState(true);
  if (pfpUrl && imgOk) {
    return (
      <img
        src={pfpUrl}
        alt=""
        width={size}
        height={size}
        onError={() => setImgOk(false)}
        className="rounded-full object-cover flex-none"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="rounded-full flex-none flex items-center justify-center text-white font-extrabold"
      style={{ width: size, height: size, background: avatarColor(name), fontSize: size * 0.38 }}
    >
      {initials(name)}
    </span>
  );
}

// A person's name/avatar as a real link to their Farcaster profile.
// The anchor always carries the profile URL (href + new tab), so in a
// plain browser it behaves like any link; inside a Farcaster client
// the tap is intercepted and routed through openFarcasterProfile
// (SDK viewProfile by fid, openUrl fallback). When a person has
// neither a username nor a fid there is no profile to open and the
// content renders as plain text. Interactive neighbours (the clear
// button on the picked-recipient chip, the Cast it / tip controls)
// always stay OUTSIDE this element — links never wrap buttons.
function ProfileLink({
  fid,
  username,
  name,
  children,
  className,
  style,
}: {
  fid: number | null;
  username: string | null;
  name: string;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  const url = profileUrlFor(username, fid);
  if (!url) {
    return (
      <span className={className} style={style}>
        {children}
      </span>
    );
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`View ${name} on Farcaster`}
      title={`View ${name} on Farcaster`}
      onClick={(e) => {
        // Outside a Farcaster client the anchor itself opens the
        // profile in a new tab — only intercept inside a client.
        if (!isInFarcasterHost()) return;
        e.preventDefault();
        void openFarcasterProfile({ fid, username });
      }}
      className={className}
      style={{ color: "inherit", textDecoration: "none", ...style }}
    >
      {children}
    </a>
  );
}

// Per-asset tip totals, e.g. "25 USDC + 0.05 ETH". Assets are listed
// in their own units and never merged or converted to a USD figure —
// each total is the real sum of recorded tips in that asset. Returns
// "" when both totals are zero.
function formatTipTotals(usdcTotal: string, ethTotal: string): string {
  const parts: string[] = [];
  if (usdcTotal !== "0") parts.push(`${usdcTotal} USDC`);
  if (ethTotal !== "0") parts.push(`${ethTotal} ETH`);
  return parts.join(" + ");
}

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  const diff = Date.now() - then;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// ---------- on-chain tip helpers (Base) ----------

const BASE_CHAIN_ID = "0x2105";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

function toUnits(str: string, decimals: number): bigint {
  const parts = str.split(".");
  const whole = parts[0] === "" || parts[0] === undefined ? "0" : parts[0];
  let frac = parts[1] ?? "";
  if (frac.length > decimals) frac = frac.substring(0, decimals);
  while (frac.length < decimals) frac += "0";
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac === "" ? "0" : frac);
}
function pad64(hex: string): string {
  let out = hex;
  while (out.length < 64) out = `0${out}`;
  return out;
}
function shortAddr(a: string): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

async function ensureBase(provider: EthProvider): Promise<void> {
  const id = (await provider.request({ method: "eth_chainId" })) as string;
  if (id === BASE_CHAIN_ID) return;
  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: BASE_CHAIN_ID }],
    });
  } catch (e) {
    if ((e as { code?: number })?.code === 4902) {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: BASE_CHAIN_ID,
            chainName: "Base",
            nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
            rpcUrls: ["https://mainnet.base.org"],
            blockExplorerUrls: ["https://basescan.org"],
          },
        ],
      });
      return;
    }
    throw e;
  }
}

// Formats a raw on-chain integer amount as a plain decimal string,
// trimming trailing fractional zeros (and capping the displayed
// fraction so a dust balance doesn't print 18 digits).
function formatUnits(value: bigint, decimals: number, maxFrac = 6): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  let frac = digits.slice(digits.length - decimals).replace(/0+$/, "");
  if (frac.length > maxFrac) frac = frac.slice(0, maxFrac).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

type WalletBalances = { ethRaw: bigint; usdcRaw: bigint; eth: string; usdc: string };

// Reads the connected wallet's Base balances up front — ETH via
// eth_getBalance and USDC via balanceOf on the Base USDC contract —
// so an empty wallet is obvious before a send is ever attempted,
// instead of the send request hanging in the wallet with no signal.
async function fetchWalletBalances(
  provider: EthProvider,
  account: string,
): Promise<WalletBalances> {
  const ethHex = (await provider.request({
    method: "eth_getBalance",
    params: [account, "latest"],
  })) as string;
  const usdcHex = (await provider.request({
    method: "eth_call",
    params: [
      {
        to: USDC_BASE,
        data: `0x70a08231${pad64(account.toLowerCase().replace(/^0x/, ""))}`,
      },
      "latest",
    ],
  })) as string;
  const ethRaw = BigInt(ethHex);
  const usdcRaw = BigInt(usdcHex);
  return { ethRaw, usdcRaw, eth: formatUnits(ethRaw, 18), usdc: formatUnits(usdcRaw, 6, 2) };
}

// The wallet's own error message, when it provides one (insufficient
// funds, user rejection, …) — surfaced in the status line instead of
// a generic guess. Long internal payloads are capped for display.
function walletErrorMessage(e: unknown): string | null {
  let msg: string | null = null;
  if (typeof e === "string" && e.trim()) {
    msg = e.trim();
  } else if (e && typeof e === "object") {
    const err = e as {
      message?: unknown;
      data?: { message?: unknown } | string | unknown;
    };
    if (typeof err.message === "string" && err.message.trim()) {
      msg = err.message.trim();
    } else if (
      err.data &&
      typeof err.data === "object" &&
      typeof (err.data as { message?: unknown }).message === "string" &&
      ((err.data as { message: string }).message ?? "").trim()
    ) {
      msg = (err.data as { message: string }).message.trim();
    } else if (typeof err.data === "string" && err.data.trim()) {
      msg = err.data.trim();
    }
  }
  if (!msg) return null;
  return msg.length > 240 ? `${msg.slice(0, 240)}…` : msg;
}

// Polls for the transaction receipt from BOTH the wallet provider
// and the public Base RPC; a receipt from either source settles the
// outcome. The second source matters: the Farcaster wallet provider
// has failed to hand back receipts for transactions that confirmed
// on-chain (Ben's first pot contribution stalled exactly there —
// the approve landed, the receipt never arrived through the wallet,
// and the contribution was never sent). The public RPC reads the
// same chain with no wallet in the middle. Resolves "success" only
// when a receipt exists with a success status — a tip or
// contribution counts toward the score only after that.
async function watchReceipt(
  provider: EthProvider,
  hash: string,
): Promise<"success" | "failed" | "timeout"> {
  for (let tries = 0; tries < 40; tries++) {
    let receipt: { status?: string } | null = null;
    try {
      receipt = (await provider.request({
        method: "eth_getTransactionReceipt",
        params: [hash],
      })) as { status?: string } | null;
    } catch {
      // fall through to the public RPC
    }
    if (!receipt) {
      try {
        receipt = (await baseRpcCall("eth_getTransactionReceipt", [hash])) as {
          status?: string;
        } | null;
      } catch {
        // keep polling
      }
    }
    if (receipt) return receipt.status === "0x1" ? "success" : "failed";
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  return "timeout";
}

// ---------- Weekly Kindness Pot escrow (Base) ----------
//
// From week 1 (Monday, Dec 21, 2026) the Weekly Kindness Pot lives in
// the KindnessPot escrow contract on Base (contracts/KindnessPot.sol
// in this app's source): anyone can contribute USDC to the current
// week's bucket, and the owner finalizes each week on-chain — the
// contract splits the whole bucket 50/30/20 among the week's top 3
// in a single transaction.
//
// The pot contract's address comes from one of two places: this
// build-time constant (an override — set it and it always wins) or
// the address the server reports as kindnessPot.contractAddress
// after Ben deploys the contract from inside the app and the
// server verifies the deployment (see setPotContractAddress
// server-side). The constant stays EMPTY in normal operation.
// While the effective address is empty — and before the escrow
// start the server reports — none of the escrow UI renders and
// the pot card behaves exactly as it did before the escrow
// existed (display-only, winners paid manually).
export const KINDNESS_POT_CONTRACT_ADDRESS = "";
// The KindnessPot creation bytecode, copied byte-exact from
// contracts/KindnessPot.json's "bytecode" field (compiled from
// contracts/KindnessPot.sol, solc 0.8.26). The in-app deploy panel
// sends it as the data of a no-"to" eth_sendTransaction; the
// constructor takes no arguments and the contract's owner becomes
// the deploying wallet — permanently.
export const KINDNESS_POT_BYTECODE = "0x60a0604052348015600e575f80fd5b50336080526080516109856100315f395f818160e8015261030f01526109855ff3fe608060405234801561000f575f80fd5b5060043610610060575f3560e01c80634ddaced21461006457806389a302711461009b5780638c590917146100ce5780638da5cb5b146100e3578063c979bf4e1461010a578063d861e76014610137575b5f80fd5b6100866100723660046107b4565b60016020525f908152604090205460ff1681565b60405190151581526020015b60405180910390f35b6100b673833589fcd6edb6e08f4c7c32d4f71b54bda0291381565b6040516001600160a01b039091168152602001610092565b6100e16100dc3660046107cb565b61014a565b005b6100b67f000000000000000000000000000000000000000000000000000000000000000081565b6101296101183660046107b4565b5f6020819052908152604090205481565b604051908152602001610092565b6100e16101453660046107eb565b610304565b5f8281526001602052604090205460ff16156101a65760405162461bcd60e51b81526020600482015260166024820152751dd9595ac8185b1c9958591e48199a5b985b1a5e995960521b60448201526064015b60405180910390fd5b5f81116101e65760405162461bcd60e51b815260206004820152600e60248201526d616d6f756e74206973207a65726f60901b604482015260640161019d565b6040516323b872dd60e01b81523360048201523060248201526044810182905273833589fcd6edb6e08f4c7c32d4f71b54bda02913906323b872dd906064016020604051808303815f875af1158015610241573d5f803e3d5ffd5b505050506040513d601f19601f820116820180604052508101906102659190610865565b6102a75760405162461bcd60e51b81526020600482015260136024820152721d1c985b9cd9995c919c9bdb4819985a5b1959606a1b604482015260640161019d565b5f82815260208190526040812080548392906102c490849061089f565b9091555050604051818152339083907fb2ed2e021651f85a4754a44651fc09ac5141bc0329ce4dfe8dd712a5d04a8b399060200160405180910390a35050565b336001600160a01b037f000000000000000000000000000000000000000000000000000000000000000016146103685760405162461bcd60e51b81526020600482015260096024820152683737ba1037bbb732b960b91b604482015260640161019d565b5f8381526001602052604090205460ff16156103ba5760405162461bcd60e51b8152602060048201526011602482015270185b1c9958591e48199a5b985b1a5e9959607a1b604482015260640161019d565b600181108015906103cc575060038111155b61040b5760405162461bcd60e51b815260206004820152601060248201526f6e65656420312d332077696e6e65727360801b604482015260640161019d565b5f838152600160208181526040808420805460ff1916909317909255828152818320805490849055825160608101845260328152601e928101929092526014928201929092529091805b848110156104f4575f868683818110610470576104706108b8565b905060200201602081019061048591906108cc565b6001600160a01b0316036104c95760405162461bcd60e51b815260206004820152600b60248201526a3d32b937903bb4b73732b960a91b604482015260640161019d565b8281600381106104db576104db6108b8565b60200201516104ea908361089f565b9150600101610455565b505f8467ffffffffffffffff81111561050f5761050f6108f2565b604051908082528060200260200182016040528015610538578160200160208202803683370190505b5090505f60015b868110156105c0578385826003811061055a5761055a6108b8565b60200201516105699088610906565b610573919061091d565b838281518110610585576105856108b8565b6020026020010181815250508281815181106105a3576105a36108b8565b6020026020010151826105b6919061089f565b915060010161053f565b506105cb818661093c565b825f815181106105dd576105dd6108b8565b6020026020010181815250505f5b868110156107a9575f838281518110610606576106066108b8565b6020026020010151111561071e5773833589fcd6edb6e08f4c7c32d4f71b54bda0291363a9059cbb898984818110610640576106406108b8565b905060200201602081019061065591906108cc565b858481518110610667576106676108b8565b60200260200101516040518363ffffffff1660e01b81526004016106a09291906001600160a01b03929092168252602082015260400190565b6020604051808303815f875af11580156106bc573d5f803e3d5ffd5b505050506040513d601f19601f820116820180604052508101906106e09190610865565b61071e5760405162461bcd60e51b815260206004820152600f60248201526e1d1c985b9cd9995c8819985a5b1959608a1b604482015260640161019d565b878782818110610730576107306108b8565b905060200201602081019061074591906108cc565b6001600160a01b0316897f452cb25970cfe5ad31830fa6a9e619730ca09a0c34ef250fac183f1f519691f6858481518110610782576107826108b8565b602002602001015160405161079991815260200190565b60405180910390a36001016105eb565b505050505050505050565b5f602082840312156107c4575f80fd5b5035919050565b5f80604083850312156107dc575f80fd5b50508035926020909101359150565b5f805f604084860312156107fd575f80fd5b83359250602084013567ffffffffffffffff81111561081a575f80fd5b8401601f8101861361082a575f80fd5b803567ffffffffffffffff811115610840575f80fd5b8660208260051b8401011115610854575f80fd5b939660209190910195509293505050565b5f60208284031215610875575f80fd5b81518015158114610884575f80fd5b9392505050565b634e487b7160e01b5f52601160045260245ffd5b808201808211156108b2576108b261088b565b92915050565b634e487b7160e01b5f52603260045260245ffd5b5f602082840312156108dc575f80fd5b81356001600160a01b0381168114610884575f80fd5b634e487b7160e01b5f52604160045260245ffd5b80820281158282048414176108b2576108b261088b565b5f8261093757634e487b7160e01b5f52601260045260245ffd5b500490565b818103818111156108b2576108b261088b56fea2646970667358221220f72028d695d4b9c2002f81fb995ef7c73339cdf15b466f4d166b5289c8743b9664736f6c634300081a0033";
// The contract's owner: Ben's verified Farcaster wallet, the address
// he deploys from. The finalize flow warns plainly when the connected
// wallet is a different one (the contract would reject the payout).
const KINDNESS_POT_OWNER_ADDRESS = "0x222f5f135B88226cdA77D0d7f44854b948133969";
// Function selectors from the compiled KindnessPot / USDC ABIs
// (contracts/KindnessPot.json — methodIdentifiers).
const POT_BALANCE_SELECTOR = "0xc979bf4e"; // potBalance(uint256)
const POT_CONTRIBUTE_SELECTOR = "0x8c590917"; // contribute(uint256,uint256)
const POT_FINALIZE_SELECTOR = "0xd861e760"; // finalize(uint256,address[])
const USDC_APPROVE_SELECTOR = "0x095ea7b3"; // approve(address,uint256)
const USDC_ALLOWANCE_SELECTOR = "0xdd62ed3e"; // allowance(address,address)
// Public Base RPC for reads only — the pot total is read with a
// plain eth_call, no wallet needed. (Writes always go through the
// user's own wallet provider, like tips.)
const BASE_RPC_URL = "https://mainnet.base.org";

async function baseRpcCall(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(BASE_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`Base RPC answered ${res.status}`);
  const data = (await res.json()) as {
    result?: unknown;
    error?: { message?: string };
  };
  if (data.error) throw new Error(data.error.message ?? "Base RPC error");
  return data.result;
}

// The contract's USDC balance for one weekId (6-decimal units).
async function readPotBalance(weekIdSec: number, potAddress: string): Promise<bigint> {
  const result = await baseRpcCall("eth_call", [
    {
      to: potAddress,
      data: `${POT_BALANCE_SELECTOR}${pad64(weekIdSec.toString(16))}`,
    },
    "latest",
  ]);
  if (typeof result !== "string" || result === "0x") {
    throw new Error("Base RPC returned no pot balance");
  }
  return BigInt(result);
}

// How much USDC the pot contract may already pull from this wallet.
async function readUsdcAllowance(owner: string, potAddress: string): Promise<bigint> {
  const result = await baseRpcCall("eth_call", [
    {
      to: USDC_BASE,
      data: `${USDC_ALLOWANCE_SELECTOR}${pad64(owner.toLowerCase().replace(/^0x/, ""))}${pad64(potAddress.toLowerCase().replace(/^0x/, ""))}`,
    },
    "latest",
  ]);
  if (typeof result !== "string" || result === "0x") {
    throw new Error("Base RPC returned no allowance");
  }
  return BigInt(result);
}

// The contract's split, mirrored so the finalize panel can show the
// exact amounts before the transaction is sent: 50/30/20 by weight,
// renormalized over the winners present (2 winners split 50:30, 1
// takes all), rounding remainder to the first winner.
function splitPotUnits(total: bigint, winnerCount: number): bigint[] {
  const weights = [50n, 30n, 20n];
  const count = Math.max(1, Math.min(3, winnerCount));
  let weightSum = 0n;
  for (let i = 0; i < count; i++) weightSum += weights[i]!;
  const amounts: bigint[] = new Array<bigint>(count).fill(0n);
  let rest = 0n;
  for (let i = 1; i < count; i++) {
    amounts[i] = (total * weights[i]!) / weightSum;
    rest += amounts[i]!;
  }
  amounts[0] = total - rest;
  return amounts;
}

function encodeFinalizeCalldata(weekIdSec: number, addresses: string[]): string {
  const head =
    pad64(weekIdSec.toString(16)) +
    pad64("40") + // offset of the dynamic address[] argument
    pad64(addresses.length.toString(16));
  const tail = addresses
    .map((a) => pad64(a.toLowerCase().replace(/^0x/, "")))
    .join("");
  return `${POT_FINALIZE_SELECTOR}${head}${tail}`;
}

// ---------- pending (confirmed-but-unrecorded) tip persistence ----------

type PendingTip = {
  txHash: string;
  token: "ETH" | "USDC";
  amount: string;
  toAddress: string;
  recipientFid: number;
  recipientName: string;
};

const PENDING_TIP_STORAGE_KEY = "kc-pending-tip-record";

// Reads a persisted pending tip, validating every field before it is
// trusted — a corrupt or hand-edited entry is dropped, never used.
function loadStoredPendingTip(): PendingTip | null {
  try {
    const raw = localStorage.getItem(PENDING_TIP_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingTip> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(parsed.txHash)) return null;
    if (parsed.token !== "ETH" && parsed.token !== "USDC") return null;
    if (typeof parsed.amount !== "string" || !/^\d+(\.\d+)?$/.test(parsed.amount)) return null;
    if (typeof parsed.toAddress !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(parsed.toAddress)) return null;
    if (typeof parsed.recipientFid !== "number" || !Number.isInteger(parsed.recipientFid) || parsed.recipientFid <= 0) return null;
    if (typeof parsed.recipientName !== "string" || !parsed.recipientName) return null;
    return {
      txHash: parsed.txHash,
      token: parsed.token,
      amount: parsed.amount,
      toAddress: parsed.toAddress,
      recipientFid: parsed.recipientFid,
      recipientName: parsed.recipientName,
    };
  } catch {
    return null;
  }
}

// ---------- pending (confirmed-but-unrecorded) pot contribution ----------
//
// Same recovery pattern as the pending tip: a contribution that
// confirmed on Base but whose recordPotContribution call never
// landed is kept in localStorage until it is recorded or discarded,
// so closing the app can't lose it. The server's one-row-per-tx-hash
// guard makes recording it twice a no-op.

type PendingPot = {
  txHash: string;
  amount: string;
  weekId: number;
};

const PENDING_POT_STORAGE_KEY = "kc-pending-pot-record";

function loadStoredPendingPot(): PendingPot | null {
  try {
    const raw = localStorage.getItem(PENDING_POT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingPot> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(parsed.txHash)) return null;
    if (typeof parsed.amount !== "string" || !/^\d+(\.\d+)?$/.test(parsed.amount)) return null;
    if (typeof parsed.weekId !== "number" || !Number.isInteger(parsed.weekId) || parsed.weekId <= 0) return null;
    return { txHash: parsed.txHash, amount: parsed.amount, weekId: parsed.weekId };
  } catch {
    return null;
  }
}

// ---------- main app ----------

export function App() {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["board"] });

  // ----- identity -----
  const [fcUser, setFcUser] = useState<FarcasterUser | null>(null);
  const [detecting, setDetecting] = useState(true);
  useEffect(() => {
    let live = true;
    detectFarcasterUser()
      .then((user) => {
        if (live) {
          setFcUser(user);
          setDetecting(false);
        }
      })
      .catch(() => {
        if (live) setDetecting(false);
      });
    return () => {
      live = false;
    };
  }, []);

  // Giving requires a Quick Auth token the server verifies — there is
  // no other identity in production. Outside a Farcaster client no
  // token can be issued, so buildAuth returns null and writes stop
  // with an explanation; the board itself stays public and readable.
  async function buildAuth(): Promise<AuthPayload | null> {
    const token = await getQuickAuthToken();
    return token ? { token } : null;
  }

  // ----- board -----
  // The board is public, but the read carries the viewer's Quick
  // Auth token once they're signed in: the server includes the
  // member-suggested categories (categorySuggestions) only when
  // that token verifies as the app owner. The query key carries
  // the fid so the board refetches with auth as soon as the
  // signed-in user is detected.
  const board = useQuery({
    queryKey: ["board", fcUser?.fid ?? null],
    queryFn: async () => {
      if (fcUser) {
        const auth = await buildAuth();
        if (auth) return api.getBoard({ auth });
      }
      return api.getBoard({});
    },
  });

  // ----- "get notified" prompt -----
  // Shown only inside a Farcaster client (fcUser present): adding the
  // app is what makes the client send a notification token to the
  // webhook, which is how a member gets notified when someone thanks
  // them. It hides for good once the app is added (the host reports
  // client.added, or the prompt just succeeded) or once dismissed —
  // the dismissal is remembered in localStorage so it never nags.
  const [notifDismissed, setNotifDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("kc-notif-prompt-dismissed") === "1";
    } catch {
      return false;
    }
  });
  const [appAdded, setAppAdded] = useState(false);
  const showNotifPrompt =
    fcUser !== null && fcUser.added !== true && !appAdded && !notifDismissed;

  function dismissNotifPrompt() {
    setNotifDismissed(true);
    try {
      localStorage.setItem("kc-notif-prompt-dismissed", "1");
    } catch {
      // private mode etc. — the in-session state still hides it
    }
  }

  async function handleAddApp() {
    const ok = await addMiniApp();
    if (ok) {
      setAppAdded(true);
      showToast("Added — you'll get a notification when someone thanks you.");
    } else {
      showToast("That add didn't go through — you can add the app from the Farcaster menu instead.");
    }
  }

  // ----- my board row -----
  const standings = useMemo(() => board.data?.standings ?? [], [board.data]);
  const myPerson: Person | null = useMemo(() => {
    if (!fcUser) return null;
    return standings.find((p) => p.fid === fcUser.fid) ?? null;
  }, [standings, fcUser]);

  const myScore = myPerson?.score ?? 1000;
  const myTier = tierFor(myScore);

  function isMyCredit(credit: Credit): "gave" | "got" | null {
    if (!fcUser) return null;
    if (credit.giverFid === fcUser.fid) return "gave";
    if (credit.recipientFid === fcUser.fid) return "got";
    return null;
  }

  function scoreOfRecipient(credit: Credit): number | null {
    const person = standings.find((p) => p.fid === credit.recipientFid);
    return person?.score ?? null;
  }

  // ----- bottom tabs -----
  // Four tabs over one mounted page: inactive panels are hidden with
  // display:none, never unmounted, so switching tabs never reloads the
  // board and never loses give-form state (recipient, category, note,
  // wallet connection, pending-tip recovery).
  const [activeTab, setActiveTab] = useState<"give" | "feed" | "pot" | "standings">("give");
  function switchTab(tab: "give" | "feed" | "pot" | "standings") {
    setActiveTab(tab);
    window.scrollTo({ top: 0 });
  }

  // ----- toast -----
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function showToast(msg: string) {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2600);
  }

  // ----- give-a-credit form -----
  const [whoQuery, setWhoQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [recipient, setRecipient] = useState<SearchUser | null>(null);
  // Reason chips are multi-select: tapping toggles a reason on or
  // off, and at least one must be picked before a credit can send.
  const [pickedCats, setPickedCats] = useState<CategoryId[]>([]);
  function toggleCat(id: CategoryId) {
    setPickedCats((current) =>
      current.includes(id) ? current.filter((c) => c !== id) : [...current, id],
    );
  }
  // The picked reasons in chip order — the order they are stored,
  // displayed, and read aloud in the notification.
  const orderedPickedCats = CATEGORIES.map((c) => c.id).filter((id) =>
    pickedCats.includes(id),
  );
  const [note, setNote] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  // ----- suggest a new reason -----
  // A compact expandable field under the reason chips: members
  // propose new categories instead of picking from a fixed list
  // forever. Suggestions go to the owner (only the owner's board
  // read ever returns the list). After a successful submit the
  // field collapses and a short thanks shows in its place.
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestText, setSuggestText] = useState("");
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const [suggestThanks, setSuggestThanks] = useState(false);
  const suggestThanksTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suggestMutation = useMutation({
    mutationFn: async (vars: { auth: AuthPayload; text: string }) =>
      withUnconfirmedRetry(() => api.suggestCategory(vars)),
    onError: (error) => {
      setSuggestError(
        error instanceof Error ? error.message : "That suggestion didn't go through — try again.",
      );
    },
    onSuccess: () => {
      setSuggestText("");
      setSuggestError(null);
      setSuggestOpen(false);
      setSuggestThanks(true);
      if (suggestThanksTimer.current) clearTimeout(suggestThanksTimer.current);
      suggestThanksTimer.current = setTimeout(() => setSuggestThanks(false), 4000);
      invalidate();
    },
  });

  async function submitSuggest(e: FormEvent) {
    e.preventDefault();
    setSuggestError(null);
    const text = suggestText.trim();
    if (text.length < 2) {
      setSuggestError("That suggestion is too short — give it a few more characters.");
      return;
    }
    if (text.length > 60) {
      setSuggestError("Keep the suggestion to 60 characters or fewer.");
      return;
    }
    const auth = await buildAuth();
    if (!auth) {
      setSuggestError(
        fcUser
          ? "Your Farcaster sign-in didn't come through — reopen the app in Farcaster and try again."
          : "Suggesting is verified with your Farcaster account — open the app inside Farcaster to suggest a reason.",
      );
      return;
    }
    suggestMutation.mutate({ auth, text });
  }
  const [lastGiven, setLastGiven] = useState<{
    creditId: number;
    fid: number;
    name: string;
    username: string | null;
    catLabel: string;
    castPhrase: string;
    note: string;
    score: number;
  } | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(whoQuery.trim()), 300);
    return () => clearTimeout(t);
  }, [whoQuery]);

  const userSearch = useQuery({
    queryKey: ["userSearch", debouncedQuery],
    queryFn: () => api.searchUsers({ query: debouncedQuery }),
    enabled: debouncedQuery.length >= 2 && !recipient,
  });

  const giveMutation = useMutation({
    mutationFn: async (vars: {
      auth: AuthPayload;
      recipientFid: number;
      categories: CategoryId[];
      note: string;
      idempotencyKey: string;
    }) => withUnconfirmedRetry(() => api.giveCredit(vars)),
    onError: (error) => {
      setFormError(error instanceof Error ? error.message : "That credit didn't go through — try again.");
    },
    onSuccess: (result) => {
      if (!recipient || orderedPickedCats.length === 0) return;
      const cats = orderedPickedCats
        .map((id) => CATEGORIES.find((c) => c.id === id))
        .filter((c): c is (typeof CATEGORIES)[number] => !!c);
      const before = standings.find((p) => p.fid === recipient.fid)?.score ?? 1000;
      setLastGiven({
        creditId: result.creditId,
        fid: recipient.fid,
        name: personName(recipient.displayName, recipient.username, recipient.fid),
        username: recipient.username,
        catLabel: cats.map((c) => c.label).join(" · "),
        castPhrase: cats[0]!.cast,
        note: note.trim(),
        score: before + 50,
      });
      showToast(
        result.duplicate
          ? "That credit was already on the board — no double-count."
          : `Kindness credit sent to ${personName(recipient.displayName, recipient.username, recipient.fid)} — +50 Social Credit`,
      );
      setRecipient(null);
      setWhoQuery("");
      setPickedCats([]);
      setNote("");
      setFormError(null);
      invalidate();
    },
  });

  async function submitGive(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    if (!recipient) {
      setFormError("Who did the kind thing? Search for their Farcaster account and pick them from the results.");
      return;
    }
    if (fcUser && recipient.fid === fcUser.fid) {
      setFormError("Nice try — you can't thank yourself. That's the one rule.");
      return;
    }
    if (orderedPickedCats.length === 0) {
      setFormError("Tap what they did — helped out, on time, a great intro…");
      return;
    }
    const auth = await buildAuth();
    if (!auth) {
      setFormError(
        fcUser
          ? "Your Farcaster sign-in didn't come through — reopen the app in Farcaster and try again."
          : "Giving is verified with your Farcaster account — open the app inside Farcaster to give a credit.",
      );
      return;
    }
    giveMutation.mutate({
      auth,
      recipientFid: recipient.fid,
      categories: orderedPickedCats,
      note: note.trim(),
      idempotencyKey:
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `kc-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
    });
  }

  // ----- casting -----
  function castTextFor(credit: Credit): string {
    const cat = CATEGORIES.find((c) => c.id === credit.category);
    const phrase = cat?.cast ?? "";
    const toName = personName(credit.recipientDisplayName, credit.recipientUsername, credit.recipientFid);
    const toHandle = credit.recipientUsername ? `@${credit.recipientUsername}` : toName;
    const score = scoreOfRecipient(credit);
    const mine = isMyCredit(credit);
    if (mine === "gave") {
      return (
        `Just gave a kindness credit to ${toHandle} ${phrase} ♥ +50 Social Credit` +
        (credit.note ? `\n“${credit.note}”` : "") +
        (score !== null ? `\nTheir score is now ${score} (${tierLabelAt(score)}).` : "") +
        `\n\nNS Kindness Credits — it only goes up, it's only for nice things.`
      );
    }
    const fromName = personName(credit.giverDisplayName, credit.giverUsername, credit.giverFid);
    return (
      `Got thanked ♥ ${fromName} gave me a kindness credit ${phrase} on NS Kindness Credits` +
      (credit.note ? ` — “${credit.note}”` : "") +
      `\nMy Social Credit Score™ is now ${myScore} — ${myTier.label}.` +
      `\n\nThe score that only goes up.`
    );
  }

  async function castLastGiven() {
    if (!lastGiven) return;
    const toHandle = lastGiven.username ? `@${lastGiven.username}` : lastGiven.name;
    const text =
      `Just gave a kindness credit to ${toHandle} ${lastGiven.castPhrase} ♥ +50 Social Credit` +
      (lastGiven.note ? `\n“${lastGiven.note}”` : "") +
      `\nTheir score is now ${lastGiven.score} (${tierLabelAt(lastGiven.score)}).` +
      `\n\nNS Kindness Credits — it only goes up, it's only for nice things.`;
    await composeCast(text);
    showToast("Opening the Farcaster composer…");
  }

  // ----- on-chain tip (own state — sending a credit never resets it) -----
  const [tipOpen, setTipOpen] = useState(false);
  const [walletAccount, setWalletAccount] = useState<string | null>(null);
  // Automatic wallet connect inside a Farcaster client (see the
  // auto-connect effect further down): the host already knows the
  // user's wallet, so the account is requested on its own the first
  // time a wallet section opens. walletAutoFailed flips the wallet
  // sections back to their manual Connect button when that automatic
  // request fails or is declined — it is never retried on its own.
  const [walletAutoFailed, setWalletAutoFailed] = useState(false);
  const autoConnectTriedRef = useRef(false);
  const [tipToken, setTipToken] = useState<"ETH" | "USDC">("USDC");
  const [tipPreset, setTipPreset] = useState("5");
  const [tipCustom, setTipCustom] = useState("");
  const [tipAddress, setTipAddress] = useState("");
  const [tipStatus, setTipStatus] = useState<{ msg: ReactNode; isErr: boolean } | null>(null);
  const [tipSending, setTipSending] = useState(false);
  // True once the wallet's send request has gone ~30s unanswered: the
  // status line switches to the "still waiting" message and a Cancel
  // button appears. Cancelling only resets the visible sending state —
  // the request stays alive in the background (see sendTip).
  const [tipSlow, setTipSlow] = useState(false);
  // The connected wallet's Base balances, read as soon as it connects
  // and re-read before every send.
  const [walletBalances, setWalletBalances] = useState<WalletBalances | null>(null);
  const [balancesLoading, setBalancesLoading] = useState(false);
  const [balancesError, setBalancesError] = useState(false);
  const slowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendAttemptRef = useRef(0);
  const cancelledAttemptsRef = useRef<Set<number>>(new Set());
  // A tip that confirmed on-chain but hasn't been recorded as a
  // credit yet. This used to live only in component state, so
  // closing or reloading the app after the wallet confirmed lost the
  // unrecorded tip forever (two real tips were lost exactly this way
  // on Dec 14, 2026). It is now persisted in localStorage: reopening
  // the app restores it and offers "Record the tip credit" until it
  // is recorded or explicitly discarded. The server's unique tx-hash
  // guard still makes recording the same transaction twice a no-op.
  const [pendingRecord, setPendingRecord] = useState<PendingTip | null>(() =>
    loadStoredPendingTip(),
  );
  const [recording, setRecording] = useState(false);

  // Keep the stored copy in lock-step with the state: set on
  // confirmation, cleared on successful record or discard.
  useEffect(() => {
    try {
      if (pendingRecord) {
        localStorage.setItem(PENDING_TIP_STORAGE_KEY, JSON.stringify(pendingRecord));
      } else {
        localStorage.removeItem(PENDING_TIP_STORAGE_KEY);
      }
    } catch {
      // private mode etc. — the in-session state still works
    }
  }, [pendingRecord]);

  // ----- recipient's verified Farcaster wallets (tip address auto-fill) -----
  // The server resolves the picked person's verified Ethereum addresses
  // from their Farcaster account; the tip address pre-fills with the
  // first one. The giver can pick another verified address from the
  // list or replace the field with a pasted address — a hand-typed
  // address is never overwritten by the auto-fill.
  const [tipAddrExpanded, setTipAddrExpanded] = useState(false);
  const [tipAddrTouched, setTipAddrTouched] = useState(false);
  const recipientWallets = useQuery({
    queryKey: ["recipientWallets", recipient?.fid ?? 0],
    queryFn: () => api.getRecipientWallets({ fid: recipient!.fid }),
    enabled: recipient !== null,
  });
  const verifiedAddrs = useMemo(
    () => recipientWallets.data?.addresses ?? [],
    [recipientWallets.data],
  );
  const tipAddrTrimmed = tipAddress.trim();
  const tipAddrIsVerified =
    tipAddrTrimmed !== "" &&
    verifiedAddrs.some((a) => a.toLowerCase() === tipAddrTrimmed.toLowerCase());

  const lastWalletFid = useRef<number | null>(null);
  useEffect(() => {
    if (!recipient) {
      lastWalletFid.current = null;
      return;
    }
    if (lastWalletFid.current !== recipient.fid) {
      // A different person was picked: reset the tip address so it can
      // only ever hold this person's wallet (or a fresh paste).
      lastWalletFid.current = recipient.fid;
      setTipAddrTouched(false);
      setTipAddrExpanded(false);
      setTipAddress("");
    }
    if (!tipAddrTouched && verifiedAddrs.length > 0) {
      setTipAddress((current) =>
        verifiedAddrs.some((a) => a.toLowerCase() === current.trim().toLowerCase())
          ? current
          : verifiedAddrs[0]!,
      );
    }
  }, [recipient, verifiedAddrs, tipAddrTouched]);

  const tipPresets = tipToken === "USDC" ? ["1", "5", "10"] : ["0.001", "0.005", "0.01"];
  const activePreset = tipPresets.includes(tipPreset) ? tipPreset : tipPresets[1]!;
  const tipAmount = tipCustom.trim() || activePreset;

  function sayTip(msg: ReactNode, isErr = false) {
    setTipStatus({ msg, isErr });
  }

  // Reads (or re-reads) the connected wallet's Base balances into
  // state. Returns the fresh balances, or the last known ones when the
  // read fails — a failed read never blocks a tip on its own.
  async function refreshBalances(
    provider?: EthProvider,
    account?: string,
  ): Promise<WalletBalances | null> {
    const acct = account ?? walletAccount;
    if (!acct) return null;
    const p = provider ?? (await getEthereumProvider());
    if (!p) return null;
    setBalancesLoading(true);
    try {
      const balances = await fetchWalletBalances(p, acct);
      setWalletBalances(balances);
      setBalancesError(false);
      return balances;
    } catch {
      setBalancesError(true);
      return walletBalances;
    } finally {
      setBalancesLoading(false);
    }
  }

  async function connectWallet(): Promise<{ provider: EthProvider; account: string } | null> {
    const provider = await getEthereumProvider();
    if (!provider) {
      sayTip(
        "No wallet found. Open this app inside Farcaster to tip from your Farcaster wallet, or open it in a browser with a wallet like MetaMask, Coinbase Wallet, or Rabby.",
        true,
      );
      return null;
    }
    try {
      const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
      const account = accounts?.[0];
      if (!account) {
        sayTip("Your wallet didn't share an account, so no tip can be sent.", true);
        return null;
      }
      setWalletAccount(account);
      void refreshBalances(provider, account);
      return { provider, account };
    } catch (e) {
      const walletMsg = walletErrorMessage(e);
      sayTip(
        walletMsg
          ? `Wallet connection didn't go through — ${walletMsg}`
          : "Wallet connection was declined — nothing was sent.",
        true,
      );
      return null;
    }
  }

  async function recordPendingTip(pending: NonNullable<typeof pendingRecord>) {
    setRecording(true);
    try {
      const auth = await buildAuth();
      if (!auth) {
        sayTip(
          <>
            The tip confirmed on Base, but there's no verified Farcaster sign-in to record the
            credit under. Open the app inside Farcaster, then tap “Record the tip credit”.{" "}
            <a
              href={`https://basescan.org/tx/${pending.txHash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-bold"
            >
              View on Basescan
            </a>
          </>,
          true,
        );
        return;
      }
      const result = await withUnconfirmedRetry(() =>
        api.recordTip({
          auth,
          recipientFid: pending.recipientFid,
          txHash: pending.txHash,
          token: pending.token,
          amount: pending.amount,
          toAddress: pending.toAddress,
        }),
      );
      setPendingRecord(null);
      sayTip(
        <>
          Confirmed on Base — the tip counts. {pending.recipientName} just got +50 Social Credit.{" "}
          <a
            href={`https://basescan.org/tx/${pending.txHash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-bold"
          >
            View on Basescan
          </a>
          {result.duplicate ? " (This transaction was already recorded — no double-count.)" : ""}
        </>,
      );
      invalidate();
    } catch (error) {
      sayTip(
        <>
          The tip confirmed on Base, but recording the credit failed:{" "}
          {error instanceof Error ? error.message : "unknown error"}. The money moved — tap “Record
          the tip credit” to finish counting it; the same transaction can't be counted twice.
        </>,
        true,
      );
    } finally {
      setRecording(false);
    }
  }

  // A pending tip restored from localStorage (the app was closed or
  // reloaded after the wallet confirmed): open the tip section and
  // say so once, so the "Record the tip credit" action is right
  // there. Runs once per mount; a pending tip created this session
  // already shows its own status messages.
  const pendingRestoredRef = useRef(false);
  useEffect(() => {
    if (pendingRestoredRef.current) return;
    pendingRestoredRef.current = true;
    if (pendingRecord) {
      setTipOpen(true);
      sayTip(
        <>
          Welcome back — a tip of {pendingRecord.amount} {pendingRecord.token} to{" "}
          {pendingRecord.recipientName} confirmed on Base but was never recorded as a credit.
          Tap “Record the tip credit” below to count it, or discard it if you don't want it on
          the board.{" "}
          <a
            href={`https://basescan.org/tx/${pendingRecord.txHash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-bold"
          >
            View on Basescan
          </a>
        </>,
      );
    }
    // Only the mount-time restore matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Opening the tip section with a wallet already connected reads
  // its balances, so they're on screen before the first send attempt.
  useEffect(() => {
    if (tipOpen && walletAccount && !walletBalances && !balancesLoading) {
      void refreshBalances();
    }
    // refreshBalances/walletBalances are intentionally not deps: this
    // fires on open/connect transitions only, not on every balance read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tipOpen, walletAccount]);

  // Cancel on the slow-wait message: resets the visible sending state
  // so the form is usable again, but deliberately does NOT abandon the
  // wallet request — sendTip keeps listening, and if the hash arrives
  // later it continues the confirm-and-record flow on its own.
  function cancelTipWait() {
    cancelledAttemptsRef.current.add(sendAttemptRef.current);
    if (slowTimerRef.current) {
      clearTimeout(slowTimerRef.current);
      slowTimerRef.current = null;
    }
    setTipSlow(false);
    setTipSending(false);
    sayTip(
      "Stopped waiting on screen — but your wallet may still complete this tip. If it does, the credit records itself here automatically; check your wallet before trying again so you don't send twice.",
    );
  }

  function discardPendingTip() {
    setPendingRecord(null);
    sayTip(
      "Discarded — that tip won't be recorded as a credit. The on-chain transfer itself already happened and can't be undone from here.",
    );
  }

  // ----- Weekly Kindness Pot escrow (contribute + finalize) -----
  // All of this renders only in escrow mode (contract address set +
  // on/after the escrow start the server reports). The flows
  // reuse the tip flow's wallet plumbing — the same balances-up-front
  // pre-checks, the same 30-second slow-wait with cancel, and the
  // wallet's own error messages — with their own state, so the tip
  // flow is never disturbed.
  const [potPreset, setPotPreset] = useState("1");
  const [potCustom, setPotCustom] = useState("");
  const potPresets = ["1", "2", "5"];
  const activePotPreset = potPresets.includes(potPreset) ? potPreset : "1";
  const potAmount = potCustom.trim() || activePotPreset;
  const [potStatus, setPotStatus] = useState<{ msg: ReactNode; isErr: boolean } | null>(null);
  const [potBusy, setPotBusy] = useState(false);
  const [potSlow, setPotSlow] = useState(false);
  const [potRecording, setPotRecording] = useState(false);
  const [pendingPot, setPendingPot] = useState<PendingPot | null>(() => loadStoredPendingPot());
  const [finStatus, setFinStatus] = useState<{ msg: ReactNode; isErr: boolean } | null>(null);
  const [finBusy, setFinBusy] = useState(false);
  const [finSlow, setFinSlow] = useState(false);
  const [finPlan, setFinPlan] = useState<{
    weekId: number;
    weekLabel: string;
    total: string;
    winners: { fid: number; name: string; username: string | null; address: string; amount: string }[];
  } | null>(null);
  const potAttemptRef = useRef(0);
  const potCancelledRef = useRef<Set<number>>(new Set());
  const potSlowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  function sayPot(msg: ReactNode, isErr = false) {
    setPotStatus({ msg, isErr });
  }
  function sayFin(msg: ReactNode, isErr = false) {
    setFinStatus({ msg, isErr });
  }

  // ----- Pot contract deployment (owner only, one-time) -----
  // Ben's pot wallet lives only inside his Farcaster wallet, so
  // the KindnessPot contract is deployed from inside the app: the
  // setup panel on the pot card (rendered only for fid 3354673
  // while no contract address exists) sends the creation bytecode
  // as a no-"to" transaction from the connected wallet, waits for
  // the receipt's contractAddress, and records it through
  // setPotContractAddress (the server re-verifies the receipt on
  // Base before storing). The receipt watch asks BOTH the wallet
  // provider and the public Base RPC: the Farcaster wallet's
  // provider has handed back success receipts with no
  // contractAddress, which must never read as a failed deployment
  // (three good deployments went unrecorded that way). The panel
  // also carries a recovery field — paste an existing deployment's
  // transaction hash and the app records that deployment from its
  // public-RPC receipt instead. The panel is NOT gated on the
  // escrow start — the contract has to exist before
  // contributions can open — but deploying changes nothing else:
  // contribute and finalize still wait for an address AND the gate.
  const [deployStatus, setDeployStatus] = useState<{ msg: ReactNode; isErr: boolean } | null>(null);
  const [deployBusy, setDeployBusy] = useState(false);
  const [deploySlow, setDeploySlow] = useState(false);
  const [deployedPotAddress, setDeployedPotAddress] = useState<string | null>(null);
  // Recovery path: the hash of a deployment that already happened
  // (e.g. one whose receipt the wallet provider never completed),
  // recorded from its public-RPC receipt instead of a fresh deploy.
  const [deployHashInput, setDeployHashInput] = useState("");
  const [recordBusy, setRecordBusy] = useState(false);

  function sayDeploy(msg: ReactNode, isErr = false) {
    setDeployStatus({ msg, isErr });
  }

  function cancelDeployWait() {
    potCancelledRef.current.add(potAttemptRef.current);
    if (potSlowTimerRef.current) {
      clearTimeout(potSlowTimerRef.current);
      potSlowTimerRef.current = null;
    }
    setDeploySlow(false);
    setDeployBusy(false);
    sayDeploy(
      "Stopped waiting on screen — but your wallet may still complete this deployment. If it does, the contract exists on Base; check your wallet before trying again so you don't deploy a second one.",
    );
  }

  async function deployPotContract() {
    setDeployBusy(true);
    setDeployStatus(null);
    try {
      let provider: EthProvider;
      let account: string;
      if (walletAccount) {
        const p = await getEthereumProvider();
        if (!p)
          throw new Error(
            "No wallet found. Open this app inside Farcaster to use your Farcaster wallet, or open it in a browser with a wallet like MetaMask, Coinbase Wallet, or Rabby.",
          );
        provider = p;
        account = walletAccount;
      } else {
        const connected = await connectPotWallet(sayDeploy);
        if (!connected) {
          setDeployBusy(false);
          return;
        }
        provider = connected.provider;
        account = connected.account;
      }
      await ensureBase(provider);
      // The guard that matters: the contract's owner is permanently
      // the wallet that deploys it, and only the owner can finalize
      // weeks. Deploying from any wallet but Ben's pot wallet would
      // strand the pot forever — so a different connected account
      // stops here, before anything is sent.
      if (account.toLowerCase() !== KINDNESS_POT_OWNER_ADDRESS.toLowerCase()) {
        sayDeploy(
          `This wallet is ${account} — the pot contract must be deployed from ${KINDNESS_POT_OWNER_ADDRESS}. The contract's owner is set forever at deployment and only the owner can finalize weeks, so nothing was sent. Connect the 0x222f…3969 wallet and try again.`,
          true,
        );
        setDeployBusy(false);
        return;
      }
      sayDeploy(
        "Opening your wallet — confirm the deployment there. Nothing is created until you approve it.",
      );
      // A contract deployment is a transaction with no "to": the
      // data IS the creation bytecode, and the receipt names the
      // new contract's address.
      const hash = await runPotTx(
        provider,
        { from: account, data: KINDNESS_POT_BYTECODE },
        sayDeploy,
        setDeploySlow,
      );
      sayDeploy(
        <>
          Deployment submitted — waiting for Base to confirm and reveal the contract
          address.{" "}
          <a
            href={`https://basescan.org/tx/${hash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-bold"
          >
            Track it on Basescan
          </a>
        </>,
      );
      // Poll for the receipt until it names the deployed contract.
      // Every try asks BOTH the wallet provider and the public Base
      // RPC (baseRpcCall): the Farcaster wallet's provider has
      // returned receipts with a success status but no
      // contractAddress, so a receipt settles the outcome only when
      // it carries the address (a win) or a 0x0 status from either
      // source (a real failure). A 0x1 receipt WITHOUT the address
      // is not a failure and never ends the watch — polling
      // continues and the other source's copy gets its chance.
      let contractAddress: string | null = null;
      let deployFailed = false;
      for (let tries = 0; tries < 40; tries++) {
        type DeployReceipt = {
          status?: string;
          contractAddress?: string | null;
        } | null;
        const receipts: DeployReceipt[] = [];
        try {
          receipts.push(
            (await provider.request({
              method: "eth_getTransactionReceipt",
              params: [hash],
            })) as DeployReceipt,
          );
        } catch {
          // this source didn't answer — the other may
        }
        try {
          receipts.push(
            (await baseRpcCall("eth_getTransactionReceipt", [hash])) as DeployReceipt,
          );
        } catch {
          // this source didn't answer — the other may
        }
        const won = receipts.find(
          (r) =>
            r !== null &&
            r.status === "0x1" &&
            typeof r.contractAddress === "string" &&
            r.contractAddress,
        );
        if (won) {
          contractAddress = won.contractAddress as string;
          break;
        }
        if (receipts.some((r) => r !== null && r.status === "0x0")) {
          deployFailed = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
      if (deployFailed) {
        sayDeploy(
          "That deployment transaction failed on Base, so no contract was created and nothing was saved.",
          true,
        );
        setDeployBusy(false);
        return;
      }
      if (!contractAddress) {
        sayDeploy(
          <>
            Still waiting for confirmation on Base — the deployment was submitted but
            hasn't confirmed yet. Check it on{" "}
            <a
              href={`https://basescan.org/tx/${hash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-bold"
            >
              Basescan
            </a>{" "}
            before trying again, so you don't deploy a second contract.
          </>,
          true,
        );
        setDeployBusy(false);
        return;
      }
      // The contract exists; record it so the app knows where the
      // pot lives. The server re-verifies the deployment receipt
      // before storing — and a recording failure never pretends the
      // deployment didn't happen.
      setDeployedPotAddress(contractAddress);
      try {
        const auth = await buildAuth();
        if (!auth) throw new Error("no verified Farcaster sign-in in this view");
        await api.setPotContractAddress({ auth, address: contractAddress, txHash: hash });
        sayDeploy(
          <>
            Pot contract live: {contractAddress}. Contributions are open — the
            pot card now shows the on-chain pot.{" "}
            <a
              href={`https://basescan.org/address/${contractAddress}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-bold"
            >
              View on Basescan
            </a>
          </>,
        );
        invalidate();
      } catch (error) {
        sayDeploy(
          <>
            The contract deployed on Base at {contractAddress}, but recording it in the
            app failed: {error instanceof Error ? error.message : "unknown error"}. The
            contract is live — keep this address and don't deploy again; a second
            deployment would create a second contract.
          </>,
          true,
        );
      }
    } catch (e) {
      const walletMsg = walletErrorMessage(e);
      sayDeploy(
        walletMsg
          ? `The deployment didn't go through — ${walletMsg}`
          : "The deployment didn't go through — your wallet declined it or the network hiccuped. No contract was created.",
        true,
      );
    } finally {
      setDeployBusy(false);
      setDeploySlow(false);
    }
  }

  // Recovery: record a deployment that already happened on Base
  // but was never recorded in the app (the panel kept showing the
  // setup step, inviting a pointless second deployment). The
  // receipt is read from the public Base RPC — deliberately NOT
  // the wallet provider, whose receipt handling is what failed —
  // and the address it names goes through the exact same
  // setPotContractAddress call the deploy flow makes; the server
  // re-verifies the receipt before storing anything.
  async function recordExistingDeployment() {
    const txHash = deployHashInput.trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      sayDeploy(
        "That doesn't look like a transaction hash — paste the full 0x… hash of the deployment transaction.",
        true,
      );
      return;
    }
    setRecordBusy(true);
    try {
      const receipt = (await baseRpcCall("eth_getTransactionReceipt", [txHash])) as {
        status?: string;
        contractAddress?: string | null;
      } | null;
      if (!receipt) {
        sayDeploy(
          "Base doesn't have a receipt for that transaction yet — it may still be confirming. Give it a moment and try again.",
          true,
        );
        return;
      }
      if (receipt.status === "0x0") {
        sayDeploy(
          "That transaction failed on Base, so it created no contract — nothing was recorded.",
          true,
        );
        return;
      }
      const contractAddress =
        typeof receipt.contractAddress === "string" && receipt.contractAddress
          ? receipt.contractAddress
          : null;
      if (!contractAddress) {
        sayDeploy(
          "That transaction's receipt names no contract — it doesn't look like a contract deployment, so nothing was recorded.",
          true,
        );
        return;
      }
      setDeployedPotAddress(contractAddress);
      const auth = await buildAuth();
      if (!auth) throw new Error("no verified Farcaster sign-in in this view");
      await api.setPotContractAddress({ auth, address: contractAddress, txHash });
      sayDeploy(
        <>
          Pot contract live: {contractAddress}. Contributions are open — the
          pot card now shows the on-chain pot.{" "}
          <a
            href={`https://basescan.org/address/${contractAddress}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-bold"
          >
            View on Basescan
          </a>
        </>,
      );
      invalidate();
    } catch (error) {
      sayDeploy(
        `Recording that deployment didn't go through: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
        true,
      );
    } finally {
      setRecordBusy(false);
    }
  }

  useEffect(() => {
    try {
      if (pendingPot) {
        localStorage.setItem(PENDING_POT_STORAGE_KEY, JSON.stringify(pendingPot));
      } else {
        localStorage.removeItem(PENDING_POT_STORAGE_KEY);
      }
    } catch {
      // private mode etc. — the in-session state still works
    }
  }, [pendingPot]);

  // A pending contribution restored from localStorage: say so once,
  // so the "Record the contribution" button in the pot card is
  // expected rather than a surprise.
  const pendingPotRestoredRef = useRef(false);
  useEffect(() => {
    if (pendingPotRestoredRef.current) return;
    pendingPotRestoredRef.current = true;
    if (pendingPot) {
      sayPot(
        <>
          Welcome back — a contribution of {pendingPot.amount} USDC confirmed on Base but was
          never recorded. Tap “Record the contribution” below to list it on the pot, or discard
          it.{" "}
          <a
            href={`https://basescan.org/tx/${pendingPot.txHash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-bold"
          >
            View on Basescan
          </a>
        </>,
      );
    }
    // Only the mount-time restore matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Connects a wallet for a pot flow, reporting through that flow's
  // own status line. Shares the tip flow's connected-account state —
  // it is the same wallet either way.
  async function connectPotWallet(
    say: (msg: ReactNode, isErr?: boolean) => void,
  ): Promise<{ provider: EthProvider; account: string } | null> {
    const provider = await getEthereumProvider();
    if (!provider) {
      say(
        "No wallet found. Open this app inside Farcaster to use your Farcaster wallet, or open it in a browser with a wallet like MetaMask, Coinbase Wallet, or Rabby.",
        true,
      );
      return null;
    }
    try {
      const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
      const account = accounts?.[0];
      if (!account) {
        say("Your wallet didn't share an account, so nothing can be sent.", true);
        return null;
      }
      setWalletAccount(account);
      void refreshBalances(provider, account);
      return { provider, account };
    } catch (e) {
      const walletMsg = walletErrorMessage(e);
      say(
        walletMsg
          ? `Wallet connection didn't go through — ${walletMsg}`
          : "Wallet connection was declined — nothing was sent.",
        true,
      );
      return null;
    }
  }

  // The automatic counterpart to connectWallet / connectPotWallet:
  // same provider, same account state, same balance read — but
  // silent. Inside a Farcaster client the host already knows the
  // user's wallet, so the account can be requested without a tap.
  // A failure posts nothing to any status line; it only sets
  // walletAutoFailed, which brings the manual Connect button back
  // in the wallet sections as the retry.
  async function autoConnectWallet(): Promise<void> {
    try {
      const provider = await getEthereumProvider();
      if (!provider) {
        setWalletAutoFailed(true);
        return;
      }
      const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
      const account = accounts?.[0];
      if (!account) {
        setWalletAutoFailed(true);
        return;
      }
      setWalletAccount(account);
      void refreshBalances(provider, account);
    } catch {
      setWalletAutoFailed(true);
    }
  }

  // First time a wallet-dependent section opens inside a Farcaster
  // client with no account connected — the tip form opening, or the
  // Pot tab (contribute + owner panels) becoming active — request
  // the account automatically, once. The tried-ref is the
  // once-only guard: a failed or declined request never loops; it
  // flips walletAutoFailed and the manual button takes over.
  // Outside a Farcaster client (fcUser null) nothing fires and the
  // manual button stays exactly as it was.
  const walletSectionOpen = tipOpen || activeTab === "pot";
  useEffect(() => {
    if (!fcUser) return;
    if (walletAccount) return;
    if (!walletSectionOpen) return;
    if (autoConnectTriedRef.current) return;
    autoConnectTriedRef.current = true;
    void autoConnectWallet();
    // autoConnectWallet is intentionally not a dep: the tried-ref
    // is the guard, not the effect's dependency list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fcUser, walletAccount, walletSectionOpen]);

  // The connect control shared by the three wallet sections (tip
  // form, contribute panel, pot-contract setup panel). Connected:
  // the "Wallet connected" button (a tap re-reads balances) plus
  // the short address — unchanged. Not connected inside a Farcaster
  // client: passive "Connecting wallet…" text while the automatic
  // request runs — no button to tap. Not connected anywhere else
  // (plain web, or the automatic request failed): the manual
  // Connect button, exactly as before.
  function walletConnectControl(onConnect: () => void) {
    if (!walletAccount && fcUser && !walletAutoFailed) {
      return (
        <span
          className="rounded-xl px-3.5 py-2 font-extrabold text-sm"
          style={{ color: "var(--dim)" }}
          role="status"
        >
          Connecting wallet…
        </span>
      );
    }
    return (
      <>
        <button
          type="button"
          onClick={() => {
            if (!walletAccount) onConnect();
            else void refreshBalances();
          }}
          className="rounded-xl px-3.5 py-2 font-extrabold text-sm"
          style={{
            background: walletAccount ? "var(--surface-alt)" : "var(--accent)",
            color: walletAccount ? "var(--text)" : "var(--on-accent)",
          }}
        >
          {walletAccount ? "Wallet connected" : "Connect wallet"}
        </button>
        {walletAccount ? (
          <span className="text-sm font-bold" style={{ color: "var(--dim)" }}>
            {shortAddr(walletAccount)}
          </span>
        ) : null}
      </>
    );
  }

  // Sends one wallet transaction for a pot flow with the tip flow's
  // no-infinite-wait contract: after ~30s unanswered, the status line
  // switches to the "still waiting" message (via `say`) and the
  // caller's Cancel button (driven by `setSlow`) appears. Cancelling
  // only resets the visible state — this request keeps listening, and
  // when the hash arrives the flow continues on its own.
  async function runPotTx(
    provider: EthProvider,
    tx: Record<string, unknown>,
    say: (msg: ReactNode, isErr?: boolean) => void,
    setSlow: (v: boolean) => void,
  ): Promise<string> {
    const attemptId = ++potAttemptRef.current;
    setSlow(false);
    const request = provider.request({
      method: "eth_sendTransaction",
      params: [tx],
    }) as Promise<string>;
    potSlowTimerRef.current = setTimeout(() => {
      if (potAttemptRef.current !== attemptId) return;
      if (potCancelledRef.current.has(attemptId)) return;
      setSlow(true);
      say(
        "Still waiting — your wallet hasn't answered. Check it for a pending confirmation (it can be hiding behind this window). You can keep waiting or cancel.",
      );
    }, 30000);
    try {
      const hash = await request;
      if (potSlowTimerRef.current) {
        clearTimeout(potSlowTimerRef.current);
        potSlowTimerRef.current = null;
      }
      const wasCancelled = potCancelledRef.current.has(attemptId);
      potCancelledRef.current.delete(attemptId);
      setSlow(false);
      if (wasCancelled) say("Your wallet answered after all — confirming on Base now.");
      return hash;
    } catch (e) {
      if (potSlowTimerRef.current) {
        clearTimeout(potSlowTimerRef.current);
        potSlowTimerRef.current = null;
      }
      setSlow(false);
      throw e;
    }
  }

  function cancelPotWait() {
    potCancelledRef.current.add(potAttemptRef.current);
    if (potSlowTimerRef.current) {
      clearTimeout(potSlowTimerRef.current);
      potSlowTimerRef.current = null;
    }
    setPotSlow(false);
    setPotBusy(false);
    sayPot(
      "Stopped waiting on screen — but your wallet may still complete this. If it does, the contribution records itself here automatically; check your wallet before trying again so you don't send twice.",
    );
  }

  function cancelFinWait() {
    potCancelledRef.current.add(potAttemptRef.current);
    if (potSlowTimerRef.current) {
      clearTimeout(potSlowTimerRef.current);
      potSlowTimerRef.current = null;
    }
    setFinSlow(false);
    setFinBusy(false);
    sayFin(
      "Stopped waiting on screen — but your wallet may still complete this. Check Basescan before trying again so the week isn't paid twice.",
    );
  }

  async function recordPendingPot(pending: PendingPot) {
    setPotRecording(true);
    try {
      const auth = await buildAuth();
      if (!auth) {
        sayPot(
          <>
            The contribution confirmed on Base, but there's no verified Farcaster sign-in to
            record it under. Open the app inside Farcaster, then tap “Record the contribution”.{" "}
            <a
              href={`https://basescan.org/tx/${pending.txHash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-bold"
            >
              View on Basescan
            </a>
          </>,
          true,
        );
        return;
      }
      const result = await api.recordPotContribution({
        auth,
        txHash: pending.txHash,
        amount: pending.amount,
        weekId: pending.weekId,
      });
      setPendingPot(null);
      sayPot(
        <>
          Confirmed on Base — your {pending.amount} USDC is in the pot.{" "}
          <a
            href={`https://basescan.org/tx/${pending.txHash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-bold"
          >
            View on Basescan
          </a>
          {result.duplicate ? " (This transaction was already recorded — no double-count.)" : ""}
        </>,
      );
      invalidate();
      void queryClient.invalidateQueries({ queryKey: ["potBalance"] });
    } catch (error) {
      sayPot(
        <>
          The contribution confirmed on Base, but recording it failed:{" "}
          {error instanceof Error ? error.message : "unknown error"}. The money is in the pot —
          tap “Record the contribution” to finish listing it; the same transaction can't be
          recorded twice.
        </>,
        true,
      );
    } finally {
      setPotRecording(false);
    }
  }

  function discardPendingPot() {
    setPendingPot(null);
    sayPot(
      "Discarded — that contribution won't be listed on the pot. The on-chain transfer itself already happened and can't be undone from here.",
    );
  }

  // The winner-rollover card calls this same flow with the prize
  // amount as amountOverride — one code path, one set of wallet
  // guards and status messages, never a parallel flow.
  async function contributeToPot(amountOverride?: string) {
    if (!kindnessPot) return;
    const amount = amountOverride ?? potAmount;
    if (!/^\d+(\.\d+)?$/.test(amount) || parseFloat(amount) <= 0) {
      sayPot("Pick an amount or type a custom one first.", true);
      return;
    }
    const weekId = kindnessPot.weekId;
    setPotBusy(true);
    try {
      let provider: EthProvider;
      let account: string;
      if (walletAccount) {
        const p = await getEthereumProvider();
        if (!p)
          throw new Error(
            "No wallet found. Open this app inside Farcaster to use your Farcaster wallet, or open it in a browser with a wallet like MetaMask, Coinbase Wallet, or Rabby.",
          );
        provider = p;
        account = walletAccount;
      } else {
        const connected = await connectPotWallet(sayPot);
        if (!connected) {
          setPotBusy(false);
          return;
        }
        provider = connected.provider;
        account = connected.account;
      }
      await ensureBase(provider);
      const amountUnits = toUnits(amount, 6);
      // Balances up front, exactly like a tip: never enter the
      // wallet-waiting state for a wallet that can't pay.
      const balances = await refreshBalances(provider, account);
      if (balances) {
        if (balances.usdcRaw < amountUnits) {
          sayPot(
            `This wallet holds ${balances.usdc} USDC on Base — the contribution can't go through from it. Add USDC on Base, or connect a wallet that holds some.`,
            true,
          );
          setPotBusy(false);
          return;
        }
        if (balances.ethRaw === 0n) {
          sayPot(
            "This wallet holds no ETH on Base for gas — the contribution can't go through from it. Add a little ETH on Base, or connect a different wallet.",
            true,
          );
          setPotBusy(false);
          return;
        }
      }
      // USDC approve, then contribute: the contract pulls the USDC
      // via transferFrom, so it needs an allowance first. An existing
      // allowance that already covers the amount skips the approval.
      let allowance: bigint | null = null;
      try {
        allowance = await readUsdcAllowance(account, potContractAddress);
      } catch {
        allowance = null; // a failed read doesn't block — the wallet will say so
      }
      if (allowance !== null && allowance < amountUnits) {
        sayPot(
          "First, approve the pot contract to pull your USDC — confirm the approval in your wallet.",
        );
        const approveData =
          `${USDC_APPROVE_SELECTOR}${pad64(potContractAddress.toLowerCase().replace(/^0x/, ""))}${pad64(amountUnits.toString(16))}`;
        const approveHash = await runPotTx(
          provider,
          { from: account, to: USDC_BASE, data: approveData },
          sayPot,
          setPotSlow,
        );
        sayPot(
          <>
            Approval submitted — waiting for Base to confirm before contributing.{" "}
            <a
              href={`https://basescan.org/tx/${approveHash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-bold"
            >
              Track it on Basescan
            </a>
          </>,
        );
        const approveOutcome = await watchReceipt(provider, approveHash);
        if (approveOutcome !== "success") {
          sayPot(
            "The approval didn't confirm on Base, so the contribution wasn't sent. Nothing moved.",
            true,
          );
          setPotBusy(false);
          return;
        }
      }
      sayPot("Opening your wallet — confirm the contribution there. Nothing moves until you approve it.");
      const contributeData =
        `${POT_CONTRIBUTE_SELECTOR}${pad64(weekId.toString(16))}${pad64(amountUnits.toString(16))}`;
      const hash = await runPotTx(
        provider,
        { from: account, to: potContractAddress, data: contributeData },
        sayPot,
        setPotSlow,
      );
      sayPot(
        <>
          Contribution submitted — waiting for Base to confirm before it counts.{" "}
          <a
            href={`https://basescan.org/tx/${hash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-bold"
          >
            Track it on Basescan
          </a>
        </>,
      );
      const outcome = await watchReceipt(provider, hash);
      if (outcome === "failed") {
        sayPot("That transaction failed on Base, so the contribution doesn't count.", true);
        setPotBusy(false);
        return;
      }
      if (outcome === "timeout") {
        sayPot(
          <>
            Still waiting for confirmation on Base — the contribution was submitted but hasn't
            confirmed yet, so it hasn't counted. Check it on{" "}
            <a
              href={`https://basescan.org/tx/${hash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-bold"
            >
              Basescan
            </a>
            .
          </>,
          true,
        );
        setPotBusy(false);
        return;
      }
      const pending: PendingPot = { txHash: hash, amount, weekId };
      setPendingPot(pending);
      setPotBusy(false);
      await recordPendingPot(pending);
      void refreshBalances();
    } catch (e) {
      setPotBusy(false);
      setPotSlow(false);
      const walletMsg = walletErrorMessage(e);
      sayPot(
        walletMsg
          ? `The contribution didn't go through — ${walletMsg}`
          : "The contribution didn't go through — your wallet declined it or the network hiccuped. Nothing was recorded.",
        true,
      );
    }
  }

  // ----- finalize (owner only) -----

  // Builds the payout plan for the week that just ended: the week's
  // top 3 from the board, each winner's verified Farcaster wallet,
  // and the exact split of the contract's live balance for that
  // week. A winner with no verified wallet blocks the whole payout
  // with a plain message naming them — the contract can only pay
  // addresses.
  async function prepareFinalize() {
    const lw = kindnessPot?.lastWeek;
    if (!lw || lw.leaders.length === 0) return;
    setFinBusy(true);
    setFinStatus(null);
    setFinPlan(null);
    try {
      const winners: { fid: number; name: string; username: string | null; address: string }[] = [];
      for (const leader of lw.leaders) {
        if (leader.fid === null) {
          sayFin("One of the week's leaders has no Farcaster account on record, so they can't be paid on-chain.", true);
          setFinBusy(false);
          return;
        }
        const name = personName(leader.displayName, leader.username, leader.fid);
        const res = await api.getRecipientWallets({ fid: leader.fid });
        const address = res.addresses[0];
        if (!address) {
          sayFin(
            `${name} has no verified Farcaster wallet, so the pot can't pay them on-chain. Ask them to verify a wallet on Farcaster, then finalize the week.`,
            true,
          );
          setFinBusy(false);
          return;
        }
        winners.push({ fid: leader.fid, name, username: leader.username, address });
      }
      const total = await readPotBalance(lw.weekId, potContractAddress);
      if (total === 0n) {
        sayFin(
          "The pot contract holds 0 USDC for that week — finalizing now would pay out nothing. Contribute to that week's bucket first if it should hold the seed.",
          true,
        );
        setFinBusy(false);
        return;
      }
      const amounts = splitPotUnits(total, winners.length);
      setFinPlan({
        weekId: lw.weekId,
        weekLabel: lw.weekLabel,
        total: formatUnits(total, 6),
        winners: winners.map((w, i) => ({ ...w, amount: formatUnits(amounts[i] ?? 0n, 6) })),
      });
    } catch (e) {
      const walletMsg = walletErrorMessage(e);
      sayFin(
        walletMsg
          ? `Couldn't prepare the payout — ${walletMsg}`
          : "Couldn't prepare the payout — the on-chain read didn't answer. Try again.",
        true,
      );
    }
    setFinBusy(false);
  }

  async function sendFinalize() {
    if (!finPlan) return;
    const plan = finPlan;
    setFinBusy(true);
    try {
      let provider: EthProvider;
      let account: string;
      if (walletAccount) {
        const p = await getEthereumProvider();
        if (!p)
          throw new Error(
            "No wallet found. Open this app inside Farcaster to use your Farcaster wallet, or open it in a browser with a wallet like MetaMask, Coinbase Wallet, or Rabby.",
          );
        provider = p;
        account = walletAccount;
      } else {
        const connected = await connectPotWallet(sayFin);
        if (!connected) {
          setFinBusy(false);
          return;
        }
        provider = connected.provider;
        account = connected.account;
      }
      await ensureBase(provider);
      sayFin("Opening your wallet — confirm the payout there. Nothing moves until you approve it.");
      const data = encodeFinalizeCalldata(
        plan.weekId,
        plan.winners.map((w) => w.address),
      );
      const hash = await runPotTx(
        provider,
        { from: account, to: potContractAddress, data },
        sayFin,
        setFinSlow,
      );
      sayFin(
        <>
          Payout submitted — waiting for Base to confirm.{" "}
          <a
            href={`https://basescan.org/tx/${hash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-bold"
          >
            Track it on Basescan
          </a>
        </>,
      );
      const outcome = await watchReceipt(provider, hash);
      if (outcome === "failed") {
        sayFin(
          "That transaction failed on Base, so the week is not finalized and nothing was paid. If the connected wallet isn't the contract owner (0x222f…3969), that's the usual reason — the contract only accepts the owner's finalize.",
          true,
        );
        setFinBusy(false);
        return;
      }
      if (outcome === "timeout") {
        sayFin(
          <>
            Still waiting for confirmation on Base — the payout was submitted but hasn't
            confirmed yet. Check it on{" "}
            <a
              href={`https://basescan.org/tx/${hash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-bold"
            >
              Basescan
            </a>{" "}
            before trying again, so the week isn't paid twice.
          </>,
          true,
        );
        setFinBusy(false);
        return;
      }
      // The money has moved; record the finalization so the card can
      // show "Paid out on-chain". A recording failure is reported
      // separately — it never pretends the payout didn't happen.
      try {
        const auth = await buildAuth();
        if (!auth) throw new Error("no verified Farcaster sign-in in this view");
        await api.markPotFinalized({
          auth,
          weekId: plan.weekId,
          txHash: hash,
          winners: plan.winners.map((w) => ({
            fid: w.fid,
            address: w.address,
            amountUsdc: w.amount,
          })),
        });
        setFinPlan(null);
        sayFin(
          <>
            Paid out on-chain — {plan.total} USDC split between the week's top{" "}
            {plan.winners.length}.{" "}
            <a
              href={`https://basescan.org/tx/${hash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-bold"
            >
              View on Basescan
            </a>
          </>,
        );
        invalidate();
        void queryClient.invalidateQueries({ queryKey: ["potBalance"] });
      } catch (error) {
        sayFin(
          <>
            The payout confirmed on Base, but marking the week finalized failed:{" "}
            {error instanceof Error ? error.message : "unknown error"}. The money has moved —{" "}
            <a
              href={`https://basescan.org/tx/${hash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-bold"
            >
              view it on Basescan
            </a>
            . Don't finalize the week again; the contract won't allow it.
          </>,
          true,
        );
      }
    } catch (e) {
      const walletMsg = walletErrorMessage(e);
      sayFin(
        walletMsg
          ? `The payout didn't go through — ${walletMsg}`
          : "The payout didn't go through — your wallet declined it or the network hiccuped. Nothing was paid.",
        true,
      );
    }
    setFinBusy(false);
  }

  async function sendTip() {
    if (!recipient) {
      sayTip("Pick who you're thanking above first — the tip is recorded as a credit to them.", true);
      return;
    }
    const addr = tipAddress.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) {
      sayTip(
        "That doesn't look like a wallet address — it starts with 0x and is 42 characters long. Ask them for their Base address and paste it in.",
        true,
      );
      return;
    }
    if (fcUser && recipient.fid === fcUser.fid) {
      sayTip("Nice try — you can't tip yourself. That's the one rule.", true);
      return;
    }
    if (walletAccount && addr.toLowerCase() === walletAccount.toLowerCase()) {
      sayTip("That's your own wallet address — tipping yourself doesn't count.", true);
      return;
    }
    if (!/^\d+(\.\d+)?$/.test(tipAmount) || parseFloat(tipAmount) <= 0) {
      sayTip("Pick an amount or type a custom one first.", true);
      return;
    }
    const attemptId = ++sendAttemptRef.current;
    try {
      let provider: EthProvider;
      let account: string;
      if (walletAccount) {
        const p = await getEthereumProvider();
        if (!p)
          throw new Error(
            "No wallet found. Open this app inside Farcaster to tip from your Farcaster wallet, or open it in a browser with a wallet like MetaMask, Coinbase Wallet, or Rabby.",
          );
        provider = p;
        account = walletAccount;
      } else {
        const connected = await connectWallet();
        if (!connected) return;
        provider = connected.provider;
        account = connected.account;
      }
      if (addr.toLowerCase() === account.toLowerCase()) {
        sayTip("That's your own wallet address — tipping yourself doesn't count.", true);
        return;
      }
      await ensureBase(provider);
      // Balances up front: re-read them fresh and stop here with a
      // plain explanation when the tip can't possibly go through —
      // never enter the wallet-waiting state for an empty wallet.
      const balances = await refreshBalances(provider, account);
      if (balances) {
        if (tipToken === "USDC") {
          if (balances.usdcRaw < toUnits(tipAmount, 6)) {
            sayTip(
              `This wallet holds ${balances.usdc} USDC on Base — the tip can't go through from it. Add USDC on Base, or connect a wallet that holds some.`,
              true,
            );
            return;
          }
          if (balances.ethRaw === 0n) {
            sayTip(
              "This wallet holds no ETH on Base for gas — the tip can't go through from it. Add a little ETH on Base, or connect a different wallet.",
              true,
            );
            return;
          }
        } else {
          const amountUnits = toUnits(tipAmount, 18);
          if (balances.ethRaw < amountUnits) {
            sayTip(
              `This wallet holds ${balances.eth} ETH on Base — the tip can't go through from it. Add ETH on Base, or connect a wallet that holds some.`,
              true,
            );
            return;
          }
          if (balances.ethRaw === amountUnits) {
            sayTip(
              "This wallet holds exactly the tip amount in ETH on Base, with nothing left over for gas — the tip can't go through from it. Add a little more ETH on Base, or tip a slightly smaller amount.",
              true,
            );
            return;
          }
        }
      }
      let tx: Record<string, unknown>;
      if (tipToken === "ETH") {
        tx = { from: account, to: addr, value: `0x${toUnits(tipAmount, 18).toString(16)}` };
      } else {
        const data =
          "0xa9059cbb" +
          pad64(addr.toLowerCase().replace(/^0x/, "")) +
          pad64(toUnits(tipAmount, 6).toString(16));
        tx = { from: account, to: USDC_BASE, data };
      }
      setTipSending(true);
      setTipSlow(false);
      sayTip("Opening your wallet — confirm the tip there. Nothing moves until you approve it.");
      // No more infinite wait: if the wallet hasn't answered in ~30s,
      // the status line says so and offers a Cancel — while this
      // request keeps listening in the background either way.
      slowTimerRef.current = setTimeout(() => {
        if (sendAttemptRef.current !== attemptId) return;
        if (cancelledAttemptsRef.current.has(attemptId)) return;
        setTipSlow(true);
        sayTip(
          "Still waiting — your wallet hasn't answered. Check it for a pending confirmation (it can be hiding behind this window). You can keep waiting or cancel.",
        );
      }, 30000);
      const hash = (await provider.request({
        method: "eth_sendTransaction",
        params: [tx],
      })) as string;
      if (slowTimerRef.current) {
        clearTimeout(slowTimerRef.current);
        slowTimerRef.current = null;
      }
      const wasCancelled = cancelledAttemptsRef.current.has(attemptId);
      cancelledAttemptsRef.current.delete(attemptId);
      setTipSlow(false);
      // The wallet answered (possibly after the giver cancelled the
      // on-screen wait): pick the sending state back up and continue
      // the normal confirm-and-record flow.
      setTipSending(true);
      if (wasCancelled) {
        sayTip("Your wallet answered after all — confirming the tip on Base now.");
      }
      sayTip(
        <>
          Tip submitted — waiting for Base to confirm before it counts.{" "}
          <a
            href={`https://basescan.org/tx/${hash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-bold"
          >
            Track it on Basescan
          </a>
        </>,
      );
      const outcome = await watchReceipt(provider, hash);
      if (outcome === "failed") {
        sayTip(
          "That transaction failed on Base, so no credit was recorded and the tip doesn't count.",
          true,
        );
        setTipSending(false);
        return;
      }
      if (outcome === "timeout") {
        sayTip(
          <>
            Still waiting for confirmation on Base — the tip was submitted but hasn't confirmed
            yet, so it hasn't counted. Check it on{" "}
            <a
              href={`https://basescan.org/tx/${hash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-bold"
            >
              Basescan
            </a>
            .
          </>,
        );
        setTipSending(false);
        return;
      }
      const pending = {
        txHash: hash,
        token: tipToken,
        amount: tipAmount,
        toAddress: addr,
        recipientFid: recipient.fid,
        recipientName: personName(recipient.displayName, recipient.username, recipient.fid),
      };
      setPendingRecord(pending);
      setTipSending(false);
      await recordPendingTip(pending);
      void refreshBalances();
    } catch (e) {
      if (slowTimerRef.current) {
        clearTimeout(slowTimerRef.current);
        slowTimerRef.current = null;
      }
      setTipSlow(false);
      setTipSending(false);
      const walletMsg = walletErrorMessage(e);
      sayTip(
        walletMsg
          ? `The tip didn't go through — ${walletMsg}`
          : "The tip didn't go through — your wallet declined it or the network hiccuped. Nothing was recorded.",
        true,
      );
    }
  }

  // ----- render helpers -----
  const credits = board.data?.credits ?? [];
  const mostThanked = board.data?.mostThankedThisWeek ?? [];
  const myReceived = myPerson?.received ?? 0;
  const myGiven = myPerson?.given ?? 0;
  const myGivenWeek = myPerson?.givenThisWeek ?? 0;
  const myTipped = myPerson ? formatTipTotals(myPerson.tippedUsdc, myPerson.tippedEth) : "";
  const kindnessPaid = board.data?.kindnessPaid ?? null;
  const kindnessPaidTotals = kindnessPaid
    ? formatTipTotals(kindnessPaid.usdcTotal, kindnessPaid.ethTotal)
    : "";
  const kindnessPot = board.data?.kindnessPot ?? null;
  const potLeaders = kindnessPot?.leaders ?? [];

  // ----- Standings tab: weekly / all-time toggle -----
  // Local UI state only — switching never refetches the board and
  // never touches the other tabs' state.
  const [standingsMode, setStandingsMode] = useState<"weekly" | "alltime">("alltime");

  // Weekly standings: the Social Credit formula applied to the
  // current calendar week only — the same Monday 00:00 Asia/Almaty
  // week the pot uses: the window opens at kindnessPot.weekStart,
  // the exact instant the server computes its pot leaders from,
  // and runs to now. +50 per credit received, +20 per credit
  // given; tip credits count the same as regular credits (the
  // board's credit list never contains "pot" contribution rows).
  // The 1,000 base is an all-time concept, so weekly rows show
  // points gained with no base added. Ranking: gained desc, then
  // all-time score desc, then earliest credit in the week.
  // Display identity and the all-time score come from the
  // standings when the person is on it, otherwise from the credit
  // rows themselves.
  const weeklyStandings: WeeklyStanding[] = useMemo(() => {
    if (!board.data || !kindnessPot) return [];
    const weekStartMs = Date.parse(kindnessPot.weekStart);
    if (!Number.isFinite(weekStartMs)) return [];
    const personByFid = new Map<number, Person>();
    for (const p of standings) {
      if (p.fid !== null) personByFid.set(p.fid, p);
    }
    const aggs = new Map<string, WeeklyStanding>();
    const ensure = (
      key: string,
      fid: number | null,
      username: string | null,
      displayName: string | null,
      pfpUrl: string | null,
    ): WeeklyStanding => {
      const existing = aggs.get(key);
      if (existing) return existing;
      const person = fid !== null ? personByFid.get(fid) : undefined;
      const agg: WeeklyStanding = {
        key,
        fid: person?.fid ?? fid,
        username: person?.username ?? username,
        displayName: person?.displayName ?? displayName,
        pfpUrl: person?.pfpUrl ?? pfpUrl,
        received: 0,
        given: 0,
        gained: 0,
        allTimeScore: person?.score ?? 1000,
        earliestMs: Number.POSITIVE_INFINITY,
      };
      aggs.set(key, agg);
      return agg;
    };
    for (const credit of board.data.credits) {
      const ts = Date.parse(credit.createdAt);
      if (!Number.isFinite(ts) || ts < weekStartMs) continue;
      const recipient = ensure(
        `fid:${credit.recipientFid}`,
        credit.recipientFid,
        credit.recipientUsername,
        credit.recipientDisplayName,
        credit.recipientPfpUrl,
      );
      recipient.received += 1;
      recipient.gained += 50;
      if (ts < recipient.earliestMs) recipient.earliestMs = ts;
      const giverKey =
        credit.giverFid !== null
          ? `fid:${credit.giverFid}`
          : `legacy:${(credit.giverUsername ?? "").toLowerCase()}`;
      const giver = ensure(
        giverKey,
        credit.giverFid,
        credit.giverUsername,
        credit.giverDisplayName,
        credit.giverPfpUrl,
      );
      giver.given += 1;
      giver.gained += 20;
      if (ts < giver.earliestMs) giver.earliestMs = ts;
    }
    return [...aggs.values()]
      .filter((a) => a.gained > 0)
      .sort(
        (a, b) =>
          b.gained - a.gained || b.allTimeScore - a.allTimeScore || a.earliestMs - b.earliestMs,
      );
  }, [board.data, kindnessPot, standings]);

  // Given counts for the Most Thanked rows, over the same trailing
  // 7 days the server uses for its receivedThisWeek counts (now
  // minus 7 days). The payload's mostThanked entries carry only
  // their received count, so given is tallied from the board's
  // credits.
  const mostThankedGiven = useMemo(() => {
    const counts = new Map<number, number>();
    if (!board.data) return counts;
    const sinceMs = Date.now() - 7 * 24 * 3600 * 1000;
    for (const credit of board.data.credits) {
      if (credit.giverFid === null) continue;
      const ts = Date.parse(credit.createdAt);
      if (Number.isFinite(ts) && ts >= sinceMs) {
        counts.set(credit.giverFid, (counts.get(credit.giverFid) ?? 0) + 1);
      }
    }
    return counts;
  }, [board.data]);
  // The effective pot contract address: the build-time constant
  // when it is set (an override), otherwise the address the server
  // stored after Ben's in-app deployment and reports on the board.
  // Empty until one of the two provides it.
  const potContractAddress =
    KINDNESS_POT_CONTRACT_ADDRESS !== ""
      ? KINDNESS_POT_CONTRACT_ADDRESS
      : (kindnessPot?.contractAddress ?? "");
  // Escrow mode: an effective contract address exists AND the
  // escrow gate (Monday, Dec 21, 2026, 00:00 Asia/Almaty — the
  // instant the server reports as escrowStartsAt, computed
  // server-side with the pot's own calendar helpers) has passed.
  // Outside escrow mode nothing about the pot card changes.
  const escrowActive =
    potContractAddress !== "" &&
    kindnessPot !== null &&
    Date.now() >= Date.parse(kindnessPot.escrowStartsAt);
  const isPotOwner = fcUser?.fid === 3354673;
  // The live pot total for the current week, read straight from the
  // contract with a public-RPC eth_call — no wallet needed to read.
  const potBalanceQuery = useQuery({
    queryKey: ["potBalance", kindnessPot?.weekId ?? 0],
    queryFn: () => readPotBalance(kindnessPot!.weekId, potContractAddress),
    enabled: escrowActive && kindnessPot !== null,
    refetchInterval: 30000,
  });
  const livePotUsdc =
    potBalanceQuery.data !== undefined ? formatUnits(potBalanceQuery.data, 6) : null;
  const potContributions = kindnessPot?.contributions ?? [];
  const potContributedTotal = potContributions.reduce(
    (sum, c) => sum + (parseFloat(c.amountUsdc) || 0),
    0,
  );
  // What the card shows as this week's pot: the live on-chain total
  // when it reads, otherwise Ben's 10 USDC seed plus the recorded
  // contributions (labelled as the fallback where it appears).
  const displayPotTotal = escrowActive
    ? (livePotUsdc ?? String(Math.round((10 + potContributedTotal) * 100) / 100))
    : null;
  // Prize for a rank from a total, renormalized over how many
  // leaders the week actually has (2 leaders split 50:30, 1 takes
  // all) — the same rule the contract applies.
  function escrowPrizeUsdc(totalStr: string, rankIdx: number, leaderCount: number): string {
    const total = parseFloat(totalStr) || 0;
    const weights = [50, 30, 20];
    const count = Math.max(1, Math.min(3, leaderCount));
    let weightSum = 0;
    for (let i = 0; i < count; i++) weightSum += weights[i]!;
    const share = (weights[rankIdx] ?? 0) / weightSum;
    return String(Math.round(total * share * 100) / 100);
  }
  // The connected wallet isn't the contract owner — the finalize
  // panel warns plainly (the contract only accepts the owner's
  // finalize, so the payout would fail on-chain).
  const finWalletMismatch =
    walletAccount !== null &&
    walletAccount.toLowerCase() !== KINDNESS_POT_OWNER_ADDRESS.toLowerCase();
  // Before WEEKLY_KINDNESS_POT_START_MS (Monday, Dec 21, 2026,
  // 00:00 Asia/Almaty, server-side) the pot has not started: the
  // card shows the amount and split plus "Starts Monday, Dec 21",
  // with no leaders and no prizes yet.
  const potNotStarted = kindnessPot !== null && !kindnessPot.hasStarted;
  const potStartLabel = kindnessPot?.startLabel ?? "Monday, Dec 21";

  // ----- Winner rollover (Pot tab) -----
  // When last week was finalized on-chain, the signed-in member is
  // one of its winners, and the current week is exactly the week
  // after, the Pot tab opens with a card offering to roll the prize
  // straight into this week's pot through the ordinary contribute
  // flow (contributeToPot with the prize amount — same wallet
  // guards, balance checks, and status messages). The card hides
  // once this week's recorded contributions — or a pending,
  // confirmed-but-unrecorded one — already show this winner putting
  // at least the prize amount in (from any device), and "Keep it
  // instead" dismisses it per fid + won week on this device.
  const [rolloverDismissedKeys, setRolloverDismissedKeys] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem("kc-rollover-dismissed");
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((k): k is string => typeof k === "string")
        : [raw];
    } catch {
      return [];
    }
  });
  const [rolloverArmed, setRolloverArmed] = useState(false);
  const [rolloverDone, setRolloverDone] = useState(false);
  const lastWeekFinalized = kindnessPot?.lastWeek?.finalized ?? null;
  const rolloverWinner =
    fcUser !== null &&
    kindnessPot !== null &&
    kindnessPot.lastWeek !== null &&
    lastWeekFinalized !== null &&
    kindnessPot.weekId === kindnessPot.lastWeek.weekId + 604800
      ? (lastWeekFinalized.winners.find((w) => w.fid === fcUser.fid) ?? null)
      : null;
  // Week numbers count from the pot's first week (the Monday the
  // server reports as startsAt): the finalized week is Week N and
  // the current one, exactly a week later, is Week N+1.
  const potStartMs = kindnessPot ? Date.parse(kindnessPot.startsAt) : Number.NaN;
  const rolloverWeekNumber =
    kindnessPot?.lastWeek && Number.isFinite(potStartMs)
      ? Math.round((kindnessPot.lastWeek.weekId * 1000 - potStartMs) / 604_800_000) + 1
      : 0;
  const rolloverPrize = rolloverWinner ? parseFloat(rolloverWinner.amountUsdc) || 0 : 0;
  const rolledFromBoard =
    rolloverWinner !== null &&
    fcUser !== null &&
    potContributions.some(
      (c) => c.fid === fcUser.fid && (parseFloat(c.amountUsdc) || 0) >= rolloverPrize,
    );
  const rolledPending =
    rolloverWinner !== null &&
    pendingPot !== null &&
    kindnessPot !== null &&
    pendingPot.weekId === kindnessPot.weekId &&
    (parseFloat(pendingPot.amount) || 0) >= rolloverPrize;
  useEffect(() => {
    if (rolloverArmed && (rolledFromBoard || rolledPending)) setRolloverDone(true);
  }, [rolloverArmed, rolledFromBoard, rolledPending]);
  const rolloverKey =
    fcUser !== null && kindnessPot?.lastWeek
      ? `${fcUser.fid}:${kindnessPot.lastWeek.weekId}`
      : null;
  const rolloverDismissed = rolloverKey !== null && rolloverDismissedKeys.includes(rolloverKey);
  const showRolloverCard =
    rolloverWinner !== null &&
    escrowActive &&
    (rolloverDone || (!rolledFromBoard && !rolledPending && !rolloverDismissed));

  function rollOverPrize() {
    if (!rolloverWinner) return;
    setRolloverArmed(true);
    // Pre-fill the contribute panel's custom amount with the prize
    // too, so the panel below shows exactly what is being sent.
    setPotCustom(rolloverWinner.amountUsdc);
    void contributeToPot(rolloverWinner.amountUsdc);
  }

  function dismissRollover() {
    if (rolloverKey === null) return;
    // Every fid + won week keeps its own dismissal: the stored
    // value is the JSON list of dismissed keys, never overwritten
    // by a later week's (or another account's) dismissal.
    const next = rolloverDismissedKeys.includes(rolloverKey)
      ? rolloverDismissedKeys
      : [...rolloverDismissedKeys, rolloverKey];
    setRolloverDismissedKeys(next);
    try {
      localStorage.setItem("kc-rollover-dismissed", JSON.stringify(next));
    } catch {
      // private mode etc. — the in-session state still hides it
    }
  }
  const nextTierLabel = myTier.next ? tierLabelAt(myTier.next) : null;

  return (
    <div className="min-h-screen" style={{ background: "var(--bg)", color: "var(--text)" }}>
      <SafeAreaTopScrim />
      <div className="mx-auto max-w-[540px] px-4 pt-4 pb-36">
        {/* Header — compact, as in v1's final layout. Give tab
            only (Ben, Dec 22, 2026): on Feed / Pot / Standings it
            doesn't render at all — a true conditional render, not
            display:none — so those tabs start their content at the
            top of the page and fit more without scrolling. The
            header is branding and tagline only; nothing functional
            lives in it (sign-in, scores, and forms are all inside
            the tab panels). */}
        {activeTab === "give" ? (
          <header className="mb-3">
            <p
              className="text-xs font-bold uppercase m-0 mb-1"
              style={{ color: "var(--accent)", letterSpacing: "0.06em" }}
            >
              Network School · Astana
            </p>
            <h1 className="text-2xl font-extrabold m-0 mb-1" style={{ letterSpacing: "-0.02em" }}>
              Kindness Credits
            </h1>
            <p className="m-0 text-sm leading-snug" style={{ color: "var(--dim)" }}>
              <strong style={{ color: "var(--text)" }}>Credits only go up. Nobody gets punished.</strong>{" "}
              Thank someone kind — their Social Credit Score™ goes up.
            </p>
          </header>
        ) : null}

        {/* ===== Give tab: identity, give form, your score, kindness paid ===== */}
        <div style={{ display: activeTab === "give" ? undefined : "none" }}>
        {/* Identity strip */}
        <div
          className="rounded-2xl px-3.5 py-2.5 mb-3 text-sm"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
          aria-label="Your sign-in"
        >
          {detecting ? (
            <p className="m-0" style={{ color: "var(--dim)" }}>
              Checking for a Farcaster sign-in…
            </p>
          ) : fcUser ? (
            <p className="m-0 flex items-center gap-2 flex-wrap">
              <span>Signed in as</span>
              <ProfileLink
                fid={fcUser.fid}
                username={fcUser.username}
                name={fcUser.displayName ?? fcUser.username}
                className="inline-flex items-center gap-2 min-w-0"
              >
                <Avatar
                  name={fcUser.displayName ?? fcUser.username}
                  pfpUrl={fcUser.pfpUrl ?? null}
                  size={26}
                />
                <span>
                  <b>{fcUser.displayName ?? fcUser.username}</b>{" "}
                  <span style={{ color: "var(--dim)" }}>@{fcUser.username}</span>
                </span>
              </ProfileLink>
              <span
                className="inline-flex items-center gap-1 text-[11px] font-extrabold uppercase tracking-wide px-1.5 py-0.5 rounded-full"
                style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
              >
                <BadgeCheck size={11} strokeWidth={2.5} /> Verified by Farcaster
              </span>
            </p>
          ) : (
            <p className="m-0" style={{ color: "var(--dim)" }}>
              You're viewing outside Farcaster. The board is public, but giving a credit needs
              your verified Farcaster sign-in — open NS Kindness Credits inside Farcaster to
              thank someone.
            </p>
          )}
        </div>

        {/* Get notified — only inside Farcaster, only until added or dismissed */}
        {showNotifPrompt ? (
          <div
            className="rounded-2xl px-3.5 py-2.5 mb-3 flex items-center gap-2.5 text-sm"
            style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
            aria-label="Get notified when someone thanks you"
          >
            <Bell size={16} strokeWidth={2.4} style={{ color: "var(--accent)" }} aria-hidden="true" />
            <span className="flex-1 leading-snug">Get notified when someone thanks you</span>
            <button
              type="button"
              onClick={() => void handleAddApp()}
              className="rounded-full px-3.5 py-1.5 font-extrabold text-sm flex-none"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}
            >
              Add app
            </button>
            <button
              type="button"
              aria-label="Dismiss the notification prompt"
              className="rounded-full p-1.5 flex-none"
              style={{ color: "var(--dim)" }}
              onClick={dismissNotifPrompt}
            >
              <X size={16} />
            </button>
          </div>
        ) : null}

        {/* Give a credit */}
        <form
          onSubmit={submitGive}
          noValidate
          className="rounded-2xl p-3.5 mb-3"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
          aria-label="Give a credit"
        >
          <h2 className="text-[15px] font-extrabold m-0 mb-1">Give a credit</h2>
          <p className="m-0 mb-3 text-sm" style={{ color: "var(--dim)" }}>
            Who did something kind? Search for their Farcaster account, tap what they did, send.
            Done.
          </p>

          <label htmlFor="whoSearch" className="block text-sm font-bold mb-1.5">
            Who are you thanking?
          </label>
          {recipient ? (
            <div
              className="flex items-center gap-2.5 rounded-xl px-3 py-2"
              style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}
            >
              <ProfileLink
                fid={recipient.fid}
                username={recipient.username}
                name={personName(recipient.displayName, recipient.username, recipient.fid)}
                className="flex items-center gap-2.5 flex-1 min-w-0"
              >
                <Avatar
                  name={personName(recipient.displayName, recipient.username, recipient.fid)}
                  pfpUrl={recipient.pfpUrl}
                  size={34}
                />
                <span className="flex-1 min-w-0">
                  <b className="block truncate">
                    {personName(recipient.displayName, recipient.username, recipient.fid)}
                  </b>
                  {recipient.username ? (
                    <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
                      @{recipient.username}
                    </span>
                  ) : null}
                </span>
              </ProfileLink>
              <button
                type="button"
                aria-label="Clear the picked person"
                className="rounded-full p-1.5"
                style={{ color: "var(--dim)" }}
                onClick={() => {
                  setRecipient(null);
                  setWhoQuery("");
                }}
              >
                <X size={18} />
              </button>
            </div>
          ) : (
            <>
              <div className="relative">
                <Search
                  size={17}
                  className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  style={{ color: "var(--dim)" }}
                />
                <input
                  maxLength={40}
                  id="whoSearch"
                  type="text"
                  autoComplete="off"
                  placeholder="Search Farcaster by name or @username"
                  value={whoQuery}
                  onChange={(e) => setWhoQuery(e.target.value)}
                  className="w-full rounded-xl pl-9 pr-3 py-2.5 text-[15px]"
                  style={{
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    color: "var(--text)",
                  }}
                />
              </div>
              {debouncedQuery.length >= 2 ? (
                <div className="mt-2">
                  {userSearch.isPending ? (
                    <p className="m-0 text-sm px-1 py-1" style={{ color: "var(--dim)" }}>
                      Searching Farcaster…
                    </p>
                  ) : userSearch.isError ? (
                    <p className="m-0 text-sm px-1 py-1" style={{ color: "var(--danger)" }} role="alert">
                      Search didn't answer — check your connection and try again.
                    </p>
                  ) : (userSearch.data?.users.length ?? 0) === 0 ? (
                    <p className="m-0 text-sm px-1 py-1" style={{ color: "var(--dim)" }}>
                      No Farcaster accounts match that — try another spelling.
                    </p>
                  ) : (
                    <ul className="m-0 p-0 list-none rounded-xl overflow-hidden" style={{ border: "1px solid var(--border)" }}>
                      {(userSearch.data?.users ?? []).map((u) => (
                        <li key={u.fid}>
                          <button
                            type="button"
                            className="w-full flex items-center gap-2.5 px-3 py-2 text-left"
                            style={{ background: "var(--surface)" }}
                            onClick={() => setRecipient(u)}
                          >
                            <Avatar
                              name={personName(u.displayName, u.username, u.fid)}
                              pfpUrl={u.pfpUrl}
                              size={32}
                            />
                            <span className="min-w-0">
                              <b className="block truncate text-sm">
                                {personName(u.displayName, u.username, u.fid)}
                              </b>
                              {u.username ? (
                                <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
                                  @{u.username}
                                </span>
                              ) : null}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : (
                <p className="m-0 mt-1.5 text-xs font-bold" style={{ color: "var(--dim)" }}>
                  Recipients are real Farcaster accounts — no typed names, no invented handles.
                </p>
              )}
            </>
          )}

          <span className="block text-sm font-bold mt-4 mb-1.5" id="catLabel">
            What did they do?
          </span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby="catLabel">
            {CATEGORIES.map((cat) => {
              const active = pickedCats.includes(cat.id);
              return (
                <button
                  key={cat.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleCat(cat.id)}
                  className="inline-flex items-center gap-1.5 rounded-full px-3 py-2 text-sm font-bold"
                  style={{
                    background: active ? "var(--accent)" : "var(--bg)",
                    color: active ? "var(--on-accent)" : "var(--text)",
                    border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
                  }}
                >
                  <cat.Icon size={15} strokeWidth={2.4} />
                  {cat.label}
                </button>
              );
            })}
          </div>

          {/* Suggest a new reason — members propose categories;
              the owner reviews them (the list below only ever
              renders for the owner, because only the owner's board
              read carries it). */}
          <div className="mt-3">
            {suggestThanks ? (
              <p className="m-0 text-sm font-bold" role="status" style={{ color: "var(--dim)" }}>
                Thanks — suggestion noted.
              </p>
            ) : !suggestOpen ? (
              <button
                type="button"
                aria-expanded={false}
                onClick={() => {
                  setSuggestOpen(true);
                  setSuggestError(null);
                }}
                className="text-sm font-bold underline"
                style={{ color: "var(--accent)" }}
              >
                Suggest a new reason
              </button>
            ) : (
              <form onSubmit={(e) => void submitSuggest(e)}>
                <label htmlFor="suggestInput" className="block text-sm font-bold mb-1.5">
                  Suggest a new reason
                </label>
                <div className="flex gap-2">
                  <input
                    minLength={2}
                    maxLength={60}
                    id="suggestInput"
                    type="text"
                    autoComplete="off"
                    placeholder="e.g. Came up with a big idea"
                    value={suggestText}
                    onChange={(e) => setSuggestText(e.target.value)}
                    className="flex-1 min-w-0 rounded-xl px-3 py-2.5 text-[15px]"
                    style={{ background: "var(--bg)", border: "1px solid var(--border)", color: "var(--text)" }}
                  />
                  <button
                    type="submit"
                    disabled={suggestMutation.isPending}
                    className="rounded-xl px-4 py-2.5 font-extrabold text-sm disabled:opacity-60 shrink-0"
                    style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                  >
                    {suggestMutation.isPending ? "Sending…" : "Submit"}
                  </button>
                </div>
                {suggestError ? (
                  <p className="m-0 mt-1.5 text-sm" style={{ color: "var(--danger)" }} role="alert">
                    {suggestError}
                  </p>
                ) : null}
              </form>
            )}
            {board.data?.categorySuggestions && board.data.categorySuggestions.length > 0 ? (
              <div className="mt-3">
                <span className="block text-xs font-bold mb-1" style={{ color: "var(--dim)" }}>
                  Suggested reasons
                </span>
                <ul className="m-0 p-0 list-none">
                  {board.data.categorySuggestions.slice(0, 20).map((s) => (
                    <li key={s.id} className="text-sm py-0.5">
                      {s.username ? (
                        <b style={{ color: "var(--dim)" }}>@{s.username}</b>
                      ) : (
                        <b style={{ color: "var(--dim)" }}>
                          {s.displayName ?? `Farcaster member #${s.fid}`}
                        </b>
                      )}{" "}
                      {s.text}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>

          <label htmlFor="noteInput" className="block text-sm font-bold mt-4 mb-1.5">
            One line on what happened (optional)
          </label>
          <input
            maxLength={120}
            id="noteInput"
            type="text"
            autoComplete="off"
            placeholder="e.g. Carried my bags up four floors in the snow"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="w-full rounded-xl px-3 py-2.5 text-[15px]"
            style={{ background: "var(--bg)", border: "1px solid var(--border)", color: "var(--text)" }}
          />

          {/* On-chain tip — separate state; submitting a credit never touches it */}
          <div
            className="mt-4 rounded-xl overflow-hidden"
            style={{ border: "1px solid var(--border)" }}
          >
            <button
              type="button"
              aria-expanded={tipOpen}
              onClick={() => setTipOpen((v) => !v)}
              className="w-full flex items-center gap-2 px-3 py-2.5 text-left font-extrabold text-sm"
              style={{ background: "var(--gold-soft)", color: "var(--text)" }}
            >
              <Wallet size={16} strokeWidth={2.4} />
              Add an on-chain tip
              <span className="font-bold text-xs" style={{ color: "var(--dim)" }}>
                Base · ETH or USDC
              </span>
              {pendingRecord ? (
                <span
                  className="ml-auto text-[11px] font-extrabold uppercase tracking-wide px-2 py-0.5 rounded-full"
                  style={{ background: "var(--gold-coin)", color: "#3D2A00" }}
                >
                  Unrecorded tip waiting
                </span>
              ) : null}
            </button>
            {tipOpen ? (
              <div className="px-3 py-3" style={{ background: "var(--surface)" }}>
                <p className="m-0 mb-3 text-sm" style={{ color: "var(--dim)" }}>
                  Send real money from your wallet straight to theirs on Base — the app never
                  touches it, and your wallet asks you to confirm before anything moves. The tip is
                  recorded as a credit to the person picked above, and only counts once the
                  transaction confirms.
                </p>
                <div className="flex items-center gap-2.5 mb-3">
                  {walletConnectControl(() => void connectWallet())}
                </div>
                {walletAccount ? (
                  <p className="m-0 -mt-1.5 mb-3 text-sm" style={{ color: "var(--dim)" }}>
                    {walletBalances ? (
                      <>
                        On Base: <b style={{ color: "var(--text)" }}>{walletBalances.eth} ETH</b>
                        {" · "}
                        <b style={{ color: "var(--text)" }}>{walletBalances.usdc} USDC</b>
                        {balancesLoading ? " · refreshing…" : ""}
                      </>
                    ) : balancesLoading ? (
                      "Reading this wallet's balances on Base…"
                    ) : balancesError ? (
                      "Couldn't read this wallet's balances on Base — tap “Wallet connected” to try again."
                    ) : (
                      "Balances on Base will show here once they're read."
                    )}
                  </p>
                ) : null}
                <label htmlFor="tipAddr" className="block text-sm font-bold mb-1.5">
                  Their wallet address (Base)
                </label>
                {!recipient ? (
                  <p className="m-0 mb-2 text-sm" style={{ color: "var(--dim)" }}>
                    Pick who you're thanking above — if they've verified a wallet on Farcaster,
                    it fills in here automatically.
                  </p>
                ) : recipientWallets.isPending ? (
                  <p className="m-0 mb-2 text-sm" style={{ color: "var(--dim)" }}>
                    Looking up their verified Farcaster wallet…
                  </p>
                ) : verifiedAddrs.length > 0 ? (
                  <div className="mb-2">
                    {tipAddrIsVerified ? (
                      <p className="m-0 text-sm">
                        Sending to{" "}
                        <b>
                          {recipient.username
                            ? `@${recipient.username}`
                            : personName(recipient.displayName, recipient.username, recipient.fid)}
                        </b>
                        's verified Farcaster wallet{" "}
                        <span className="font-mono font-bold">({shortAddr(tipAddrTrimmed)})</span>
                      </p>
                    ) : (
                      <p className="m-0 text-sm" style={{ color: "var(--dim)" }}>
                        You've replaced the auto-filled address — the tip goes to whatever
                        address is in the box below. Double-check it before sending.
                      </p>
                    )}
                    <button
                      type="button"
                      aria-expanded={tipAddrExpanded}
                      onClick={() => setTipAddrExpanded((v) => !v)}
                      className="inline-flex items-center gap-1 text-sm font-bold underline mt-0.5"
                      style={{ color: "var(--accent)" }}
                    >
                      {tipAddrExpanded ? "Hide full address" : "Show full address"}
                      {tipAddrExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    </button>
                    {tipAddrExpanded ? (
                      <p
                        className="m-0 mt-1 text-xs font-mono break-all rounded-lg px-2 py-1.5"
                        style={{ background: "var(--bg)", border: "1px solid var(--border)" }}
                      >
                        {tipAddrTrimmed || "—"}
                      </p>
                    ) : null}
                    {verifiedAddrs.length > 1 ? (
                      <div className="mt-2">
                        <span
                          className="block text-xs font-bold mb-1"
                          style={{ color: "var(--dim)" }}
                        >
                          They have {verifiedAddrs.length} verified wallets — tap to use a
                          different one
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {verifiedAddrs.map((a) => {
                            const selected = a.toLowerCase() === tipAddrTrimmed.toLowerCase();
                            return (
                              <button
                                key={a}
                                type="button"
                                aria-pressed={selected}
                                aria-label={`Use verified wallet ${a}`}
                                onClick={() => setTipAddress(a)}
                                className="rounded-full px-3 py-1.5 text-xs font-bold font-mono"
                                style={{
                                  background: selected ? "var(--accent)" : "var(--bg)",
                                  color: selected ? "var(--on-accent)" : "var(--text)",
                                  border: `1px solid ${selected ? "var(--accent)" : "var(--border)"}`,
                                }}
                              >
                                {shortAddr(a)}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <p
                    className="m-0 mb-2 text-sm rounded-xl px-3 py-2"
                    style={{ background: "var(--gold-soft)", color: "var(--text)" }}
                  >
                    {personName(recipient.displayName, recipient.username, recipient.fid)} hasn't
                    verified a wallet on Farcaster, so there's nothing to auto-fill — ask them
                    for their Base address and paste it below.
                  </p>
                )}
                <input
                  maxLength={42}
                  id="tipAddr"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="0x…"
                  value={tipAddress}
                  onChange={(e) => {
                    setTipAddress(e.target.value);
                    setTipAddrTouched(true);
                  }}
                  className="w-full rounded-xl px-3 py-2.5 text-[15px] font-mono"
                  style={{ background: "var(--bg)", border: "1px solid var(--border)", color: "var(--text)" }}
                />
                <span className="block text-sm font-bold mt-3.5 mb-1.5" id="tokenLabel">
                  Token
                </span>
                <div className="flex gap-1.5" role="group" aria-labelledby="tokenLabel">
                  {(["USDC", "ETH"] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      aria-pressed={tipToken === t}
                      onClick={() => setTipToken(t)}
                      className="rounded-full px-3.5 py-2 text-sm font-bold"
                      style={{
                        background: tipToken === t ? "var(--accent)" : "var(--bg)",
                        color: tipToken === t ? "var(--on-accent)" : "var(--text)",
                        border: `1px solid ${tipToken === t ? "var(--accent)" : "var(--border)"}`,
                      }}
                    >
                      {t}
                    </button>
                  ))}
                </div>
                <span className="block text-sm font-bold mt-3.5 mb-1.5" id="amtLabel">
                  Amount
                </span>
                <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby="amtLabel">
                  {tipPresets.map((a) => (
                    <button
                      key={a}
                      type="button"
                      aria-pressed={tipCustom.trim() === "" && activePreset === a}
                      onClick={() => {
                        setTipPreset(a);
                        setTipCustom("");
                      }}
                      className="rounded-full px-3.5 py-2 text-sm font-bold"
                      style={{
                        background:
                          tipCustom.trim() === "" && activePreset === a ? "var(--accent)" : "var(--bg)",
                        color:
                          tipCustom.trim() === "" && activePreset === a
                            ? "var(--on-accent)"
                            : "var(--text)",
                        border: `1px solid ${
                          tipCustom.trim() === "" && activePreset === a ? "var(--accent)" : "var(--border)"
                        }`,
                      }}
                    >
                      {a} {tipToken}
                    </button>
                  ))}
                </div>
                <input
                  maxLength={16}
                  type="text"
                  inputMode="decimal"
                  aria-label="Custom tip amount"
                  placeholder="Custom amount"
                  value={tipCustom}
                  onChange={(e) => setTipCustom(e.target.value)}
                  className="w-full rounded-xl px-3 py-2.5 text-[15px] mt-2"
                  style={{ background: "var(--bg)", border: "1px solid var(--border)", color: "var(--text)" }}
                />
                <button
                  type="button"
                  onClick={() => void sendTip()}
                  disabled={tipSending || recording}
                  className="w-full rounded-xl py-3 font-extrabold text-[15px] mt-3.5 disabled:opacity-60"
                  style={{ background: "var(--gold-coin)", color: "#3D2A00" }}
                >
                  {tipSending ? "Working with your wallet…" : `Send tip${tipAmount ? ` — ${tipAmount} ${tipToken}` : ""}`}
                </button>
                {tipSending && tipSlow ? (
                  <button
                    type="button"
                    onClick={cancelTipWait}
                    className="w-full rounded-xl py-2.5 font-extrabold text-sm mt-2"
                    style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
                  >
                    Cancel waiting
                  </button>
                ) : null}
                {pendingRecord ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void recordPendingTip(pendingRecord)}
                      disabled={recording}
                      className="w-full rounded-xl py-2.5 font-extrabold text-sm mt-2 disabled:opacity-60"
                      style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
                    >
                      {recording ? "Recording…" : "Record the tip credit"}
                    </button>
                    <button
                      type="button"
                      onClick={discardPendingTip}
                      disabled={recording}
                      className="w-full rounded-xl py-2 font-bold text-sm mt-1.5 disabled:opacity-60"
                      style={{ color: "var(--dim)" }}
                    >
                      Discard this tip record
                    </button>
                  </>
                ) : null}
                {tipStatus ? (
                  <div
                    role="status"
                    className="mt-3 rounded-xl px-3 py-2.5 text-sm leading-snug"
                    style={{
                      background: tipStatus.isErr ? "var(--danger-soft)" : "var(--gold-soft)",
                      color: tipStatus.isErr ? "var(--danger)" : "var(--text)",
                    }}
                  >
                    {tipStatus.msg}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {formError ? (
            <p
              className="m-0 mt-3 rounded-xl px-3 py-2.5 text-sm font-bold"
              style={{ background: "var(--danger-soft)", color: "var(--danger)" }}
              role="alert"
            >
              {formError}
            </p>
          ) : null}
          <button
            type="submit"
            disabled={giveMutation.isPending}
            className="w-full rounded-xl py-3 font-extrabold text-[15px] mt-3.5 disabled:opacity-60 inline-flex items-center justify-center gap-2"
            style={{ background: "var(--accent)", color: "var(--on-accent)" }}
          >
            {giveMutation.isPending ? "Sending…" : "Send credit"}
            <Heart size={16} strokeWidth={2.6} fill="currentColor" />
          </button>

          {lastGiven ? (
            <div
              className="mt-3 rounded-xl px-3 py-3 flex items-center gap-3 flex-wrap"
              style={{ background: "var(--gold-soft)" }}
            >
              <p className="m-0 text-sm flex-1 min-w-[200px]">
                Credit sent to{" "}
                <ProfileLink
                  fid={lastGiven.fid}
                  username={lastGiven.username}
                  name={lastGiven.name}
                  className="inline-flex"
                >
                  <b>{lastGiven.name}</b>
                </ProfileLink>{" "}
                — their Social Credit Score™ just went up +50 to {lastGiven.score}. Cast it so
                they see it twice?
              </p>
              <button
                type="button"
                onClick={() => void castLastGiven()}
                className="rounded-xl px-4 py-2.5 font-extrabold text-sm"
                style={{ background: "var(--gold-coin)", color: "#3D2A00" }}
              >
                Cast it
              </button>
            </div>
          ) : null}
        </form>

        {/* Your score — score, rank, and counts in one slim card */}
        <section
          className="rounded-2xl p-3.5 mb-3"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
          aria-label="Your credits and social credit score"
        >
          <div className="flex items-baseline gap-2.5 flex-wrap">
            <span
              className="text-xs font-extrabold uppercase"
              style={{ color: "var(--dim)", letterSpacing: "0.06em" }}
            >
              Your Social Credit Score™
            </span>
            <span className="text-[26px] leading-none font-extrabold" style={{ letterSpacing: "-0.02em" }}>
              {myScore}
            </span>
            <span
              className="text-xs font-extrabold px-2 py-1 rounded-full"
              style={{ background: "var(--gold-soft)", color: "var(--gold)" }}
            >
              {myTier.label}
            </span>
            <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
              {myTier.next && nextTierLabel
                ? `${myTier.next - myScore} pts to ${nextTierLabel}`
                : "Top rank — nowhere higher to go"}
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2 mt-3">
            {[
              { n: myReceived, label: "received" },
              { n: myGiven, label: "given" },
              { n: myGivenWeek, label: "given this week" },
            ].map((s) => (
              <div
                key={s.label}
                className="rounded-xl px-2.5 py-1.5 text-center"
                style={{ background: "var(--bg)" }}
              >
                <b className="block text-[19px] leading-tight">{s.n}</b>
                <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
                  {s.label}
                </span>
              </div>
            ))}
          </div>
          {myTipped ? (
            <p className="m-0 mt-2.5 text-sm flex items-center gap-1.5">
              <Wallet size={14} strokeWidth={2.4} style={{ color: "var(--gold)" }} aria-hidden="true" />
              <span>
                You've tipped <b>{myTipped}</b> in real money.
              </span>
            </p>
          ) : null}
          <p className="m-0 mt-2.5 text-sm" style={{ color: "var(--dim)" }}>
            1,000 base + 50 per credit received + 20 per credit given. It only goes up — no
            streaks to lose, no score to defend.
          </p>
        </section>

        {/* Kindness paid — the whole community's real tipped total */}
        {kindnessPaid ? (
          <div
            className="rounded-2xl px-3.5 py-2.5 mb-3 flex items-center gap-2 text-sm"
            style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
            aria-label="Kindness paid through the app"
          >
            <Coins size={16} strokeWidth={2.4} style={{ color: "var(--gold)" }} aria-hidden="true" />
            {kindnessPaid.tipCount > 0 ? (
              <span>
                <b>Kindness paid:</b> {kindnessPaidTotals} across {kindnessPaid.tipCount}{" "}
                {kindnessPaid.tipCount === 1 ? "tip" : "tips"}
              </span>
            ) : (
              <span>
                <b>Kindness paid:</b> $0 in tips so far — be the first
              </span>
            )}
          </div>
        ) : null}

        </div>

        {/* ===== Pot tab, part 1: the Weekly Kindness Pot card ===== */}
        <div style={{ display: activeTab === "pot" ? undefined : "none" }}>
        {/* Winner rollover — renders only for a winner of last
            week's finalized pot, only during the week right after
            (see the rollover derivation above); everyone else's Pot
            tab is unchanged. The gold button runs the ordinary
            contribute flow pre-filled with the prize amount, so its
            status messages land in the contribute panel below —
            mirrored here while a rollover is in flight so the
            feedback sits where the winner tapped. */}
        {showRolloverCard && rolloverWinner ? (
          <section
            className="rounded-2xl p-3.5 mb-3"
            style={{ background: "var(--surface)", border: "1px solid var(--gold-coin)" }}
            aria-label="You won last week's kindness pot"
          >
            {rolloverDone ? (
              <>
                <h2 className="text-[15px] font-extrabold m-0">✓ Rolled over</h2>
                <p className="m-0 mt-1.5 text-sm leading-snug">
                  Your {rolloverWinner.amountUsdc} USDC is in Week {rolloverWeekNumber + 1}'s
                  pot. Thanks for keeping the kindness going.
                </p>
              </>
            ) : (
              <>
                <h2 className="text-[15px] font-extrabold m-0">
                  🏆 You won Week {rolloverWeekNumber}
                </h2>
                <p className="m-0 mt-1.5 text-sm leading-snug">
                  {rolloverWinner.amountUsdc} USDC is in your wallet.
                </p>
                <button
                  type="button"
                  onClick={rollOverPrize}
                  disabled={potBusy || potRecording}
                  className="w-full rounded-xl py-3 font-extrabold text-[13px] whitespace-nowrap mt-3 disabled:opacity-60"
                  style={{ background: "var(--gold-coin)", color: "#3D2A00" }}
                >
                  {potBusy
                    ? "Working with your wallet…"
                    : `Roll ${rolloverWinner.amountUsdc} USDC into Week ${rolloverWeekNumber + 1}'s pot`}
                </button>
                {potBusy && potSlow ? (
                  <button
                    type="button"
                    onClick={cancelPotWait}
                    className="w-full rounded-xl py-2.5 font-extrabold text-sm mt-2"
                    style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
                  >
                    Cancel waiting
                  </button>
                ) : null}
                {rolloverArmed && potStatus ? (
                  <div
                    role="status"
                    className="mt-3 rounded-xl px-3 py-2.5 text-sm leading-snug"
                    style={{
                      background: potStatus.isErr ? "var(--danger-soft)" : "var(--gold-soft)",
                      color: potStatus.isErr ? "var(--danger)" : "var(--text)",
                    }}
                  >
                    {potStatus.msg}
                  </div>
                ) : null}
                <button
                  type="button"
                  onClick={dismissRollover}
                  className="w-full py-2 font-bold text-sm mt-1.5"
                  style={{ color: "var(--dim)" }}
                >
                  Keep it instead
                </button>
                <p className="m-0 mt-1 text-xs text-center" style={{ color: "var(--dim)" }}>
                  Two taps in your wallet: approve + contribute. Gas ≈ a cent on Base.
                </p>
              </>
            )}
          </section>
        ) : null}
        {/* Weekly Kindness Pot — the Pot tab's card.
            The app never custodies money. In escrow mode (an
            effective contract address — the build-time constant or
            the server-stored one from Ben's in-app deployment —
            plus the gate passed) the card shows the live on-chain
            pot total, the contributor list, the contribute flow,
            and the owner's finalize panel — the money itself lives
            in the KindnessPot contract, never in the app. Outside
            escrow mode the card is display-only and the owner pays
            winners manually with the tip feature. Ranking
            is by credits received in the current calendar week
            (Monday 00:00 – Sunday 23:59, Asia/Almaty), ties by
            earliest received. Before the official start (Monday,
            Dec 21, 2026, 00:00 Asia/Almaty) the card shows only the
            amount, the split, and "Starts Monday, Dec 21" — no
            leaders, no prizes. */}
        <section
          className="rounded-2xl p-3.5 mb-3"
          style={{
            background: "var(--surface)",
            border: "1px solid var(--gold-coin)",
          }}
          aria-label="Weekly Kindness Pot"
        >
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-[15px] font-extrabold m-0 flex items-center gap-2 flex-1">
              <Gift size={16} strokeWidth={2.4} style={{ color: "var(--gold)" }} />
              Weekly Kindness Pot
            </h2>
            <span
              className="text-sm font-extrabold px-2.5 py-1 rounded-full"
              style={{ background: "var(--gold-soft)", color: "var(--gold)" }}
            >
              {escrowActive && displayPotTotal !== null
                ? `${displayPotTotal} USDC this week`
                : potNotStarted
                  ? kindnessPot
                    ? `${kindnessPot.totalUsdc} USDC`
                    : "10 USDC"
                  : kindnessPot
                    ? `${kindnessPot.totalUsdc} USDC this week`
                    : "10 USDC this week"}
            </span>
          </div>
          {potNotStarted ? (
            <>
              <p className="m-0 mt-1.5 text-sm" style={{ color: "var(--dim)" }}>
                Split 50/30/20
              </p>
              <p className="m-0 mt-1 text-sm font-bold">
                Starts {potStartLabel}
              </p>
            </>
          ) : (
            <>
              <p className="m-0 mt-1.5 text-sm" style={{ color: "var(--dim)" }}>
                Split 50/30/20 — 1st wins{" "}
                <b style={{ color: "var(--text)" }}>
                  {escrowActive && displayPotTotal !== null
                    ? escrowPrizeUsdc(displayPotTotal, 0, 3)
                    : (kindnessPot?.prizesUsdc[0] ?? 5)}{" "}
                  USDC
                </b>
                {" · "}2nd{" "}
                <b style={{ color: "var(--text)" }}>
                  {escrowActive && displayPotTotal !== null
                    ? escrowPrizeUsdc(displayPotTotal, 1, 3)
                    : (kindnessPot?.prizesUsdc[1] ?? 3)}{" "}
                  USDC
                </b>
                {" · "}3rd{" "}
                <b style={{ color: "var(--text)" }}>
                  {escrowActive && displayPotTotal !== null
                    ? escrowPrizeUsdc(displayPotTotal, 2, 3)
                    : (kindnessPot?.prizesUsdc[2] ?? 2)}{" "}
                  USDC
                </b>
              </p>
              <p className="m-0 mt-1 text-sm font-bold">
                Winners picked Sunday night
                {kindnessPot?.weekLabel ? (
                  <span style={{ color: "var(--dim)" }}> · {kindnessPot.weekLabel}</span>
                ) : null}
              </p>
              {escrowActive ? (
                <p className="m-0 mt-1 text-xs" style={{ color: "var(--dim)" }}>
                  {potBalanceQuery.isError
                    ? "Live total from the pot contract on Base — the on-chain read didn't answer, so this shows Ben's seed plus the contributions recorded here. Includes community contributions."
                    : "Live total from the pot contract on Base — includes community contributions."}
                </p>
              ) : null}
            </>
          )}
          <p className="m-0 mt-0.5 text-sm" style={{ color: "var(--dim)" }}>
            {escrowActive
              ? "Ben seeds 10 USDC each week · anyone can add to the pot"
              : "Funded by @bhammond · paid out in tips"}
          </p>
          <p className="m-0 mt-1 text-xs" style={{ color: "var(--dim)" }}>
            Winners will be paid in USDC on base - kindness immortalized on-chain.
          </p>

          {board.isPending ? (
            <p className="m-0 mt-3 text-sm" style={{ color: "var(--dim)" }}>
              Loading this week's pot race…
            </p>
          ) : potNotStarted ? (
            <div
              className="mt-3 rounded-xl px-3 py-3 text-sm text-center"
              style={{ background: "var(--bg)", color: "var(--dim)" }}
            >
              Starts Monday, Dec 21 — credits received before then don't count
              toward the pot. The first race opens Monday at 00:00 Astana time.
            </div>
          ) : potLeaders.length === 0 ? (
            <div
              className="mt-3 rounded-xl px-3 py-3 text-sm text-center"
              style={{ background: "var(--bg)", color: "var(--dim)" }}
            >
              No thanks yet this week — the pot is wide open. Be the first to thank
              someone kind and they'll top the pot board.
            </div>
          ) : (
            <div className="mt-2">
              {potLeaders.map((leader, idx) => {
                const leaderName = personName(
                  leader.displayName,
                  leader.username,
                  leader.fid,
                );
                return (
                  <div
                    key={leader.key}
                    className="flex items-center gap-2.5 py-2"
                    style={{
                      borderTop: idx === 0 ? "none" : "1px solid var(--border)",
                    }}
                  >
                    <span
                      className="w-[26px] h-[26px] flex-none rounded-full flex items-center justify-center text-xs font-extrabold"
                      style={{ background: "var(--gold-coin)", color: "#5C3D00" }}
                    >
                      {idx + 1}
                    </span>
                    <ProfileLink
                      fid={leader.fid}
                      username={leader.username}
                      name={leaderName}
                      className="flex items-center gap-2.5 flex-1 min-w-0"
                    >
                      <Avatar name={leaderName} pfpUrl={leader.pfpUrl} size={34} />
                      <span className="flex-1 min-w-0">
                        <b className="block text-sm leading-snug truncate">
                          {leaderName}
                        </b>
                        <span
                          className="text-xs font-bold block leading-snug"
                          style={{ color: "var(--dim)" }}
                        >
                          {leader.receivedCount}{" "}
                          {leader.receivedCount === 1 ? "thank" : "thanks"} received
                          this week
                        </span>
                      </span>
                    </ProfileLink>
                    <span className="text-right flex-none">
                      <b className="block text-sm leading-none">
                        {escrowActive && displayPotTotal !== null
                          ? escrowPrizeUsdc(displayPotTotal, idx, potLeaders.length)
                          : leader.prizeUsdc}{" "}
                        USDC
                      </b>
                      <span
                        className="text-[11px] font-extrabold uppercase"
                        style={{ color: "var(--gold)", letterSpacing: "0.04em" }}
                      >
                        would win
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {/* ===== Escrow: contributors, contribute, finalize.
              Rendered only in escrow mode — contract address set
              and the escrow gate passed. ===== */}
          {escrowActive && potContributions.length > 0 ? (
            <div className="mt-3">
              <p
                className="m-0 text-xs font-extrabold uppercase"
                style={{ color: "var(--dim)", letterSpacing: "0.05em" }}
              >
                Contributed to this week's pot
              </p>
              <div className="mt-1">
                {potContributions.slice(0, 8).map((c) => {
                  const cName = personName(c.displayName, c.username, c.fid);
                  return (
                    <div
                      key={c.id}
                      className="flex items-center gap-2.5 py-1.5"
                      style={{ borderTop: "1px solid var(--border)" }}
                    >
                      <ProfileLink
                        fid={c.fid}
                        username={c.username}
                        name={cName}
                        className="flex items-center gap-2.5 flex-1 min-w-0"
                      >
                        <Avatar name={cName} pfpUrl={c.pfpUrl} size={26} />
                        <b className="text-sm truncate">{cName}</b>
                      </ProfileLink>
                      <span className="text-sm font-bold flex-none">{c.amountUsdc} USDC</span>
                    </div>
                  );
                })}
              </div>
              {potContributions.length > 8 ? (
                <p className="m-0 mt-1 text-xs font-bold" style={{ color: "var(--dim)" }}>
                  + {potContributions.length - 8} more
                </p>
              ) : null}
            </div>
          ) : null}

          {escrowActive ? (
            <div
              className="mt-3 rounded-xl px-3 py-3"
              style={{ background: "var(--bg)" }}
              aria-label="Contribute to the pot"
            >
              <p className="m-0 text-sm font-extrabold">Contribute to the pot</p>
              <p className="m-0 mt-0.5 text-sm leading-snug" style={{ color: "var(--dim)" }}>
                Add USDC to this week's pot from your wallet on Base. It goes into the
                KindnessPot escrow contract — the app never holds it — and is paid out to the
                week's winners on-chain when the week is finalized.
              </p>
              {fcUser ? (
                <>
                  <span className="block text-sm font-bold mt-3 mb-1.5" id="potAmtLabel">
                    Amount (USDC)
                  </span>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby="potAmtLabel">
                    {potPresets.map((a) => (
                      <button
                        key={a}
                        type="button"
                        aria-pressed={potCustom.trim() === "" && activePotPreset === a}
                        onClick={() => {
                          setPotPreset(a);
                          setPotCustom("");
                        }}
                        className="rounded-full px-3.5 py-2 text-sm font-bold"
                        style={{
                          background:
                            potCustom.trim() === "" && activePotPreset === a
                              ? "var(--accent)"
                              : "var(--surface)",
                          color:
                            potCustom.trim() === "" && activePotPreset === a
                              ? "var(--on-accent)"
                              : "var(--text)",
                          border: `1px solid ${
                            potCustom.trim() === "" && activePotPreset === a
                              ? "var(--accent)"
                              : "var(--border)"
                          }`,
                        }}
                      >
                        {a} USDC
                      </button>
                    ))}
                  </div>
                  <input
                    maxLength={16}
                    type="text"
                    inputMode="decimal"
                    aria-label="Custom contribution amount in USDC"
                    placeholder="Custom amount"
                    value={potCustom}
                    onChange={(e) => setPotCustom(e.target.value)}
                    className="w-full rounded-xl px-3 py-2.5 text-[15px] mt-2"
                    style={{
                      background: "var(--surface)",
                      border: "1px solid var(--border)",
                      color: "var(--text)",
                    }}
                  />
                  <div className="flex items-center gap-2.5 mt-3">
                    {walletConnectControl(() => void connectPotWallet(sayPot))}
                  </div>
                  {walletAccount ? (
                    <p className="m-0 mt-1.5 text-sm" style={{ color: "var(--dim)" }}>
                      {walletBalances ? (
                        <>
                          On Base: <b style={{ color: "var(--text)" }}>{walletBalances.eth} ETH</b>
                          {" · "}
                          <b style={{ color: "var(--text)" }}>{walletBalances.usdc} USDC</b>
                          {balancesLoading ? " · refreshing…" : ""}
                        </>
                      ) : balancesLoading ? (
                        "Reading this wallet's balances on Base…"
                      ) : balancesError ? (
                        "Couldn't read this wallet's balances on Base — tap “Wallet connected” to try again."
                      ) : (
                        "Balances on Base will show here once they're read."
                      )}
                    </p>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => void contributeToPot()}
                    disabled={potBusy || potRecording}
                    className="w-full rounded-xl py-3 font-extrabold text-[15px] mt-3 disabled:opacity-60"
                    style={{ background: "var(--gold-coin)", color: "#3D2A00" }}
                  >
                    {potBusy
                      ? "Working with your wallet…"
                      : `Contribute${potAmount ? ` — ${potAmount} USDC` : ""}`}
                  </button>
                  {potBusy && potSlow ? (
                    <button
                      type="button"
                      onClick={cancelPotWait}
                      className="w-full rounded-xl py-2.5 font-extrabold text-sm mt-2"
                      style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
                    >
                      Cancel waiting
                    </button>
                  ) : null}
                  {pendingPot ? (
                    <>
                      <button
                        type="button"
                        onClick={() => void recordPendingPot(pendingPot)}
                        disabled={potRecording}
                        className="w-full rounded-xl py-2.5 font-extrabold text-sm mt-2 disabled:opacity-60"
                        style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
                      >
                        {potRecording ? "Recording…" : "Record the contribution"}
                      </button>
                      <button
                        type="button"
                        onClick={discardPendingPot}
                        disabled={potRecording}
                        className="w-full rounded-xl py-2 font-bold text-sm mt-1.5 disabled:opacity-60"
                        style={{ color: "var(--dim)" }}
                      >
                        Discard this contribution record
                      </button>
                    </>
                  ) : null}
                  {potStatus ? (
                    <div
                      role="status"
                      className="mt-3 rounded-xl px-3 py-2.5 text-sm leading-snug"
                      style={{
                        background: potStatus.isErr ? "var(--danger-soft)" : "var(--gold-soft)",
                        color: potStatus.isErr ? "var(--danger)" : "var(--text)",
                      }}
                    >
                      {potStatus.msg}
                    </div>
                  ) : null}
                </>
              ) : (
                <p className="m-0 mt-2 text-sm" style={{ color: "var(--dim)" }}>
                  You're viewing outside Farcaster. Open the app inside Farcaster to contribute —
                  it needs your verified sign-in and your wallet.
                </p>
              )}
            </div>
          ) : null}

          {escrowActive &&
          kindnessPot.lastWeek &&
          (kindnessPot.lastWeek.finalized !== null ||
            (isPotOwner && kindnessPot.lastWeek.leaders.length > 0)) ? (
            <div
              className="mt-3 rounded-xl px-3 py-3"
              style={{ background: "var(--bg)" }}
              aria-label="Last week's pot payout"
            >
              {kindnessPot.lastWeek.finalized ? (
                <>
                  <p className="m-0 text-sm font-extrabold">
                    Last week ({kindnessPot.lastWeek.weekLabel}) — paid out on-chain
                  </p>
                  <div className="mt-1.5">
                    {kindnessPot.lastWeek.finalized.winners.map((w) => (
                      <p key={`${w.fid}-${w.address}`} className="m-0 text-sm leading-snug">
                        <b>{w.username ? `@${w.username}` : `Farcaster member #${w.fid}`}</b>{" "}
                        — {w.amountUsdc} USDC
                      </p>
                    ))}
                  </div>
                  <a
                    href={`https://basescan.org/tx/${kindnessPot.lastWeek.finalized.txHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 underline text-sm font-bold mt-1.5"
                    style={{ color: "var(--accent)" }}
                  >
                    View on Basescan <ExternalLink size={11} />
                  </a>
                </>
              ) : (
                <>
                  <p className="m-0 text-sm font-extrabold">
                    Finalize last week ({kindnessPot.lastWeek.weekLabel})
                  </p>
                  <p className="m-0 mt-0.5 text-sm leading-snug" style={{ color: "var(--dim)" }}>
                    The week ended Sunday night. Finalizing pays the week's whole pot to its
                    top {kindnessPot.lastWeek.leaders.length} from the board, split 50/30/20,
                    in one on-chain transaction from your wallet.
                  </p>
                  <div className="mt-1.5">
                    {kindnessPot.lastWeek.leaders.map((leader, idx) => (
                      <p key={leader.key} className="m-0 text-sm leading-snug">
                        <b>
                          {idx + 1}.{" "}
                          {personName(leader.displayName, leader.username, leader.fid)}
                        </b>{" "}
                        <span style={{ color: "var(--dim)" }}>
                          · {leader.receivedCount}{" "}
                          {leader.receivedCount === 1 ? "thank" : "thanks"} received
                        </span>
                      </p>
                    ))}
                  </div>
                  {!finPlan ? (
                    <button
                      type="button"
                      onClick={() => void prepareFinalize()}
                      disabled={finBusy}
                      className="w-full rounded-xl py-3 font-extrabold text-[15px] mt-3 disabled:opacity-60"
                      style={{ background: "var(--gold-coin)", color: "#3D2A00" }}
                    >
                      {finBusy ? "Preparing the payout…" : "Finalize week"}
                    </button>
                  ) : (
                    <>
                      <div
                        className="mt-3 rounded-xl px-3 py-2.5"
                        style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
                      >
                        {finPlan.winners.map((w) => (
                          <p key={w.fid} className="m-0 text-sm leading-snug">
                            <b>{w.name}</b>{" "}
                            <span className="font-mono" style={{ color: "var(--dim)" }}>
                              ({shortAddr(w.address)})
                            </span>{" "}
                            — <b>{w.amount} USDC</b>
                          </p>
                        ))}
                        <p className="m-0 mt-1 text-sm" style={{ color: "var(--dim)" }}>
                          Total payout: <b style={{ color: "var(--text)" }}>{finPlan.total} USDC</b>{" "}
                          from the pot contract.
                        </p>
                      </div>
                      {finWalletMismatch ? (
                        <p
                          className="m-0 mt-2 rounded-xl px-3 py-2.5 text-sm font-bold"
                          style={{ background: "var(--danger-soft)", color: "var(--danger)" }}
                          role="alert"
                        >
                          The connected wallet ({walletAccount ? shortAddr(walletAccount) : ""})
                          isn't the pot contract's owner (0x222f…3969) — the contract will reject
                          this payout. Connect Ben's wallet before paying out.
                        </p>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => void sendFinalize()}
                        disabled={finBusy}
                        className="w-full rounded-xl py-3 font-extrabold text-[15px] mt-3 disabled:opacity-60"
                        style={{ background: "var(--gold-coin)", color: "#3D2A00" }}
                      >
                        {finBusy ? "Working with your wallet…" : `Pay out ${finPlan.total} USDC on-chain`}
                      </button>
                      <button
                        type="button"
                        onClick={() => setFinPlan(null)}
                        disabled={finBusy}
                        className="w-full rounded-xl py-2 font-bold text-sm mt-1.5 disabled:opacity-60"
                        style={{ color: "var(--dim)" }}
                      >
                        Not yet
                      </button>
                    </>
                  )}
                  {finBusy && finSlow ? (
                    <button
                      type="button"
                      onClick={cancelFinWait}
                      className="w-full rounded-xl py-2.5 font-extrabold text-sm mt-2"
                      style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
                    >
                      Cancel waiting
                    </button>
                  ) : null}
                  {finStatus ? (
                    <div
                      role="status"
                      className="mt-3 rounded-xl px-3 py-2.5 text-sm leading-snug"
                      style={{
                        background: finStatus.isErr ? "var(--danger-soft)" : "var(--gold-soft)",
                        color: finStatus.isErr ? "var(--danger)" : "var(--text)",
                      }}
                    >
                      {finStatus.msg}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          {/* ===== Pot contract setup (owner only, one-time).
              Renders only for Ben (fid 3354673) while no effective
              contract address exists, and only once the board has
              loaded (so a stored address is never missed). Not
              gated on the escrow start: the contract has to
              exist before contributions can open. Everyone else —
              and Ben once the address is set — never sees this. ===== */}
          {isPotOwner && kindnessPot !== null && potContractAddress === "" ? (
            <div
              className="mt-3 rounded-xl px-3 py-3"
              style={{ background: "var(--bg)" }}
              aria-label="Set up the pot contract"
            >
              <p className="m-0 text-sm font-extrabold">Set up the on-chain pot (one-time)</p>
              <p className="m-0 mt-0.5 text-sm leading-snug" style={{ color: "var(--dim)" }}>
                This is a one-time setup. Tapping Deploy creates the KindnessPot escrow
                contract on Base from your connected wallet. That wallet becomes the
                contract's permanent owner — and the only one that can finalize each
                week — so it has to be your pot wallet, 0x222f…3969. Contributions open
                as soon as the contract is live.
              </p>
              <div className="flex items-center gap-2.5 mt-3">
                {walletConnectControl(() => void connectPotWallet(sayDeploy))}
              </div>
              {walletAccount &&
              walletAccount.toLowerCase() !== KINDNESS_POT_OWNER_ADDRESS.toLowerCase() ? (
                <p
                  className="m-0 mt-2 rounded-xl px-3 py-2.5 text-sm font-bold"
                  style={{ background: "var(--danger-soft)", color: "var(--danger)" }}
                  role="alert"
                >
                  The connected wallet ({shortAddr(walletAccount)}) isn't the pot wallet
                  (0x222f…3969). Deploying from it would make it the contract's permanent
                  owner — connect 0x222f…3969 before deploying.
                </p>
              ) : null}
              <button
                type="button"
                onClick={() => void deployPotContract()}
                disabled={deployBusy}
                className="w-full rounded-xl py-3 font-extrabold text-[15px] mt-3 disabled:opacity-60"
                style={{ background: "var(--gold-coin)", color: "#3D2A00" }}
              >
                {deployBusy ? "Working with your wallet…" : "Deploy the pot contract"}
              </button>
              {deployBusy && deploySlow ? (
                <button
                  type="button"
                  onClick={cancelDeployWait}
                  className="w-full rounded-xl py-2.5 font-extrabold text-sm mt-2"
                  style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
                >
                  Cancel waiting
                </button>
              ) : null}
              <div
                className="mt-4"
                style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}
              >
                <p className="m-0 text-sm font-bold">
                  Already deployed it? Record an existing deployment
                </p>
                <p className="m-0 mt-0.5 text-sm leading-snug" style={{ color: "var(--dim)" }}>
                  If a deployment already went through from your wallet but the app never
                  recorded it, paste its transaction hash — the app reads the contract
                  address from the receipt on Base and records it here, no second
                  deployment needed.
                </p>
                <input
                  type="text"
                  aria-label="Deployment transaction hash"
                  placeholder="0x… deployment transaction hash"
                  value={deployHashInput}
                  onChange={(e) => setDeployHashInput(e.target.value)}
                  className="w-full rounded-xl px-3 py-2.5 text-[15px] mt-2 font-mono"
                  style={{
                    background: "var(--surface)",
                    border: "1px solid var(--border)",
                    color: "var(--text)",
                  }}
                />
                <button
                  type="button"
                  onClick={() => void recordExistingDeployment()}
                  disabled={recordBusy || deployBusy || deployHashInput.trim() === ""}
                  className="w-full rounded-xl py-2.5 font-extrabold text-sm mt-2 disabled:opacity-60"
                  style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
                >
                  {recordBusy ? "Checking on Base…" : "Record this deployment"}
                </button>
              </div>
              {deployedPotAddress ? (
                <p className="m-0 mt-2.5 text-sm leading-snug">
                  Pot contract live:{" "}
                  <span className="font-mono font-bold">{deployedPotAddress}</span>{" "}
                  <a
                    href={`https://basescan.org/address/${deployedPotAddress}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 underline font-bold"
                    style={{ color: "var(--accent)" }}
                  >
                    View on Basescan <ExternalLink size={11} />
                  </a>
                </p>
              ) : null}
              {deployStatus ? (
                <div
                  role="status"
                  className="mt-3 rounded-xl px-3 py-2.5 text-sm leading-snug"
                  style={{
                    background: deployStatus.isErr ? "var(--danger-soft)" : "var(--gold-soft)",
                    color: deployStatus.isErr ? "var(--danger)" : "var(--text)",
                  }}
                >
                  {deployStatus.msg}
                </div>
              ) : null}
            </div>
          ) : null}

          <p className="m-0 mt-3 text-sm leading-snug" style={{ color: "var(--dim)" }}>
            Ranked by thanks <b style={{ color: "var(--text)" }}>received</b> this
            week — not by giving and not by total score — so nobody can farm their
            way in. You climb by being thanked.
          </p>
          <p className="m-0 mt-1.5 text-xs leading-snug" style={{ color: "var(--dim)" }}>
            {escrowActive
              ? "The pot is held by the KindnessPot escrow contract on Base — the app never touches it. When the week ends, the owner finalizes it and the contract pays the winners on-chain."
              : "Display only — the app never holds the money. Winners are paid manually with the tip feature on the Give tab."}
          </p>
        </section>

        </div>

        {/* ===== Standings tab: Social Credit Standings, weekly or all time ===== */}
        <div style={{ display: activeTab === "standings" ? undefined : "none" }}>

        {/* Standings */}
        <section
          className="rounded-2xl p-3.5 mb-3"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
          aria-label="Social credit standings"
        >
          <h2 className="text-[15px] font-extrabold m-0 mb-1 flex items-center gap-2">
            <Trophy size={16} strokeWidth={2.4} style={{ color: "var(--gold)" }} />
            Social Credit Standings
          </h2>
          <p className="m-0 mb-2.5 text-sm" style={{ color: "var(--dim)" }}>
            The official* ranking of kindness. <i>*Not official. Not enforced. Pure bragging rights.</i>
          </p>
          <div className="flex gap-1.5 mb-2.5" role="group" aria-label="Standings period">
            {(
              [
                { id: "weekly", label: "Weekly" },
                { id: "alltime", label: "All time" },
              ] as const
            ).map(({ id, label }) => (
              <button
                key={id}
                type="button"
                aria-pressed={standingsMode === id}
                onClick={() => setStandingsMode(id)}
                className="rounded-full px-3.5 py-1.5 text-sm font-bold"
                style={{
                  background: standingsMode === id ? "var(--accent)" : "var(--surface)",
                  color: standingsMode === id ? "var(--on-accent)" : "var(--text)",
                  border: `1px solid ${standingsMode === id ? "var(--accent)" : "var(--border)"}`,
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {board.isPending ? (
            <p className="m-0 text-sm" style={{ color: "var(--dim)" }}>
              Loading the board…
            </p>
          ) : board.isError ? (
            <p className="m-0 text-sm" style={{ color: "var(--danger)" }} role="alert">
              The board didn't load — pull to retry in a moment.
            </p>
          ) : standingsMode === "weekly" ? (
            weeklyStandings.length === 0 ? (
              <p className="m-0 text-sm" style={{ color: "var(--dim)" }}>
                No credits yet this week.
              </p>
            ) : (
              <div>
                {weeklyStandings.map((person, idx) => {
                  const isMe =
                    (fcUser && person.fid === fcUser.fid) ||
                    (myPerson !== null && person.key === myPerson.key && myPerson.key !== "me");
                  return (
                    <div
                      key={person.key}
                      className="flex items-center gap-2.5 py-2"
                      style={{
                        borderTop: idx === 0 ? "none" : "1px solid var(--border)",
                        background: isMe ? "var(--surface-alt)" : "transparent",
                        borderRadius: isMe ? 10 : 0,
                        paddingLeft: isMe ? 6 : 0,
                        paddingRight: isMe ? 6 : 0,
                      }}
                    >
                      <span
                        className="w-[26px] h-[26px] flex-none rounded-full flex items-center justify-center text-xs font-extrabold"
                        style={{
                          background: idx < 3 ? "var(--gold-coin)" : "var(--bg)",
                          color: idx < 3 ? "#5C3D00" : "var(--dim)",
                        }}
                      >
                        {idx + 1}
                      </span>
                      <ProfileLink
                        fid={person.fid}
                        username={person.username}
                        name={personName(person.displayName, person.username, person.fid)}
                        className="flex items-center gap-2.5 flex-1 min-w-0"
                      >
                        <Avatar
                          name={personName(person.displayName, person.username, person.fid)}
                          pfpUrl={person.pfpUrl}
                          size={34}
                        />
                        <span className="flex-1 min-w-0">
                          <b
                            className="block text-sm leading-snug"
                            style={{
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                            }}
                          >
                            {personName(person.displayName, person.username, person.fid)}
                          </b>
                          <span
                            className="text-xs font-bold block leading-snug"
                            style={{
                              color: "var(--dim)",
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                            }}
                          >
                            {person.received} received · {person.given} given
                          </span>
                        </span>
                      </ProfileLink>
                      <span className="text-right flex-none">
                        <b className="block text-lg leading-none">+{person.gained}</b>
                        <span
                          className="text-[11px] font-extrabold uppercase"
                          style={{ color: "var(--gold)", letterSpacing: "0.04em" }}
                        >
                          this week
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
            )
          ) : standings.length === 0 ? (
            <p className="m-0 text-sm" style={{ color: "var(--dim)" }}>
              No credits yet — the standings start with the first thank-you.
            </p>
          ) : (
            <div>
              {standings.map((person, idx) => {
                const isMe =
                  (fcUser && person.fid === fcUser.fid) ||
                  (myPerson !== null && person.key === myPerson.key && myPerson.key !== "me");
                return (
                  <div
                    key={person.key}
                    className="flex items-center gap-2.5 py-2"
                    style={{
                      borderTop: idx === 0 ? "none" : "1px solid var(--border)",
                      background: isMe ? "var(--surface-alt)" : "transparent",
                      borderRadius: isMe ? 10 : 0,
                      paddingLeft: isMe ? 6 : 0,
                      paddingRight: isMe ? 6 : 0,
                    }}
                  >
                    <span
                      className="w-[26px] h-[26px] flex-none rounded-full flex items-center justify-center text-xs font-extrabold"
                      style={{
                        background: idx < 3 ? "var(--gold-coin)" : "var(--bg)",
                        color: idx < 3 ? "#5C3D00" : "var(--dim)",
                      }}
                    >
                      {idx + 1}
                    </span>
                    <ProfileLink
                      fid={person.fid}
                      username={person.username}
                      name={personName(person.displayName, person.username, person.fid)}
                      className="flex items-center gap-2.5 flex-1 min-w-0"
                    >
                      <Avatar
                        name={personName(person.displayName, person.username, person.fid)}
                        pfpUrl={person.pfpUrl}
                        size={34}
                      />
                      <span className="flex-1 min-w-0">
                        <b
                          className="block text-sm leading-snug"
                          style={{
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {personName(person.displayName, person.username, person.fid)}
                        </b>
                        <span
                          className="text-xs font-bold block leading-snug"
                          style={{
                            color: "var(--dim)",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            minWidth: 0,
                          }}
                        >
                          {tierLabelAt(person.score)}
                        </span>
                        <span
                          className="text-xs font-bold block leading-snug"
                          style={{
                            color: "var(--dim)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {person.received} received · {person.given} given
                        </span>
                      </span>
                    </ProfileLink>
                    <span className="text-right flex-none">
                      <b className="block text-lg leading-none">{person.score}</b>
                      <span
                        className="text-[11px] font-extrabold uppercase"
                        style={{ color: "var(--gold)", letterSpacing: "0.04em" }}
                      >
                        credit score
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          <p className="m-0 mt-3 text-sm leading-snug" style={{ color: "var(--dim)" }}>
            <b style={{ color: "var(--text)" }}>The rules (all of them):</b> Scores only go up.
            There are no deductions, no penalties, and no way to lose points — not for being late,
            not for anything. The only way to climb is to be kind or be thanked. Yes, giving counts
            too, because givers should win as well.
          </p>
        </section>

        </div>

        {/* ===== Feed tab: the Recent Kindness feed only ===== */}
        <div style={{ display: activeTab === "feed" ? undefined : "none" }}>
        {/* Recent kindness feed */}
        <div className="flex items-baseline justify-between mt-5 mb-2 px-0.5">
          <h2 className="text-[17px] font-extrabold m-0">Recent kindness</h2>
          <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
            {board.data ? `${board.data.totalCredits} ${board.data.totalCredits === 1 ? "credit" : "credits"}` : ""}
          </span>
        </div>
        {board.isPending ? (
          <p className="text-sm px-0.5" style={{ color: "var(--dim)" }}>
            Loading the feed…
          </p>
        ) : credits.length === 0 ? (
          <div
            className="rounded-2xl px-3.5 py-5 text-center text-sm"
            style={{ background: "var(--surface)", border: "1px dashed var(--border)", color: "var(--dim)" }}
          >
            No kindness yet. Fix that on the Give tab — it takes ten seconds.
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {credits.map((credit) => {
              const cat = categoryMeta(creditCategories(credit)[0]!);
              const mine = isMyCredit(credit);
              const giverName = personName(credit.giverDisplayName, credit.giverUsername, credit.giverFid);
              const recipientName = personName(
                credit.recipientDisplayName,
                credit.recipientUsername,
                credit.recipientFid,
              );
              const recipientScore = scoreOfRecipient(credit);
              return (
                <article
                  key={credit.id}
                  className="rounded-2xl px-3.5 py-3"
                  style={{
                    background: "var(--surface)",
                    border: `1px solid ${mine ? "var(--accent)" : "var(--border)"}`,
                  }}
                >
                  <div className="flex items-center gap-x-2 gap-y-1 flex-wrap text-[15px] leading-snug">
                    <ProfileLink
                      fid={credit.giverFid}
                      username={credit.giverUsername}
                      name={giverName}
                      className="inline-flex items-center gap-2.5 min-w-0"
                    >
                      <Avatar name={giverName} pfpUrl={credit.giverPfpUrl} size={36} />
                      <b>{giverName}</b>
                    </ProfileLink>
                    <span>thanked</span>
                    <ProfileLink
                      fid={credit.recipientFid}
                      username={credit.recipientUsername}
                      name={recipientName}
                      className="inline-flex min-w-0"
                    >
                      <b>{recipientName}</b>
                    </ProfileLink>
                    <Heart
                      size={17}
                      className="ml-auto flex-none"
                      style={{ color: "var(--gold-coin)" }}
                      fill="currentColor"
                      aria-hidden="true"
                    />
                  </div>
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-extrabold mt-2"
                    style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
                  >
                    <cat.Icon size={13} strokeWidth={2.5} />
                    {creditCategoryLabel(credit)}
                    {credit.kind === "tip" && credit.tipAmount && credit.tipToken
                      ? ` · ${credit.tipAmount} ${credit.tipToken}`
                      : ""}
                  </span>
                  {credit.note ? (
                    <p className="m-0 mt-2 text-[15px] leading-snug">“{credit.note}”</p>
                  ) : null}
                  <div
                    className="flex items-center gap-3 flex-wrap mt-2 text-xs font-bold"
                    style={{ color: "var(--dim)" }}
                  >
                    <span>{relativeTime(credit.createdAt)}</span>
                    {recipientScore !== null ? <span>★ {recipientName}: {recipientScore}</span> : null}
                    {credit.txHash ? (
                      <a
                        href={`https://basescan.org/tx/${credit.txHash}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 underline"
                        style={{ color: "var(--accent)" }}
                      >
                        View on Basescan <ExternalLink size={11} />
                      </a>
                    ) : null}
                    {mine === "gave" && credit.kind === "credit" ? (
                      <button
                        type="button"
                        className="underline font-extrabold"
                        style={{ color: "var(--accent)", minHeight: 32 }}
                        onClick={() => {
                          void composeCast(castTextFor(credit)).then(() =>
                            showToast("Opening the Farcaster composer…"),
                          );
                        }}
                      >
                        Cast it
                      </button>
                    ) : null}
                    {mine === "got" && credit.kind === "credit" ? (
                      <button
                        type="button"
                        className="underline font-extrabold"
                        style={{ color: "var(--accent)", minHeight: 32 }}
                        onClick={() => {
                          void composeCast(castTextFor(credit)).then(() =>
                            showToast("Opening the Farcaster composer…"),
                          );
                        }}
                      >
                        Share the thanks
                      </button>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        )}

        </div>

        {/* ===== Pot tab, part 2: Most thanked, below the pot card ===== */}
        <div style={{ display: activeTab === "pot" ? undefined : "none" }}>
        {/* Most thanked this week */}
        <section
          className="rounded-2xl p-3.5 mb-3"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
          aria-label="Most thanked this week"
        >
          <h2 className="text-[15px] font-extrabold m-0 mb-2.5 flex items-center gap-2">
            <Heart size={16} strokeWidth={2.6} style={{ color: "var(--accent)" }} fill="currentColor" />
            Most thanked this week
          </h2>
          <div>
            {mostThanked.length ? (
              mostThanked.map((t, idx) => (
                <div
                  key={t.key}
                  className="flex items-center gap-2.5 py-2"
                  style={{ borderTop: idx === 0 ? "none" : "1px solid var(--border)" }}
                >
                  <ProfileLink
                    fid={t.fid}
                    username={t.username}
                    name={personName(t.displayName, t.username, t.fid)}
                    className="flex items-center gap-2.5 flex-1 min-w-0"
                  >
                    <Avatar
                      name={personName(t.displayName, t.username, t.fid)}
                      pfpUrl={t.pfpUrl}
                      size={34}
                    />
                    <span className="flex-1 min-w-0">
                      <b
                        className="block text-sm leading-snug"
                        style={{
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {personName(t.displayName, t.username, t.fid)}
                      </b>
                      <span
                        className="text-xs font-bold block leading-snug"
                        style={{
                          color: "var(--dim)",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {t.count} received ·{" "}
                        {t.fid !== null ? (mostThankedGiven.get(t.fid) ?? 0) : 0} given
                      </span>
                    </span>
                  </ProfileLink>
                  <b className="flex-none text-lg leading-none">×{t.count}</b>
                </div>
              ))
            ) : (
              <span className="text-sm" style={{ color: "var(--dim)" }}>
                Nobody yet — be the first to thank someone
              </span>
            )}
          </div>
          <p className="m-0 mt-2.5 text-sm" style={{ color: "var(--dim)" }}>
            Not a leaderboard — just who's been getting thanked lately. Real credits from the last 7
            days.
          </p>
        </section>
        </div>

        <p className="mt-5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          Every credit lives on the shared board — everyone sees the same feed, standings, and
          scores. On-chain tips are real transfers from your own wallet on Base; a tip counts only
          after its transaction confirms.
        </p>
      </div>

      {/* Bottom tab bar — fixed, thumb-reachable, safe-area aware.
          Panels stay mounted (display:none), so switching never
          reloads the board or loses form state. */}
      <nav
        aria-label="App sections"
        className="fixed bottom-0 inset-x-0 z-40"
        style={{
          background: "var(--surface)",
          borderTop: "1px solid var(--border)",
          // Lift the tappable row clear of the iPhone home-indicator
          // zone: the safe-area inset PLUS a fixed 12px, so the bar
          // sits visibly higher even where the inset is 0. (The
          // pb-safe class this nav carried before is not defined in
          // any stylesheet — the bar was getting no safe-area
          // padding at all, which is why the tabs sat in the
          // home-gesture zone.)
          paddingBottom: "calc(env(safe-area-inset-bottom) + 12px)",
        }}
      >
        <div className="mx-auto max-w-[540px] grid grid-cols-4">
          {(
            [
              { id: "give", label: "Give", Icon: Heart },
              { id: "pot", label: "Pot", Icon: Gift },
              { id: "feed", label: "Feed", Icon: Rss },
              { id: "standings", label: "Standings", Icon: Trophy },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => switchTab(id)}
                aria-current={active ? "page" : undefined}
                aria-label={`${label} tab`}
                className="flex flex-col items-center justify-center gap-0.5 py-3"
                style={{ color: active ? "var(--accent)" : "var(--dim)", minHeight: 60 }}
              >
                <Icon
                  size={21}
                  strokeWidth={active ? 2.6 : 2.2}
                  fill={id === "give" && active ? "currentColor" : "none"}
                  aria-hidden="true"
                />
                <span
                  className="text-[11px] leading-tight"
                  style={{ fontWeight: active ? 800 : 600 }}
                >
                  {label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      {toast ? (
        <div
          role="status"
          className="fixed left-1/2 -translate-x-1/2 bottom-safe-offset-24 z-50 max-w-[92vw] rounded-full px-4 py-2.5 text-sm font-bold text-white shadow-lg text-center"
          style={{ background: "var(--plum-deep)" }}
        >
          {toast}
        </div>
      ) : null}
    </div>
  );
}
