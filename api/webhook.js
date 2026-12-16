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
// board — see loadDoc/saveDoc in api/actions.js, keyed by fid):
//   miniapp_added / frame_added       → store token + url from
//                                       notificationDetails, when present
//   notifications_enabled             → store / update token + url
//   notifications_disabled            → delete the stored token
//   miniapp_removed / frame_removed   → delete the stored token
//
// A plain decoded shape ({ fid, event, notificationDetails }) is also
// accepted so the handler can be exercised without an envelope.
// Valid event posts always answer 200 — a non-200 makes the client
// retry the event. Malformed posts (no fid, no event) answer 400.
//
// Note: the envelope is decoded but its signature is not verified
// against the Farcaster key registry — that check needs a hub/Neynar
// lookup this deployment has no key for. The worst a forged event can
// do is add/replace/remove a notification token; credits and identity
// are unaffected (writes still require a server-verified Quick Auth
// token in api/actions.js).

import { loadDoc, saveDoc, applyNotificationEvent } from "./actions.js";

function b64urlJson(part) {
  try {
    return JSON.parse(Buffer.from(String(part), "base64url").toString("utf8"));
  } catch (e) {
    return null;
  }
}

// Pulls { fid, event, details } out of either body shape. Returns null
// when neither shape yields a usable fid + event.
function decodeEvent(body) {
  if (!body || typeof body !== "object") return null;
  let fid = null;
  let event = null;
  let details = null;

  if (typeof body.header === "string" && typeof body.payload === "string") {
    const header = b64urlJson(body.header);
    const payload = b64urlJson(body.payload);
    if (header && Number.isInteger(Number(header.fid)) && Number(header.fid) > 0) {
      fid = Number(header.fid);
    }
    if (payload && typeof payload.event === "string") event = payload.event;
    const raw = payload ? payload.notificationDetails : null;
    if (raw && typeof raw === "object") details = raw;
  }
  if (fid === null && Number.isInteger(body.fid) && body.fid > 0) fid = body.fid;
  if (event === null && typeof body.event === "string") event = body.event;
  if (details === null && body.notificationDetails && typeof body.notificationDetails === "object") {
    details = body.notificationDetails;
  }
  if (fid === null || !event) return null;

  let cleanDetails;
  if (
    details &&
    typeof details.token === "string" &&
    details.token.length > 0 &&
    details.token.length <= 4096 &&
    typeof details.url === "string" &&
    details.url.length <= 1024 &&
    (details.url.startsWith("https://") ||
      /^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(details.url))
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
    const doc = await loadDoc();
    const changed = applyNotificationEvent(doc, decoded.fid, decoded.event, decoded.details);
    if (changed) await saveDoc(doc);
    return res.status(200).json({ ok: true });
  } catch (e) {
    const message = e && e.message ? e.message : "Something went wrong — try again.";
    return res.status(500).json({ error: message });
  }
};
