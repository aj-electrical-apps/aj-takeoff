import { whoIs, has } from "../lib/session.js";
import { loadDrive, saveDrive } from "../lib/team-store.js";
import { canAi } from "../lib/ai.js";
import { list, put } from "@vercel/blob";
import { createHash } from "node:crypto";

/* ---------- v243 New job from a Drive folder (Jonathan 2026-12-08: "add a new job to the app ... pull it from drive folder and put it in
   and label the drawings and start the take offs and start the RFI process").
   Google Drive is read through a small Google Apps Script that an Admin pastes into script.google.com once and deploys as a web app
   ("Execute as: Me"). It only lists a folder's PDFs and hands back pieces of a file; it can't change anything. The app never talks to it
   directly: this file keeps its address and key (team/admin/drive-*.json) and passes each request along, so the key stays on the server.
   No Google Cloud project, OAuth client or API key is needed.
   GET ?op=status                      -> { set, by, at, email }
   GET ?op=list&folder=<link or id>    -> { name, files: [{ id, name, size, path, at }] }   PDFs in the folder and its subfolders
   GET ?op=get&id=<file id>&start=<n>  -> the file's bytes from n (about 4 MB a piece; header X-Drive-N = bytes sent)
   POST { op: "set", url, key }        Admin only: checks the helper answers, then saves it
   POST { op: "clear" }                Admin only
   v245 Bid inbox (Jonathan 2026-12-14: "I need a system that is doing everything possible without my direct hands on"): one Drive
   folder, each folder inside it (or loose PDF) is one bid. The app on an office computer starts a job for each new one.
   GET ?op=inbox                       -> { inbox: { id, name, on, auto, ai } | null, bids: [{ key, name, files, newest, claim }] }
   POST { op: "inbox", folder, on, auto, ai }  Admin only: the inbox folder and its switches (folder "" = no inbox)
   POST { op: "claim", key, name, state: "start" | "done" | "fail" | "skip", job }  who started which bid (team/inbox/<key>.json);
        "start" fails with 409 when another computer already started it (one left "start" for 3 hours counts as stopped)
   v248 watched job folders (Jonathan 2026-12-14: "can you auto update folders?"): a job started from a Drive folder by hand keeps its
   folder watched, like a Bid inbox job: an office computer brings in a new addendum / scope letter dropped in it later.
   GET ?op=watches                     -> { watches: [{ job, folder, name, jobName, on, since, by, at }] }   (team/watch/<job>.json)
   POST { op: "watch", job, folder, name, jobName, on, since }  turn watching a job's folder on or off
   v267 job folders shared with another Claude (Jonathan 2026-12-25: "Another Claude manages my Google Drive job folders. It will send
   sub pricing and drawings to AJ Takeoff and file what comes back, through a shared Drive folder"). Two folders, set inside the
   helper script itself so nothing here can point it anywhere else: To App (read only; one subfolder per job, its name starts with
   the job number, like "26-014 Job name") and From App (the app only ADDS files there: proposal PDFs, pricing files, status files;
   it never reads, renames, overwrites or deletes anything). The helper refuses to read anything inside From App.
   GET ?op=toapp                       -> { jf, files: [{ id, name, size, at, mime, folder, fid, no, path }], marks: { <file id>: rec }, links: { <folder id>: { job, no } } }
   POST { op: "toapp-link", folder, job, no, name }   remember which job a To App folder (by Drive ID) belongs to; the first match stays
   POST { op: "toapp-mark", file, state: "start" | "done" | "fail" | "skip", name, job, why }   team/toapp/<file id>.json
   POST { op: "jobfolders", on }       Admin only: pause or restart reading To App
   Saving into From App is api/drive-out.js (people who make proposals can use it). */
