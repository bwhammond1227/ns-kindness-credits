// Minimal Farcaster mini-app host bridge (same pattern as the sibling
// NS apps).
//
// When this page runs inside a Farcaster client (Warpcast /
// farcaster.com), the host exposes the signed-in user's context to the
// iframe. The official @farcaster/miniapp-sdk speaks to that host with
// comlink RPC over postMessage; the SDK package can't be bundled here
// (its dependency tree pins a second zod major), so this module speaks
// the same wire protocol directly for context + ready, and lazily loads
// the official SDK script for the parts that need it (Quick Auth
// tokens, composeCast, the wallet's Ethereum provider).
//
// The context read is display-only (it labels the "signed in as" line
// and finds the viewer's own row on the board). Identity for writes
// comes from a Quick Auth token the server verifies — the context
// username is never sent as proof of who is calling.
//
// Outside a Farcaster host no host answers and detection times out;
// the app then shows the public board read-only, because giving a
// credit requires a verified Farcaster sign-in (production has no
// fallback identity).

export interface FarcasterUser {
  fid: number;
  username: string;
  displayName?: string;
  pfpUrl?: string;
  // Whether the viewer has already added this mini app in their
  // Farcaster client (context.client.added), when the host reports it.
  // The "get notified" prompt hides itself for members who added it.
  added?: boolean;
}

type WireValue = { type?: string; value?: unknown };

interface HostWindow {
  ReactNativeWebView?: { postMessage: (message: string) => void };
}

const pending = new Map<string, (value: unknown) => void>();
let listenerInstalled = false;
let transport: "webview" | "iframe" | null = null;

function makeId(): string {
  return new Array(4)
    .fill(0)
    .map(() => Math.floor(Math.random() * Number.MAX_SAFE_INTEGER).toString(16))
    .join("-");
}

function hostWindow(): HostWindow {
  return window as unknown as HostWindow;
}

function postToHost(message: Record<string, unknown>): void {
  if (transport === "webview") {
    hostWindow().ReactNativeWebView?.postMessage(JSON.stringify(message));
  } else {
    window.parent.postMessage(message, "*");
  }
}

function handleHostMessage(data: unknown): void {
  if (!data || typeof data !== "object") return;
  const msg = data as { id?: unknown; value?: unknown };
  if (typeof msg.id !== "string") return;
  const resolve = pending.get(msg.id);
  if (!resolve) return;
  pending.delete(msg.id);
  const wire = msg.value as WireValue | undefined;
  // Unwrap one comlink RAW layer when present; tolerate a bare value too.
  resolve(wire && typeof wire === "object" && "value" in wire ? wire.value : msg.value);
}

function ensureListener(): void {
  if (listenerInstalled) return;
  listenerInstalled = true;
  window.addEventListener("message", (event) => {
    if (transport === "iframe" && event.source !== window.parent) return;
    handleHostMessage(event.data);
  });
  // React Native WebView hosts deliver host messages as document events.
  document.addEventListener("FarcasterFrameCallback", (event) => {
    handleHostMessage((event as MessageEvent).data);
  });
}

function hostCall(message: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  ensureListener();
  const id = makeId();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve(undefined);
    }, timeoutMs);
    pending.set(id, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
    try {
      postToHost({ id, ...message });
    } catch {
      clearTimeout(timer);
      pending.delete(id);
      resolve(undefined);
    }
  });
}

// Set once detectFarcasterUser has actually heard back from a
// Farcaster host with a signed-in user. Profile links consult this:
// inside a client they intercept the tap and use the SDK's native
// profile view; outside, they leave the anchor alone so it opens the
// profile URL in a new tab exactly like a normal link.
let hostDetected = false;
export function isInFarcasterHost(): boolean {
  return hostDetected;
}

/**
 * Detects the Farcaster user viewing this app, or returns null when the
 * app is not running inside a Farcaster host. Also sends the host the
 * `ready` signal that dismisses the mini-app splash screen.
 */
