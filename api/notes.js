import { list, put, del } from "@vercel/blob";
import { randomBytes } from "node:crypto";
import { whoIs, has, roleKey } from "../lib/session.js";
import { loadTeam, jobsFor } from "../lib/team-store.js";
import { translate } from "../lib/translate.js";

// Highlight a part of a drawing and send it to people you pick; they answer back (Jonathan 2026-10-30).
// Each message is its own file: team/notes/<note id>/n.json (the highlight and first message) and
// team/notes/<note id>/r-<time>-<random>.json for every answer. Messages are kept in English and Spanish.
// Only the sender, the people it went to and admins can read a note; a subcontractor only on jobs shared with them.
// GET ?job=<id> -> { notes: [...] }   (no job = every note for me)
// POST { op: "new", job, jobName, page, pageName, rect: {x,y,w,h}, to: [ids], text, lang }
// POST { op: "reply", id, text, lang }
// POST { op: "seen", id, n }  I have read the first n messages (Jonathan 2026-11-05: same login on several devices showed
//   unread everywhere). Saved as team/notes/<id>/s-<my id>-<n>.json, so every device on that login sees it; GET adds seen: n.
// POST { op: "delete", id }  only positions with "Delete sent messages" (and admins); leaves team/notes/<id>/d.json, so it can come back
// POST { op: "delete", id, mid: "r-..." }  deletes one answer in the conversation (Jonathan 2026-12-01: delete works on every message);
//   leaves team/notes/<id>/x-<mid>.json with who and when, so it can come back too
// GET ?deleted=1  the Deleted tab (Jonathan 2026-12-01: "a deleted tab... so we can see what has been deleted and by who"), same people
// POST { op: "restore", id, mid? }  brings a deleted conversation (or one answer) back
// Either can carry photo: "data:image/jpeg;base64,..." (stamped with date and time by the app) and photoAt; it's saved as
// team/notes/<note id>/p-<time>-<random>.jpg and the message keeps its address (Jonathan 2026-10-31).
const H = { "Cache-Control": "no-store" };
const bad = (error, status = 400) => Response.json({ error }, { status, headers: H });
const okId = id => typeof id === "string" && /^[\w-]{1,80}$/.test(id);
const meOf = who => who.id || "open";
const seenKey = who => String(meOf(who)).replace(/[^\w]/g, "_");
// my read markers on one note: [{ n, blob }]
const seenOf = (note, who) => note.seen.map(b => { const m = new RegExp(`/s-${seenKey(who)}-(\\d+)\\.json$`).exec(b.pathname); return m && { n: +m[1], blob: b }; }).filter(Boolean);
async function all() {
  const out = [];
  let cursor;
  do { const r = await list({ prefix: "team/notes/", limit: 1000, cursor }); out.push(...r.blobs); cursor = r.hasMore ? r.cursor : undefined; } while (cursor);
  const byNote = new Map();
  out.forEach(b => {
    const m = /^team\/notes\/([\w-]+)\/(n|d|r-[\w-]+|s-[\w-]+|x-r-[\w-]+)\.json$/.exec(b.pathname);
    if (!m) return;
    const n = byNote.get(m[1]) || { id: m[1], head: null, replies: [], seen: [], hide: new Map() };
    if (m[2] === "n") n.head = b; else if (m[2] === "d") n.gone = b; else if (m[2][0] === "s") n.seen.push(b); else if (m[2][0] === "x") n.hide.set(m[2].slice(2), b); else n.replies.push(b);
    byNote.set(m[1], n);
  });
  return byNote;
}
// the answers in order, each with its name (r-...), and whether it was deleted
const midOf = b => /\/(r-[\w-]+)\.json$/.exec(b.pathname)[1];
const replyList = n => n.replies.sort((a, b) => a.pathname.localeCompare(b.pathname)).map(b => ({ b, mid: midOf(b), gone: n.hide.get(midOf(b)) }));
// read markers count every message, deleted ones too; the app counts only the ones it shows
const rawToVis = (n, raw) => { const l = [false, ...replyList(n).map(r => !!r.gone)]; return l.slice(0, raw).filter(g => !g).length; };
const visToRaw = (n, vis) => { const l = [false, ...replyList(n).map(r => !!r.gone)]; let c = 0; for (let i = 0; i < l.length; i++) if (!l[i] && ++c >= vis) return i + 1; return l.length; };
const canGone = who => has(who, "admin") || has(who, "notesdel");
const read = async b => { const r = await fetch(b.url, { cache: "no-store" }); return r.ok ? r.json() : null; };
const canSee = (n, who, jobs) => (has(who, "admin") || n.from.id === meOf(who) || n.to.includes(meOf(who))) && (!jobs || jobs.has(n.job));
async function message(text, lang, who, request, photo) {
  text = String(text || "").trim().slice(0, 4000);
  const t = text ? await translate(text, request) : null;
  return { by: who.n || "Someone", byId: meOf(who), at: new Date().toISOString(), text, lang: t ? t.from : lang === "es" ? "es" : "en", en: t ? t.en : null, es: t ? t.es : null, ...(photo || {}) };
}
// a photo from the app: a JPEG under 4 MB, saved next to the note's messages
function photoBytes(b) {
  if (!b.photo) return null;
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.photo));
  if (!m) throw Object.assign(new Error("That photo couldn't be read."), { status: 400 });
  const buf = Buffer.from(m[1], "base64");
  if (buf.length > 4 * 1024 * 1024 || buf[0] !== 0xff || buf[1] !== 0xd8) throw Object.assign(new Error("That photo is too big or isn't a picture."), { status: 400 });
  return buf;
}
async function savePhoto(noteId, buf, b) {
  if (!buf) return null;
  const r = await put(`team/notes/${noteId}/p-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}.jpg`, buf, { access: "public", addRandomSuffix: false, contentType: "image/jpeg" });
  const at = Date.parse(b.photoAt);
  return { photo: r.url, photoAt: Number.isFinite(at) ? new Date(at).toISOString() : new Date().toISOString() };
}
export async function GET(request) {
  try {
    const who = await whoIs(request) || { id: "open", n: "Office", r: "admin", p: "admin" };
    const q = new URL(request.url).searchParams, job = q.get("job");
    const { users } = await loadTeam();
    const jobs = jobsFor(users, who);
    if (q.get("deleted")) return Response.json({ me: meOf(who), deleted: await deletedFor(who, jobs) }, { headers: H });
    const heads = [...(await all()).values()].filter(n => n.head && !n.gone);
    const notes = (await Promise.all(heads.map(async n => {
      const h = await read(n.head);
      if (!h || (job && h.job !== job) || !canSee(h, who, jobs)) return null;
      const rs = (await Promise.all(replyList(n).filter(r => !r.gone).map(async r => { const m = await read(r.b); return m && { ...m, mid: r.mid }; }))).filter(Boolean);
      return { ...h, id: n.id, msgs: [h.msg, ...rs], seen: rawToVis(n, Math.max(0, ...seenOf(n, who).map(x => x.n))) };
    }))).filter(Boolean).map(n => { delete n.msg; return n; });
    notes.sort((a, b) => b.msgs[b.msgs.length - 1].at.localeCompare(a.msgs[a.msgs.length - 1].at));
    return Response.json({ me: meOf(who), notes }, { headers: H });
  } catch (e) { return bad(e.message, e.status || 500); }
}
// everything deleted that this person may see: whole conversations, and single answers out of ones still there
async function deletedFor(who, jobs) {
  if (!canGone(who)) throw Object.assign(new Error("Only the COO or CEO can see deleted messages."), { status: 403 });
  const out = [];
  await Promise.all([...(await all()).values()].filter(n => n.head && (n.gone || n.hide.size)).map(async n => {
    const h = await read(n.head);
    if (!h || !canSee(h, who, jobs)) return;
    const base = { id: n.id, job: h.job, jobName: h.jobName, pageName: h.pageName, from: h.from, toNames: h.toNames };
    const rl = replyList(n);
    if (n.gone) {
      const d = await read(n.gone) || {};
      const rs = (await Promise.all(rl.map(r => read(r.b)))).filter(Boolean);
      out.push({ ...base, kind: "all", by: d.by || "Someone", at: d.at || "", msgs: [h.msg, ...rs] });
      return;
    }
    await Promise.all(rl.filter(r => r.gone).map(async r => {
      const [m, d] = await Promise.all([read(r.b), read(r.gone)]);
      if (m) out.push({ ...base, kind: "one", mid: r.mid, by: (d || {}).by || "Someone", at: (d || {}).at || "", msgs: [m], first: h.msg });
    }));
  }));
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}
export async function POST(request) {
  try {
    const who = await whoIs(request) || { id: "open", n: "Office", r: "admin", p: "admin" };
    const b = await request.json().catch(() => ({}));
    if (b.op === "delete") {
      if (!okId(b.id)) return bad("Bad message.");
      const n = (await all()).get(b.id), h = n && n.head && !n.gone && await read(n.head);
      if (!h) return bad("That message is already gone.", 404);
      const { users } = await loadTeam();
      if (!canSee(h, who, jobsFor(users, who))) return bad("That message isn't yours.", 403);
      if (!canGone(who)) return bad("Once a message is sent, only the COO or CEO can delete it.", 403);
      if (b.mid != null) {
        const r = replyList(n).find(x => x.mid === b.mid);
        if (!r || r.gone) return bad("That message is already gone.", 404);
        await put(`team/notes/${b.id}/x-${r.mid}.json`, JSON.stringify({ by: who.n || "Someone", byId: meOf(who), at: new Date().toISOString() }), { access: "public", addRandomSuffix: false, contentType: "application/json", allowOverwrite: true });
        return Response.json({ ok: true }, { headers: H });
      }
      await put(`team/notes/${b.id}/d.json`, JSON.stringify({ by: who.n || "Someone", byId: meOf(who), at: new Date().toISOString() }), { access: "public", addRandomSuffix: false, contentType: "application/json", allowOverwrite: true });
      return Response.json({ ok: true }, { headers: H });
    }
    if (b.op === "restore") {
      if (!okId(b.id)) return bad("Bad message.");
      if (!canGone(who)) return bad("Only the COO or CEO can bring back deleted messages.", 403);
      const n = (await all()).get(b.id), h = n && n.head && await read(n.head);
      if (!h) return bad("That message can't be found.", 404);
      const { users } = await loadTeam();
      if (!canSee(h, who, jobsFor(users, who))) return bad("That message isn't yours.", 403);
      const g = b.mid != null ? n.hide.get(String(b.mid)) : n.gone;
      if (!g) return bad("That message isn't deleted.", 404);
      await del(g.url);
      return Response.json({ ok: true }, { headers: H });
    }
    if (b.op === "seen") {
      let k = Math.floor(Number(b.n));
      if (!okId(b.id) || !(k > 0 && k < 100000)) return bad("Bad message.");
      const n = (await all()).get(b.id), h = n && n.head && !n.gone && await read(n.head);
      if (!h) return Response.json({ ok: true }, { headers: H });
      const { users } = await loadTeam();
      if (!canSee(h, who, jobsFor(users, who))) return bad("That message isn't yours.", 403);
      const mine = seenOf(n, who), top = Math.max(0, ...mine.map(x => x.n));
      k = visToRaw(n, k);
      if (k > top) await put(`team/notes/${b.id}/s-${seenKey(who)}-${k}.json`, "{}", { access: "public", addRandomSuffix: false, contentType: "application/json", allowOverwrite: true });
      const old = mine.filter(x => x.n < Math.max(k, top)).map(x => x.blob.url);
      if (old.length) await del(old).catch(() => {});
      return Response.json({ ok: true, seen: rawToVis(n, Math.max(k, top)) }, { headers: H });
    }
    let buf;
    try { buf = photoBytes(b); } catch (e) { return bad(e.message, e.status || 400); }
    if (!String(b.text || "").trim() && !buf) return bad("Type a message or add a photo.");
    const { users } = await loadTeam();
    const jobs = jobsFor(users, who);
    const put1 = (path, o) => put(path, JSON.stringify(o), { access: "public", addRandomSuffix: false, contentType: "application/json", cacheControlMaxAge: 60 });
    if (b.op === "new") {
      if (!okId(b.job) || (jobs && !jobs.has(b.job))) return bad("That job isn't shared with you.", 403);
      const live = new Set(users.filter(u => !u.off).map(u => u.id));
      const to = [...new Set((Array.isArray(b.to) ? b.to : []).filter(id => live.has(id) && id !== meOf(who)))];
      if (!to.length) return bad("Pick who it goes to.");
      const r = b.rect || {}, num = v => Math.round(Number(v) || 0);
      const id = Date.now().toString(36) + randomBytes(4).toString("hex");
      const head = { app: "aj-takeoff", kind: "note", job: b.job, jobName: String(b.jobName || "").slice(0, 120), page: String(b.page || "").slice(0, 120), pageName: String(b.pageName || "").slice(0, 80),
        rect: { x: num(r.x), y: num(r.y), w: num(r.w), h: num(r.h) }, from: { id: meOf(who), name: who.n || "Someone" }, to, toNames: to.map(id => (users.find(u => u.id === id) || {}).name || ""),
        msg: await message(b.text, b.lang, who, request, await savePhoto(id, buf, b)) };
      await put1(`team/notes/${id}/n.json`, head);
      return Response.json({ ok: true, id }, { headers: H });
    }
    if (b.op === "reply") {
      if (!okId(b.id)) return bad("Bad message.");
      const n = (await all()).get(b.id);
      const h = n && n.head && await read(n.head);
      if (!h || !canSee(h, who, jobs)) return bad("That message isn't yours to answer.", 403);
      const m = await message(b.text, b.lang, who, request, await savePhoto(b.id, buf, b));
      await put1(`team/notes/${b.id}/r-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}.json`, m);
      return Response.json({ ok: true, msg: m }, { headers: H });
    }
    return bad("Unknown change.");
  } catch (e) { return bad(e.message, 500); }
}
