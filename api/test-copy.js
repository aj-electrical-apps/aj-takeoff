import { list, put, del } from "@vercel/blob";
import { whoIs, has, same } from "../lib/session.js";
import { isLiveStore, isTestStore, notCopied, hostOf, TEST_STORE } from "../lib/testcopy.js";

/* The test app's copy of the live app (v268, Jonathan 2026-12-25: "we need to have the test app so it has everything the
   main app has so i can actually test it before it goes live").

   One way only, live -> test. The same file runs in both places:
   - On the live app it only LISTS the real store's files (names, sizes, dates and public addresses), and only for a caller
     holding TEST_COPY_KEY (a Vercel environment variable nobody needs to remember, set for Production and Preview). It
     never writes, moves or deletes anything. The Drive helper's address and key, Bid inbox and watched folders are left
     out of the list, so the test app can't reach the real Drive helper.
   - On a test link (store "aj-takeoff-TEST-only") an Admin presses "Refresh from the live app". Each press of a step copies
     what changed for up to about 4 minutes and says how much is left, so the app calls it again until it's done.
     Afterwards the test store holds the same people, passwords, positions, settings, jobs, sheets, notes and change
     orders as live; anything made only in the test app is wiped, except the test app's own Drive helper settings.
     Each folder's files are copied oldest first, so "the newest file counts" still picks the same file as live.
     Saved files that point at the live store's web address are pointed at the test store instead.
   - Before the first copy has finished (nobody can sign in to the test app yet) the step needs no sign-in; the test link
     is still behind the Vercel sign-in. After that, only an Admin of the test app can refresh it.

   GET  ?op=list[&cursor=]  (live, with the x-test-copy-key header) -> { host, blobs: [{ p, u, s, t }], cursor }
   GET  ?op=status          (test) -> { test: true, done, at, by, files, running }
   POST ?op=step            (test) -> { done, left, copied, deleted, files } */

const LIVE = "https://aj-commercial-takeoff.vercel.app";
const STATE = "team/testcopy/state.json";
const H = { "Cache-Control": "no-store" };
const bad = (error, status = 400) => Response.json({ error }, { status, headers: H });
const keyOk = request => { const k = String(process.env.TEST_COPY_KEY || "").trim(); return k.length >= 24 && same(String(request.headers.get("x-test-copy-key") || "").trim(), k); };
const dirOf = p => p.slice(0, p.lastIndexOf("/") + 1);