export async function detectFarcasterUser(timeoutMs = 1500): Promise<FarcasterUser | null> {
  if (typeof window === "undefined") return null;
  if (hostWindow().ReactNativeWebView) {
    transport = "webview";
  } else if (window.parent !== window) {
    transport = "iframe";
  } else {
    return null;
  }

  const raw = await hostCall({ type: "GET", path: ["context"] }, timeoutMs);
  // Tell the host the app has loaded (dismisses its splash screen).
  // Awaited only briefly; a host that never answers must not block the
  // fallback UI.
  await hostCall(
    { type: "APPLY", path: ["ready"], argumentList: [{ type: "RAW", value: {} }] },
    600,
  );

  const context = raw as
    | {
        user?: { fid?: unknown; username?: unknown; displayName?: unknown; pfpUrl?: unknown };
        client?: { added?: unknown };
      }
    | undefined;
  const user = context?.user;
  if (!user || typeof user.fid !== "number") return null;
  if (typeof user.username !== "string" || user.username.trim() === "") return null;
  hostDetected = true;
  return {
    fid: user.fid,
    username: user.username.replace(/^@/, ""),
    displayName: typeof user.displayName === "string" ? user.displayName : undefined,
    pfpUrl: typeof user.pfpUrl === "string" ? user.pfpUrl : undefined,
    added: context?.client?.added === true,
  };
}

// ----- Official SDK (lazily loaded) for Quick Auth, compose, wallet -----

export interface EthProvider {
  request: (args: { method: string; params?: unknown }) => Promise<unknown>;
}

type MiniAppSdk = {
  quickAuth?: { getToken?: () => Promise<{ token: string }> };
  actions?: {
    composeCast?: (args: { text: string; embeds?: string[] }) => unknown;
    addMiniApp?: () => Promise<unknown>;
    addFrame?: () => Promise<unknown>;
    viewProfile?: (args: { fid: number }) => unknown;
    openUrl?: (url: string) => unknown;
    ready?: () => unknown;
  };
  wallet?: { getEthereumProvider?: () => Promise<EthProvider | null | undefined> };
};
type SdkWindow = Window & {
  miniapp?: { sdk?: MiniAppSdk };
  sdk?: MiniAppSdk;
  farcaster?: { sdk?: MiniAppSdk };
  ethereum?: EthProvider;
};

function findSdk(): MiniAppSdk | null {
  const w = window as SdkWindow;
  // The official SDK's UMD bundle exposes its module namespace as the
  // global `miniapp`, with the SDK instance at miniapp.sdk — there is
  // no window.sdk. (Verified against the 0.1.8 bundle on jsDelivr.)
  return w.miniapp?.sdk ?? w.sdk ?? w.farcaster?.sdk ?? null;
}

let sdkLoadPromise: Promise<void> | null = null;
function loadMiniAppSdk(): Promise<void> {
  if (!sdkLoadPromise) {
    sdkLoadPromise = new Promise((resolve) => {
      const script = document.createElement("script");
      script.src = "https://cdn.jsdelivr.net/npm/@farcaster/miniapp-sdk@0.1.8/dist/index.min.js";
      script.onload = () => resolve();
      script.onerror = () => resolve();
      document.head.appendChild(script);
    });
  }
  return sdkLoadPromise;
}

async function sdkWith<K extends keyof MiniAppSdk>(key: K): Promise<MiniAppSdk | null> {
  let sdk = findSdk();
  if (!sdk?.[key]) {
    await loadMiniAppSdk();
    sdk = findSdk();
  }
  return sdk?.[key] ? sdk : null;
}

// Farcaster Quick Auth: inside a Farcaster client the SDK issues a
// token the server verifies (signature against Farcaster's JWKS,
// audience pinned to ns-kindness-credits.vercel.app; fid from the
// token's `sub` claim) before it trusts any identity claim. The token
// is cached until shortly before it expires. Outside Farcaster there
// is no token, and the server rejects every write without one.
let qaTokenCache: { token: string; expMs: number } | null = null;
export async function getQuickAuthToken(force = false): Promise<string | null> {
  if (!force && qaTokenCache && Date.now() < qaTokenCache.expMs - 30000) return qaTokenCache.token;
  const sdk = await sdkWith("quickAuth");
  if (!sdk?.quickAuth?.getToken) return null;
  try {
    const res = await sdk.quickAuth.getToken();
    const token = res?.token ?? null;
    if (!token) return null;
    let expMs = Date.now() + 5 * 60000;
    try {
      const payloadPart = token.split(".")[1];
      if (payloadPart) {
        const payload = JSON.parse(
          atob(payloadPart.replace(/-/g, "+").replace(/_/g, "/")),
        ) as { exp?: unknown };
        if (typeof payload.exp === "number") expMs = payload.exp * 1000;
      }
    } catch {
      // keep the 5-minute default
    }
    qaTokenCache = { token, expMs };
    return token;
  } catch {
    return null;
  }
}