const H = { "Cache-Control": "no-store" };
const bad = (error, status = 400) => Response.json({ error }, { status, headers: H });
const who0 = { id: "open", n: "Office", r: "admin", p: "admin" };
const PIECE = 4000000;
export const folderId = s => { s = String(s || "").trim(); const m = /\/folders\/([\w-]{10,})/.exec(s) || /[?&]id=([\w-]{10,})/.exec(s) || /^([\w-]{10,})$/.exec(s); return m ? m[1] : ""; };
const okUrl = u => /^https:\/\/script\.google(usercontent)?\.com\/[\w/.\-?=&%]+$/.test(String(u || ""));
export async function ask(conf, params) {
  const u = new URL(conf.url); Object.entries({ ...params, key: conf.key }).forEach(([k, v]) => u.searchParams.set(k, String(v)));
  let r;
  try { r = await fetch(u, { redirect: "follow", cache: "no-store" }); } catch (e) { throw new Error("Couldn't reach the Drive helper. Check its web address on the Admin page."); }
  const t = await r.text(); let o;
  try { o = JSON.parse(t); } catch (e) { throw new Error(/accounts\.google\.com|ServiceLogin/i.test(t) ? "Google asked for a sign-in. In the Drive helper's deployment, Who has access must be Anyone." : "The Drive helper didn't answer right. Check its web address on the Admin page."); }
  if (o.error) throw new Error(o.error === "Wrong key" ? "The Drive helper's key doesn't match. Set it up again from the Admin page." : "Google Drive said: " + o.error);
  return o;
}
const IBX = "team/inbox/";
const okKey = k => /^[df]-[\w-]{6,60}$/.test(String(k || ""));
const bidKey = (seg, f) => seg ? "d-" + createHash("sha1").update(seg.toLowerCase()).digest("hex").slice(0, 16) : "f-" + String(f.id).replace(/[^\w-]/g, "").slice(0, 60);
async function claims(keys, pre = IBX) {
  const out = {}; let cursor;
  do { const r = await list({ prefix: pre, limit: 1000, cursor }); r.blobs.forEach(b => { const k = b.pathname.slice(pre.length).replace(/\.json$/, ""); if (keys.has(k)) out[k] = b; }); cursor = r.hasMore ? r.cursor : undefined; } while (cursor);
  await Promise.all(Object.entries(out).map(async ([k, b]) => { try { const r = await fetch(b.url + "?v=" + new Date(b.uploadedAt).getTime(), { cache: "no-store" }); out[k] = r.ok ? await r.json() : { state: "?" }; } catch (e) { out[k] = { state: "?" }; } }));
  return out;
}
const WAT = "team/watch/";
const okJob = j => /^[\w-]{1,80}$/.test(String(j || ""));
async function watches() {
  const bl = []; let cursor;
  do { const r = await list({ prefix: WAT, limit: 1000, cursor }); bl.push(...r.blobs); cursor = r.hasMore ? r.cursor : undefined; } while (cursor);
  return (await Promise.all(bl.map(async b => { try { const r = await fetch(b.url + "?v=" + new Date(b.uploadedAt).getTime(), { cache: "no-store" }); return r.ok ? await r.json() : null; } catch (e) { return null; } }))).filter(Boolean);
}
const TOA = "team/toapp/";
// "26-014 Job name" -> "26-014" (2-digit year, dash, 3 or 4 digits, then a space, dash or the end)
export const jobNoIn = s => (/^\s*(\d{2}-\d{3,4})(?=$|[\s\-_.,:])/.exec(String(s || "")) || [])[1] || "";
const saveClaim = (key, data, over, pre = IBX) => put(pre + key + ".json", JSON.stringify(data), { access: "public", addRandomSuffix: false, allowOverwrite: !!over, contentType: "application/json", cacheControlMaxAge: 0 });
export async function conf() { const c = (await loadDrive()).data; return c && c.url && c.key ? c : null; }