async function listAll(prefix) {
  const out = [];
  let cursor;
  do {
    const r = await list({ prefix, limit: 1000, cursor });
    out.push(...r.blobs);
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  return out;
}

// ---- live: list the real store, read only
async function liveList(request) {
  if (!keyOk(request)) return bad("Not allowed.", 403);
  const cursor = new URL(request.url).searchParams.get("cursor") || undefined;
  const r = await list({ limit: 1000, cursor });
  const blobs = r.blobs.filter(b => !notCopied(b.pathname)).map(b => ({ p: b.pathname, u: b.url, s: b.size, t: new Date(b.uploadedAt).getTime() }));
  const host = r.blobs.length ? new URL(r.blobs[0].url).hostname : "";
  return Response.json({ host, blobs, cursor: r.hasMore ? r.cursor : null }, { headers: H });
}

// ---- test: the copy
async function readState(all) {
  const b = all.find(x => x.pathname === STATE);
  if (!b) return { m: {} };
  try { const r = await fetch(b.url + "?v=" + Date.now(), { cache: "no-store" }); if (r.ok) { const s = await r.json(); s.m = s.m || {}; return s; } } catch (e) {}
  return { m: {} };
}
const saveState = s => put(STATE, JSON.stringify(s), { access: "public", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json", cacheControlMaxAge: 60 });

async function fromLive() {
  const key = String(process.env.TEST_COPY_KEY || "").trim();
  if (key.length < 24) throw new Error("The test app's copy key (TEST_COPY_KEY) isn't set in Vercel yet.");
  const out = []; let host = "", cursor = "";
  for (let i = 0; i < 200; i++) {
    const r = await fetch(`${LIVE}/api/test-copy?op=list${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`, { headers: { "x-test-copy-key": key }, cache: "no-store" });
    if (!r.ok) throw new Error(r.status === 404 ? "The live app doesn't have the copy step yet (it comes with v268)." : r.status === 403 ? "The live app turned the copy key down. TEST_COPY_KEY must be the same for Production and Preview in Vercel." : "Couldn't reach the live app (" + r.status + ").");
    const o = await r.json();
    out.push(...o.blobs); host = host || o.host;
    if (!o.cursor) break;
    cursor = o.cursor;
  }
  return { blobs: out, host };
}

async function copyOne(b, liveHost, testHost) {
  const r = await fetch(b.u + (b.u.includes("?") ? "&" : "?") + "tc=" + b.t, { cache: "no-store" });
  if (!r.ok) throw new Error("Couldn't read " + b.p + " (" + r.status + ")");
  const type = r.headers.get("content-type") || "application/octet-stream";
  let body;
  if (/\.json$/i.test(b.p) || /json|^text\//i.test(type)) {
    const t = await r.text();
    body = liveHost ? t.split(liveHost).join(testHost) : t; // point saved links at the test store's copy
  } else body = Buffer.from(await r.arrayBuffer());
  const size = typeof body === "string" ? Buffer.byteLength(body) : body.length;
  await put(b.p, body, { access: "public", addRandomSuffix: false, allowOverwrite: true, contentType: type, cacheControlMaxAge: 60, multipart: size > 20 * 1024 * 1024 });
}

async function step(request) {
  const start = Date.now();
  const all = await listAll("");
  const st = await readState(all);
  if (st.done) {
    const who = await whoIs(request);
    if (!has(who, "admin")) return bad("Only an Admin of the test app can refresh it from the live app.", 403);
    st.who = who.n;
  }
  if (st.running && start - st.running < 280000) return Response.json({ busy: true, error: "A refresh is already running. Wait a few minutes." }, { status: 409, headers: H });
  st.running = start; await saveState(st);
  try {
    const live = await fromLive();
    const testHost = hostOf(process.env.BLOB_STORE_ID || TEST_STORE);
    const liveMap = new Map(live.blobs.map(b => [b.p, b])), testMap = new Map(all.map(b => [b.pathname, b]));
    // 1. anything made only in the test app goes (except its own Drive helper settings and the copy's notes)
    const gone = all.filter(b => !liveMap.has(b.pathname) && !notCopied(b.pathname)).map(b => b.url);
    for (let i = 0; i < gone.length; i += 200) await del(gone.slice(i, i + 200));
    // 2. what to copy, folder by folder, oldest first. Once one file in a folder needs copying, every newer one in that
    //    folder is copied again after it, so the newest file there is still the newest.
    const need = b => { const m = st.m[b.p], t = testMap.get(b.p); return !m || m[0] !== b.t || !t || new Date(t.uploadedAt).getTime() > m[1] + 15000; };
    const dirs = new Map();
    live.blobs.forEach(b => { const d = dirOf(b.p); if (!dirs.has(d)) dirs.set(d, []); dirs.get(d).push(b); });
    const queue = [];
    for (const [d, bl] of dirs) {
      bl.sort((a, b) => a.t - b.t || (a.p < b.p ? -1 : 1));
      const i = bl.findIndex(need);
      if (i >= 0) queue.push({ d, files: bl.slice(i) });
    }
    // people, positions and settings first, so signing in works as soon as possible
    queue.sort((a, b) => (b.d.startsWith("team/admin/") - a.d.startsWith("team/admin/")) || a.files.length - b.files.length);
    let left = queue.reduce((n, q) => n + q.files.length, 0), copied = 0;
    const errors = [], deadline = start + 230000;
    const worker = async () => {
      for (let q; (q = queue.shift());) {
        for (let k = 0; k < q.files.length; k++) {
          if (Date.now() > deadline) { queue.unshift({ d: q.d, files: q.files.slice(k) }); return; }
          const b = q.files[k];
          try { await copyOne(b, live.host, testHost); st.m[b.p] = [b.t, Date.now()]; copied++; left--; }
          catch (e) { errors.push(String(e.message || e)); delete st.m[b.p]; left -= q.files.length - k; break; } // try this folder again next time
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    for (const p of Object.keys(st.m)) if (!liveMap.has(p)) delete st.m[p];
    const done = left <= 0 && !errors.length;
    if (done) { st.done = true; st.at = new Date().toISOString(); st.by = st.who || "first copy"; st.files = live.blobs.length; }
    st.running = 0; delete st.who;
    await saveState(st);
    return Response.json({ done, left: Math.max(0, left), copied, deleted: gone.length, files: live.blobs.length, errors: errors.slice(0, 5) }, { headers: H });
  } catch (e) {
    st.running = 0; delete st.who; await saveState(st).catch(() => {});
    return bad(String(e.message || e), 502);
  }
}

async function handler(request) {
  try {
    const op = new URL(request.url).searchParams.get("op") || "status";
    if (isLiveStore()) return op === "list" && request.method === "GET" ? liveList(request) : bad("Not on the live app.", 404);
    if (!isTestStore()) return bad("This only works on the test app.", 404);
    if (op === "status") {
      const all = await list({ prefix: STATE, limit: 5 });
      const st = await readState(all.blobs);
      return Response.json({ test: true, done: !!st.done, at: st.at || "", by: st.by || "", files: st.files || 0, running: !!(st.running && Date.now() - st.running < 280000) }, { headers: H });
    }
    if (op === "step" && request.method === "POST") return step(request);
    return bad("Unknown step.");
  } catch (e) { return bad(String(e.message || e), 500); }
}
export const GET = handler;
export const POST = handler;
