// NS Kindness Credits — Farcaster mini app webhook.
//
// POST /api/webhook — the webhookUrl in public/.well-known/farcaster.json.
// Farcaster clients (Warpcast etc.) POST mini app lifecycle events here
// as a JSON Farcaster Signature envelope:
//
//   { header: base64url JSON { fid, type, key },
//     payload: base64url JSON { event, notificationDetails? },
//     signature: base64url }
//
// Events handled (the token store lives in the SAME shared doc as the
// board — see mutateDoc in api/actions.js, keyed by fid):
//   miniapp_added / frame_added       → store token + url from
//                                       notificationDetails, when present
//   notifications_enabled             → store / update token + url
//   notifications_disabled            → delete the stored token
//   miniapp_removed / frame_removed   → delete the stored token
//
// Only the signed envelope shape is accepted — there is no plain
// decoded form. Valid event posts always answer 200 — a non-200 makes
// the client retry the event. Malformed posts (no fid, no event)
// answer 400.
//
// Trust boundary: the envelope is decoded but its JFS signature is
// not verified against the Farcaster key registry — that check needs
// a hub/Neynar lookup this deployment has no key for. Instead, a
// notification URL is stored (and later sent to) only when it is an
// https URL on Farcaster's own notification endpoint host,
// api.farcaster.xyz (the host in the mini app specification's
// notificationDetails example; see isNotificationUrl in
// api/actions.js). A forged event therefore cannot redirect a
// member's notifications — or their token — to an attacker-controlled
// host; the worst it can do is register the genuine endpoint (with a
// token that endpoint itself rejects) or delete a token. Credits and
// identity are unaffected either way (writes require a server-verified
// Quick Auth token in api/actions.js).

import { mutateDoc, applyNotificationEvent, notificationEventSettled, isNotificationUrl } from "./actions.js";

function b64urlJson(part) {
  try {
    return JSON.parse(Buffer.from(String(part), "base64url").toString("utf8"));
  } catch (e) {
    return null;
  }
}

// Pulls { fid, event, details } out of the signed envelope body.
// Returns null when the envelope yields no usable fid + event.
function decodeEvent(body) {
  if (!body || typeof body !== "object") return null;
  if (typeof body.header !== "string" || typeof body.payload !== "string") return null;
  const header = b64urlJson(body.header);
  const payload = b64urlJson(body.payload);
  let fid = null;
  let event = null;
  let details = null;
  if (header && Number.isInteger(Number(header.fid)) && Number(header.fid) > 0) {
    fid = Number(header.fid);
  }
  if (payload && typeof payload.event === "string") event = payload.event;
  const raw = payload ? payload.notificationDetails : null;
  if (raw && typeof raw === "object") details = raw;
  if (fid === null || !event) return null;

  let cleanDetails;
  if (
    details &&
    typeof details.token === "string" &&
    details.token.length > 0 &&
    details.token.length <= 4096 &&
    typeof details.url === "string" &&
    details.url.length <= 1024 &&
    isNotificationUrl(details.url)
  ) {
    cleanDetails = { token: details.token, url: details.url };
  }
  return { fid, event, details: cleanDetails };
}

export default async (req, res) => {
  try {
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed." });
    }
    const decoded = decodeEvent(req.body || {});
    if (!decoded) {
      return res.status(400).json({ error: "Malformed webhook event." });
    }
    // Write through mutateDoc, like every other change to the
    // shared doc: the token store lives in the same doc as the
    // credits, so a load-modify-save from a stale snapshot here
    // could erase a fresh credit just as surely as a stale credit
    // write could. No-op events settle immediately without a save.
    // A write that can't be confirmed throws → 500 → the client
    // retries the event, which is the honest outcome.
    await mutateDoc(
      (doc) =>
        notificationEventSettled(doc, decoded.fid, decoded.event, decoded.details)
          ? true
          : null,
      (doc) => {
        applyNotificationEvent(doc, decoded.fid, decoded.event, decoded.details);
        return true;
      }
    );
    return res.status(200).json({ ok: true });
  } catch (e) {
    const message = e && e.message ? e.message : "Something went wrong — try again.";
    return res.status(500).json({ error: message });
  }
};