export async function GET(request) {
  try {
    const who = await whoIs(request) || who0, u = new URL(request.url), op = u.searchParams.get("op") || "status";
    if (!canAi(who)) return bad("Starting a job from a Drive folder is for Admin and Estimator logins.", 403);
    const c = await conf();
    if (op === "status") return Response.json({ set: !!c, by: c ? c.by : "", at: c ? c.savedAt : "", email: c ? c.email || "" : "", inbox: c && c.inbox && c.inbox.id ? c.inbox : null, jf: c && c.jf ? c.jf : null }, { headers: H });
    if (!c) return bad("The Drive helper isn't set up yet. An Admin sets it up once: Admin > Company & settings > Google Drive folders.", 409);
    if (op === "list") {
      const id = folderId(u.searchParams.get("folder")); if (!id) return bad("That doesn't look like a Google Drive folder link. In Drive, open the job folder, tap Share > Copy link, and paste it here.");
      const o = await ask(c, { op: "list", id });
      return Response.json({ id, name: o.name || "", files: (o.files || []).slice(0, 300) }, { headers: H });
    }
    if (op === "inbox") {
      const ib = c.inbox && c.inbox.id ? c.inbox : null; if (!ib) return Response.json({ inbox: null, bids: [] }, { headers: H });
      const o = await ask(c, { op: "list", id: ib.id }), bids = {};
      (o.files || []).forEach(f => {
        const parts = String(f.path || "").split(" / ").filter(Boolean), seg = parts[0] || "", key = bidKey(seg, f);
        const b = bids[key] || (bids[key] = { key, name: seg || String(f.name).replace(/\.pdf$/i, ""), files: [], newest: "" });
        b.files.push({ id: f.id, name: f.name, size: f.size, path: parts.slice(1).join(" / "), at: f.at });
        if (String(f.at || "") > b.newest) b.newest = String(f.at || "");
      });
      const cl = await claims(new Set(Object.keys(bids)));
      const out = Object.values(bids).map(b => ({ ...b, claim: cl[b.key] || null })).sort((a, b) => a.newest.localeCompare(b.newest));
      return Response.json({ inbox: { ...ib, name: o.name || ib.name }, bids: out }, { headers: H });
    }
    if (op === "toapp") {
      const jf = c.jf && c.jf.to ? c.jf : null; if (!jf || !jf.on) return Response.json({ jf, files: [], marks: {} }, { headers: H });
      const o = await ask(c, { op: "list", id: jf.to, all: 1 });
      const files = (o.files || []).map(f => { const parts = String(f.path || "").split(" / ").filter(Boolean), folder = parts[0] || "";
        return { id: f.id, name: f.name, size: f.size, at: f.at, mime: f.mime || "", folder, fid: String(f.fid || ""), no: jobNoIn(folder), path: parts.slice(1).join(" / ") }; });
      const marks = await claims(new Set(files.map(f => String(f.id))), TOA);
      // job folders already matched to a job by their Drive ID (team/toapp/d-<folder id>.json), so a renamed folder keeps its job
      const fids = [...new Set(files.map(f => f.fid).filter(Boolean))], ln = await claims(new Set(fids.map(x => "d-" + x)), TOA), links = {};
      fids.forEach(x => { if (ln["d-" + x]) links[x] = ln["d-" + x]; });
      return Response.json({ jf: { ...jf, toName: o.name || jf.toName }, files, marks, links }, { headers: H });
    }
    if (op === "watches") return Response.json({ watches: await watches() }, { headers: H });
    if (op === "get") {
      const id = String(u.searchParams.get("id") || ""), start = Math.max(0, parseInt(u.searchParams.get("start"), 10) || 0);
      if (!/^[\w-]{10,}$/.test(id)) return bad("Which file?");
      const o = await ask(c, { op: "get", id, start, len: PIECE });
      const buf = Buffer.from(o.data || "", "base64");
      return new Response(buf, { headers: { ...H, "Content-Type": "application/octet-stream", "X-Drive-N": String(buf.length) } });
    }
    return bad("Unknown request.");
  } catch (e) { return bad(e.message || "Couldn't read Google Drive.", 502); }
}