// The app's own home URL. Every "Cast it" cast attaches it as an embed
// so the cast renders the NS Kindness Credits mini app card (with its
// launch button) instead of plain text.
export const APP_HOME_URL = "https://ns-kindness-credits.vercel.app/";

// Opens the Farcaster composer with the text and the app attached as an
// embed; falls back to the Warpcast compose URL (same embed via the
// embeds[] parameter) in a plain browser.
export async function composeCast(text: string): Promise<boolean> {
  const sdk = await sdkWith("actions");
  if (sdk?.actions?.composeCast) {
    try {
      await sdk.actions.composeCast({ text, embeds: [APP_HOME_URL] });
      return true;
    } catch {
      // fall through to the web composer
    }
  }
  window.open(
    `https://warpcast.com/~/compose?text=${encodeURIComponent(text)}&embeds[]=${encodeURIComponent(APP_HOME_URL)}`,
    "_blank",
    "noopener",
  );
  return false;
}

// Prompts the viewer to add the mini app to their Farcaster client —
// adding it (with notifications on, the Warpcast default) is what makes
// the client issue a notification token to the app's webhook, so the
// member can be notified when someone thanks them. Resolves true when
// the prompt completed (the app was added); false when the SDK is
// unavailable (outside a Farcaster client) or the viewer declined.
export async function addMiniApp(): Promise<boolean> {
  const sdk = await sdkWith("actions");
  const add = sdk?.actions?.addMiniApp ?? sdk?.actions?.addFrame;
  if (!add) return false;
  try {
    await add();
    return true;
  } catch {
    return false;
  }
}

// ----- Profiles -----

// The public web URL for a Farcaster profile: by username when there
// is one (https://farcaster.xyz/<username>), otherwise Farcaster's
// by-fid profile route. Null only when there's neither — then there
// is no profile to open and callers render the name as plain text.
export function profileUrlFor(
  username: string | null | undefined,
  fid: number | null | undefined,
): string | null {
  if (username) return `https://farcaster.xyz/${username}`;
  if (fid !== null && fid !== undefined) return `https://farcaster.xyz/~/profiles/${fid}`;
  return null;
}

// Races an SDK call against a timeout: a host that never answers (the
// page is framed by something that isn't a Farcaster client) must not
// hang the tap forever — after the timeout the caller falls through
// to the next way of opening the profile.
async function sdkCallWithin(promise: unknown, ms: number): Promise<boolean> {
  try {
    await Promise.race([
      Promise.resolve(promise as Promise<unknown>),
      new Promise((_, reject) => setTimeout(() => reject(new Error("sdk timeout")), ms)),
    ]);
    return true;
  } catch {
    return false;
  }
}

// Opens a member's Farcaster profile. Inside a Farcaster client this
// uses the SDK's native viewProfile (by fid) when available, falling
// back to opening the profile URL through the SDK's openUrl. Outside
// a client (or if the SDK never answers) it opens the profile URL in
// a new tab. Resolves false only when there is no profile to open.
export async function openFarcasterProfile(args: {
  fid: number | null;
  username: string | null;
}): Promise<boolean> {
  const url = profileUrlFor(args.username, args.fid);
  const sdk = await sdkWith("actions");
  if (sdk?.actions?.viewProfile && args.fid !== null) {
    if (await sdkCallWithin(sdk.actions.viewProfile({ fid: args.fid }), 2000)) return true;
  }
  if (sdk?.actions?.openUrl && url) {
    if (await sdkCallWithin(sdk.actions.openUrl(url), 2000)) return true;
  }
  if (url) {
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }
  return false;
}

// The wallet provider for on-chain tips: the Farcaster wallet inside a
// Farcaster client, or an injected browser wallet (MetaMask, Coinbase
// Wallet, Rabby) outside one.
export async function getEthereumProvider(): Promise<EthProvider | null> {
  const sdk = await sdkWith("wallet");
  if (sdk?.wallet?.getEthereumProvider) {
    try {
      const provider = await sdk.wallet.getEthereumProvider();
      if (provider) return provider;
    } catch {
      // fall through to an injected provider
    }
  }
  return (window as SdkWindow).ethereum ?? null;
}