export async function POST(request) {
  try {
    const who = await whoIs(request) || who0;
    const b = await request.json().catch(() => ({}));
    if (b.op === "claim") {
      if (!canAi(who)) return bad("Starting bids from the inbox is for Admin and Estimator logins.", 403);
      const key = String(b.key || ""), state = String(b.state || ""); if (!okKey(key) || !["start", "done", "fail", "skip"].includes(state)) return bad("Which bid?");
      const rec = { state, name: String(b.name || "").slice(0, 120), job: String(b.job || "").slice(0, 80), by: who.n || "Office", at: new Date().toISOString(), ...(b.why ? { why: String(b.why).slice(0, 300) } : {}) };
      if (state !== "start") { await saveClaim(key, rec, true); return Response.json({ ok: true, claim: rec }, { headers: H }); }
      try { await saveClaim(key, rec, false); return Response.json({ ok: true, claim: rec }, { headers: H }); }
      catch (e) {
        if (!/exist/i.test(String(e && e.message))) throw e;
        const was = (await claims(new Set([key])))[key] || {};
        const stale = was.state === "fail" || (was.state === "start" && Date.now() - new Date(was.at || 0).getTime() > 3 * 3600e3);
        if (!stale && !b.again) return Response.json({ error: `${was.by || "Someone"} already started this bid.`, claim: was }, { status: 409, headers: H });
        await saveClaim(key, rec, true); return Response.json({ ok: true, claim: rec }, { headers: H });
      }
    }
    if (b.op === "toapp-link") { // first match of a To App job folder (by job number) is kept for good, by the folder's Drive ID
      if (!canAi(who)) return bad("Reading the To App folder is for Admin and Estimator logins.", 403);
      const folder = String(b.folder || ""), job = String(b.job || ""); if (!/^[\w-]{10,80}$/.test(folder) || !okJob(job)) return bad("Which folder and job?");
      const rec = { job, no: jobNoIn(b.no), name: String(b.name || "").slice(0, 200), by: who.n || "Office", at: new Date().toISOString() };
      try { await saveClaim("d-" + folder, rec, false, TOA); return Response.json({ link: rec }, { headers: H }); }
      catch (e) { if (!/exist/i.test(String(e && e.message))) throw e; return Response.json({ link: (await claims(new Set(["d-" + folder]), TOA))["d-" + folder] || null }, { headers: H }); }
    }
    if (b.op === "toapp-mark") {
      if (!canAi(who)) return bad("Reading the To App folder is for Admin and Estimator logins.", 403);
      const file = String(b.file || ""), state = String(b.state || "");
      if (!/^[\w-]{10,80}$/.test(file) || !["start", "done", "fail", "skip"].includes(state)) return bad("Which file?");
      const rec = { state, name: String(b.name || "").slice(0, 200), job: String(b.job || "").slice(0, 80), by: who.n || "Office", at: new Date().toISOString(), ...(b.why ? { why: String(b.why).slice(0, 500) } : {}), ...(b.result ? { result: String(b.result).slice(0, 40) } : {}) };
      if (state !== "start") { await saveClaim(file, rec, true, TOA); return Response.json({ ok: true, mark: rec }, { headers: H }); }
      try { await saveClaim(file, rec, false, TOA); return Response.json({ ok: true, mark: rec }, { headers: H }); }
      catch (e) {
        if (!/exist/i.test(String(e && e.message))) throw e;
        const was = (await claims(new Set([file]), TOA))[file] || {};
        if (!(was.state === "start" && Date.now() - new Date(was.at || 0).getTime() > 3 * 3600e3)) return Response.json({ error: `${was.by || "Another computer"} already has this file.`, mark: was }, { status: 409, headers: H });
        await saveClaim(file, rec, true, TOA); return Response.json({ ok: true, mark: rec }, { headers: H });
      }
    }
    if (b.op === "watch") {
      if (!canAi(who)) return bad("Watching a job's Drive folder is for Admin and Estimator logins.", 403);
      const job = String(b.job || ""), folder = folderId(b.folder); if (!okJob(job) || !folder) return bad("Which job and folder?");
      const was = (await watches()).find(w => w.job === job && w.folder === folder);
      const since = Date.parse(b.since), rec = { job, folder, name: String(b.name || "").slice(0, 120), jobName: String(b.jobName || "").slice(0, 120), on: b.on !== false,
        since: was && was.since ? was.since : new Date(Number.isFinite(since) ? since : Date.now()).toISOString(), by: who.n || "Office", at: new Date().toISOString() };
      await put(WAT + job + ".json", JSON.stringify(rec), { access: "public", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json", cacheControlMaxAge: 0 });
      return Response.json({ watch: rec }, { headers: H });
    }
    if (!has(who, "admin")) return bad("Only an Admin sets up the Drive helper.", 403);
    if (b.op === "inbox") {
      const c = await conf(); if (!c) return bad("Set up the Drive helper first.", 409);
      const id = folderId(b.folder);
      if (!id) { await saveDrive({ url: c.url, key: c.key, email: c.email || "", by: c.by, inbox: null, jf: c.jf || null }); return Response.json({ inbox: null }, { headers: H }); }
      const o = await ask(c, { op: "list", id });
      const inbox = { id, name: o.name || "Bid inbox", on: b.on !== false, auto: !!b.auto, ai: !!b.ai, by: who.n || "Admin", at: new Date().toISOString() };
      await saveDrive({ url: c.url, key: c.key, email: c.email || "", by: c.by, inbox, jf: c.jf || null });
      return Response.json({ inbox, files: (o.files || []).length }, { headers: H });
    }
    if (b.op === "jobfolders") {
      const c = await conf(); if (!c || !c.jf) return bad("Set up the Drive helper with the To App and From App folders first.", 409);
      const jf = { ...c.jf, on: b.on !== false, by: who.n || "Admin", at: new Date().toISOString() };
      await saveDrive({ url: c.url, key: c.key, email: c.email || "", by: c.by, inbox: c.inbox || null, jf });
      return Response.json({ jf }, { headers: H });
    }
    if (b.op === "clear") { await saveDrive({ url: "", key: "", inbox: null, by: who.n || "Admin" }); return Response.json({ set: false }, { headers: H }); }
    if (b.op !== "set") return bad("Unknown request.");
    const url = String(b.url || "").trim(), key = String(b.key || "").trim();
    if (!okUrl(url) || !/\/exec(\?|$)/.test(url)) return bad("Paste the Web app URL from Apps Script. It starts with https://script.google.com/macros/s/ and ends with /exec.");
    if (key.length < 20) return bad("The key is missing. Copy the helper script again from this page.");
    const o = await ask({ url, key }, { op: "ping" });
    const old = await conf().catch(() => null);
    // v267: a version 2 helper says which To App / From App folders were written into it (the only ones it will use)
    let jf = null;
    if (o.toApp || o.fromApp) {
      if (o.toApp && o.toApp === o.fromApp) return bad("To App and From App must be two different folders. Copy the helper script again and paste two different folder links.");
      if (o.toInFrom) return bad("The To App folder is inside From App. Pick two separate folders.");
      jf = { to: o.toApp || "", toName: o.toName || "", from: o.fromApp || "", fromName: o.fromName || "", on: true, ver: +o.ver || 2, by: who.n || "Admin", at: new Date().toISOString() };
    }
    await saveDrive({ url, key, email: o.who || "", by: who.n || "Admin", inbox: (old && old.inbox) || null, jf });
    return Response.json({ set: true, email: o.who || "", jf }, { headers: H });
  } catch (e) { return bad(e.message || "Couldn't save that.", 502); }
}
