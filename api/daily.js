import { list, put, del } from "@vercel/blob";
import { randomBytes } from "node:crypto";
import { whoIs, has, roleKey } from "../lib/session.js";
import { loadTeam, jobOk, estOf, isFld } from "../lib/team-store.js";

/* v273 Daily work + repairs (Jonathan 2026-12-27: "a couple pictures at the end of the day to complete their day like site is
   clean ... how would you ... assign work for that day to a foreman or sub", and repair tracking for 100 jobs x 200 pictures).
   Everything is kept per job, in small files, so opening one job never downloads the others:
     team/daily/<job>/t-<yyyymmdd>-<id>-<v>.json   one piece of work for one person on one day
     team/daily/<job>/d-<yyyymmdd>-<person>-<v>.json   that person's "Finish my day" (done / why not / 3 pictures)
     team/daily/<job>/r-<id>-<v>.json              one repair (photos, who fixes it, open > fixed > closed, its history)
     team/daily/<job>/p-<yyyymmdd>-<random>.jpg    a picture (and -t.jpg, a small copy for lists)
     team/daily/_me/<person>/<yyyymmdd>-<job>.json  "this person has work on this job that day", so the app can show it at sign-in
   Every change writes a new file (-<v> is random) and removes the older ones, so a read never gets a stale copy.
   Who: Admin and positions with "assign" hand out work and see everyone's; "fixok" closes repairs; everyone else (subs too)
   sees only their own work and repairs. Pictures are only fetched when someone looks at them.
   GET  ?job=&date=YYYY-MM-DD[&closed=1]  that day's work + finished days, and the job's repairs (closed ones only with closed=1)
   GET  ?job=&hist=1                 every day with work, how many pieces and who finished (managers)
   GET  ?mine=1&date=YYYY-MM-DD      jobs where I have work that day
   POST { op: "photo", job, date, data, thumb }                 -> { url, thumb }
   POST { op: "task", job, task: { id?, date, to, text, page?, pageName?, x?, y?, repair? } }
   POST { op: "taskdel", job, id, date }      POST { op: "check", job, id, date, done, why? }
   POST { op: "move", job, from, to }         unfinished work of one day goes to another day
   POST { op: "finish", job, date, done: [ids], why: { id: text }, photos: [{ k, url, thumb, at }], note }
   POST { op: "repair", job, repair: { id?, title, note, to: [ids], page?, pageName?, x?, y?, photos: [...], inst?, noteId? } }
   POST { op: "fixed" | "close" | "reopen", job, id, note?, photos? }      POST { op: "repairdel", job, id } */
export const DAY_PICS = [["work", "Work done today"], ["clean", "Site clean"], ["stored", "Material and tools put away"]];
const H = { "Cache-Control": "no-store" };
const bad = (error, status = 400) => Response.json({ error }, { status, headers: H });
const okJob = id => typeof id === "string" && /^[\w-]{1,80}$/.test(id);
const okId = id => typeof id === "string" && /^[a-z0-9]{6,40}$/.test(id);
const ymd = d => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || "")); return m ? m[1] + m[2] + m[3] : null; };
const dash = s => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
const meOf = who => (who && who.id) || "open";
const ukey = id => String(id || "open").replace(/[^\w]/g, "_").slice(0, 40);
const newId = () => Date.now().toString(36) + randomBytes(4).toString("hex");
const txt = (s, n) => String(s || "").trim().slice(0, n);
const num = v => Number.isFinite(+v) ? Math.round(+v) : null;
const isBoss = who => has(who, "admin") || has(who, "assign");
const isCloser = who => has(who, "admin") || has(who, "fixok");
const canFlag = who => isBoss(who) || isCloser(who) || has(who, "instbad");
const P = job => `team/daily/${job}/`;

async function listAll(prefix) {
  const out = [];
  let cursor;
  do { const r = await list({ prefix, limit: 1000, cursor }); out.push(...r.blobs); cursor = r.hasMore ? r.cursor : undefined; } while (cursor);
  return out;
}
// the record a file holds: kind, date, id or person (from the file name, so lists need no downloads)
function keyOf(pathname) {
  const f = pathname.split("/").pop();
  let m = /^t-(\d{8})-([a-z0-9]+)(?:-[A-Za-z0-9]+)?\.json$/.exec(f); if (m) return { k: "t", date: m[1], id: m[2], rec: `t-${m[1]}-${m[2]}` };
  m = /^d-(\d{8})-(\w+?)(?:-[A-Za-z0-9]+)?\.json$/.exec(f); if (m) return { k: "d", date: m[1], id: m[2], rec: `d-${m[1]}-${m[2]}` };
  m = /^r-([a-z0-9]+)(?:_([ofc]))?(?:-[A-Za-z0-9]+)?\.json$/.exec(f); if (m) return { k: "r", id: m[1], rec: `r-${m[1]}`, s: m[2] || "o" };
  return null;
}
// newest copy of each record under a prefix
function newestOf(blobs) {
  const by = new Map();
  blobs.forEach(b => { const k = keyOf(b.pathname); if (!k) return; const cur = by.get(k.rec); if (!cur || new Date(b.uploadedAt) > new Date(cur.b.uploadedAt)) by.set(k.rec, { b, k }); });
  return [...by.values()];
}
async function readAll(items, limit = 16) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const j = i++; try { const r = await fetch(items[j].b.url, { cache: "no-store" }); out[j] = r.ok ? await r.json() : null; } catch (e) { out[j] = null; } }
  }));
  return out;
}
// save a record as a new file and take away its older copies
// a repair's file name also says if it's open, fixed or closed (_o _f _c), so closed ones aren't downloaded until asked for
async function save(job, rec, data) {
  const old = (await listAll(P(job) + rec)).filter(b => { const k = keyOf(b.pathname); return k && k.rec === rec; });
  const tag = rec[0] === "r" ? "_" + ({ open: "o", fixed: "f", closed: "c" }[data.s] || "o") : "";
  const r = await put(`${P(job)}${rec}${tag}.json`, JSON.stringify(data), { access: "public", addRandomSuffix: true, contentType: "application/json", cacheControlMaxAge: 60 });
  if (old.length) await del(old.map(b => b.url)).catch(() => {});
  return r.url;
}
async function drop(job, rec) {
  const old = (await listAll(P(job) + rec)).filter(b => { const k = keyOf(b.pathname); return k && k.rec === rec; });
  if (old.length) await del(old.map(b => b.url)).catch(() => {});
}
async function readRec(job, rec) {
  const [hit] = newestOf((await listAll(P(job) + rec)).filter(b => { const k = keyOf(b.pathname); return k && k.rec === rec; }));
  if (!hit) return null;
  const [d] = await readAll([hit]);
  return d;
}
// "this person has N pieces of work on this job that day" (for the list at sign-in)
async function reindex(job, date, to) {
  if (!to) return;
  const tasks = newestOf(await listAll(`${P(job)}t-${date}-`));
  const mine = (await readAll(tasks)).filter(t => t && t.to === to && !t.moved);
  const path = `team/daily/_me/${ukey(to)}/${date}-${job}.json`;
  if (mine.length) await put(path, JSON.stringify({ n: mine.length, left: mine.filter(t => !t.done).length }), { access: "public", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json", cacheControlMaxAge: 60 });
  else await del(path).catch(() => {});
}
// who can be given work on this job: anyone turned on; a sub only when the job is shared with them
function onJob(u, job) {
  if (!u || u.off) return false;
  if (roleKey(u.role) !== "sub") return true;
  const j = u.jobs || [];
  return j.includes(job) || (isFld(job) && j.includes(estOf(job)));
}
const okPhotoUrl = (u, job) => typeof u === "string" && u.length < 600 && u.includes(`/team/daily/${job}/p-`) && /^https?:\/\//.test(u);
const photosIn = (list, job, max = 8) => (Array.isArray(list) ? list : []).filter(p => p && okPhotoUrl(p.url, job)).slice(0, max)
  .map(p => ({ url: p.url, thumb: okPhotoUrl(p.thumb, job) ? p.thumb : p.url, at: txt(p.at, 40), k: txt(p.k, 20) || undefined }));
function jpeg(data, max) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(data || ""));
  if (!m) return null;
  const buf = Buffer.from(m[1], "base64");
  return buf.length <= max && buf[0] === 0xff && buf[1] === 0xd8 ? buf : null;
}

export async function GET(request) {
  try {
    const who = await whoIs(request) || { id: "open", n: "Office", r: "admin", p: "admin" };
    const q = new URL(request.url).searchParams, me = meOf(who), boss = isBoss(who), closer = isCloser(who);
    if (q.get("mine")) {
      const d = ymd(q.get("date")); if (!d) return bad("Which day?");
      const files = await listAll(`team/daily/_me/${ukey(me)}/${d}-`);
      const jobs = (await readAll(files.map(b => ({ b })))).map((o, i) => ({ job: files[i].pathname.split("/").pop().slice(9).replace(/\.json$/, ""), n: (o && o.n) || 0, left: o ? o.left ?? o.n : 0 })).filter(x => x.n);
      return Response.json({ me, jobs }, { headers: H });
    }
    const job = q.get("job");
    if (!okJob(job) || !await jobOk(who, job, { shared: true })) return bad("That job isn't shared with you.", 403);
    if (q.get("hist")) {
      if (!boss) return Response.json({ me, dates: [] }, { headers: H });
      const by = new Map(), add = d => by.get(d) || by.set(d, { date: dash(d), tasks: 0, done: [] }).get(d);
      newestOf(await listAll(P(job))).forEach(({ k }) => { if (k.k === "t") add(k.date).tasks++; else if (k.k === "d") add(k.date).done.push(k.id); });
      return Response.json({ me, dates: [...by.values()].sort((a, b) => b.date.localeCompare(a.date)) }, { headers: H });
    }
    const d = ymd(q.get("date")); if (!d) return bad("Which day?");
    const [tb, db, rb] = await Promise.all([listAll(`${P(job)}t-${d}-`), listAll(`${P(job)}d-${d}-`), q.get("repairs") === "0" ? [] : listAll(`${P(job)}r-`)]);
    const wantClosed = q.get("closed") === "1", rAll = newestOf(rb), ri = rAll.filter(x => wantClosed || x.k.s !== "c");
    const ti = newestOf(tb), di = newestOf(db);
    const [tasks, days, repairs] = await Promise.all([readAll(ti), readAll(di), readAll(ri)]);
    const mine = x => x && (boss || x.to === me);
    const { users } = await loadTeam();
    const team = boss || closer || canFlag(who) ? users.filter(u => onJob(u, job)).map(u => ({ id: u.id, name: u.name, role: roleKey(u.role), company: u.company || "" })) : [];
    return Response.json({
      me, boss, closer, flag: canFlag(who), date: dash(d), pics: DAY_PICS, team, closedN: rAll.filter(x => x.k.s === "c").length, withClosed: wantClosed,
      tasks: tasks.filter(mine).sort((a, b) => String(a.at).localeCompare(String(b.at))),
      days: days.filter(x => x && (boss || x.who === me)),
      repairs: repairs.filter(r => r && (boss || closer || (r.to || []).includes(me) || r.byId === me)).sort((a, b) => String(b.at).localeCompare(String(a.at))),
    }, { headers: H });
  } catch (e) { return bad(e.message, e.status || 500); }
}

export async function POST(request) {
  try {
    const who = await whoIs(request) || { id: "open", n: "Office", r: "admin", p: "admin" };
    if (who.id === "backup") return bad("The backup key can only read.", 403);
    const b = await request.json().catch(() => ({}));
    const job = b.job, me = meOf(who), name = who.n || "Someone", now = new Date().toISOString();
    if (!okJob(job) || !await jobOk(who, job, { shared: true })) return bad("That job isn't shared with you.", 403);
    const ok = o => Response.json({ ok: true, ...o }, { headers: H });

    if (b.op === "photo") {
      const d = ymd(b.date) || ymd(now.slice(0, 10));
      const big = jpeg(b.data, 4 * 1024 * 1024); if (!big) return bad("That picture is too big or isn't a photo.");
      const small = jpeg(b.thumb, 300 * 1024);
      const base = `${P(job)}p-${d}-${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
      const opt = { access: "public", addRandomSuffix: false, contentType: "image/jpeg" };
      const [r1, r2] = await Promise.all([put(base + ".jpg", big, opt), small ? put(base + "-t.jpg", small, opt) : null]);
      return ok({ url: r1.url, thumb: r2 ? r2.url : r1.url });
    }

    const { users } = await loadTeam();
    const nameOf = id => (users.find(u => u.id === id) || {}).name || "";

    if (b.op === "task") {
      if (!isBoss(who)) return bad("Your position can't hand out work. An admin can turn on \"Assign daily work\" in Admin > Positions.", 403);
      const t = b.task || {}, d = ymd(t.date); if (!d) return bad("Which day?");
      const u = users.find(x => x.id === t.to); if (!onJob(u, job)) return bad("Pick who does it (a sub must have this job shared with them).");
      const text = txt(t.text, 600); if (!text) return bad("Type the work.");
      const id = t.id && okId(t.id) ? t.id : newId();
      let old = null, oldDate = null;
      if (t.id && okId(t.id)) {
        oldDate = ymd(t.oldDate) || d;
        old = await readRec(job, `t-${oldDate}-${id}`);
      }
      const rec = { id, job, date: dash(d), to: u.id, toName: u.name, text, page: txt(t.page, 120) || undefined, pageName: txt(t.pageName, 80) || undefined,
        x: t.page ? num(t.x) : undefined, y: t.page ? num(t.y) : undefined, repair: okId(t.repair) ? t.repair : undefined,
        by: old ? old.by : name, byId: old ? old.byId : me, at: old ? old.at : now, edited: old ? now : undefined, done: old ? old.done : null, why: old ? old.why : undefined, movedFrom: old ? old.movedFrom : undefined };
      await save(job, `t-${d}-${id}`, rec);
      if (old && oldDate !== d) await drop(job, `t-${oldDate}-${id}`);
      await reindex(job, d, u.id);
      if (old && (old.to !== u.id || oldDate !== d)) await reindex(job, oldDate, old.to);
      return ok({ task: rec });
    }
    if (b.op === "taskdel") {
      if (!isBoss(who)) return bad("Only the person who hands out work can remove it.", 403);
      const d = ymd(b.date); if (!d || !okId(b.id)) return bad("Which work?");
      const old = await readRec(job, `t-${d}-${b.id}`); if (!old) return ok({});
      await drop(job, `t-${d}-${b.id}`); await reindex(job, d, old.to);
      return ok({});
    }
    if (b.op === "check") {
      const d = ymd(b.date); if (!d || !okId(b.id)) return bad("Which work?");
      const t = await readRec(job, `t-${d}-${b.id}`); if (!t) return bad("That work isn't there anymore.", 404);
      if (t.to !== me && !isBoss(who)) return bad("That's someone else's work.", 403);
      t.done = b.done ? { by: name, at: now } : null; t.why = b.done ? undefined : txt(b.why, 400) || undefined;
      await save(job, `t-${d}-${b.id}`, t); await reindex(job, d, t.to);
      return ok({ task: t });
    }
    if (b.op === "move") {
      if (!isBoss(who)) return bad("Only the person who hands out work can move it.", 403);
      const from = ymd(b.from), to = ymd(b.to); if (!from || !to || from === to) return bad("Which days?");
      const items = newestOf(await listAll(`${P(job)}t-${from}-`)), all = await readAll(items);
      const ids = Array.isArray(b.ids) ? new Set(b.ids) : null;
      const left = all.filter(t => t && !t.done && !t.moved && (!ids || ids.has(t.id)));
      const people = new Set();
      for (const t of left) {
        const id = newId();
        await save(job, `t-${to}-${id}`, { ...t, id, date: dash(to), done: null, why: undefined, movedFrom: t.date, at: now, by: name, byId: me });
        await save(job, `t-${from}-${t.id}`, { ...t, moved: dash(to) });
        people.add(t.to);
      }
      for (const p of people) { await reindex(job, from, p); await reindex(job, to, p); }
      return ok({ moved: left.length });
    }
    if (b.op === "finish") {
      const d = ymd(b.date); if (!d) return bad("Which day?");
      const photos = photosIn(b.photos, job, 12);
      const missing = DAY_PICS.filter(([k]) => !photos.some(p => p.k === k));
      if (missing.length) return bad("Take the pictures first: " + missing.map(x => x[1].toLowerCase()).join(", ") + ".");
      const items = newestOf(await listAll(`${P(job)}t-${d}-`)), all = await readAll(items);
      const done = new Set(Array.isArray(b.done) ? b.done : []), why = b.why || {};
      const mine = all.filter(t => t && t.to === me && !t.moved);
      const notDone = mine.filter(t => !done.has(t.id));
      if (notDone.some(t => !txt(why[t.id], 400))) return bad("Say why for each piece of work that didn't get done.");
      for (const t of mine) {
        const was = !!t.done, now1 = done.has(t.id);
        if (was === now1 && (now1 || t.why === txt(why[t.id], 400))) continue;
        t.done = now1 ? (t.done || { by: name, at: now }) : null; t.why = now1 ? undefined : txt(why[t.id], 400);
        await save(job, `t-${d}-${t.id}`, t);
      }
      const rec = { job, date: dash(d), who: me, whoName: name, at: now, done: mine.filter(t => done.has(t.id)).map(t => t.id), notDone: notDone.map(t => ({ id: t.id, why: txt(why[t.id], 400) })),
        photos, note: txt(b.note, 1000) || undefined };
      await save(job, `d-${d}-${ukey(me)}`, rec);
      if (mine.length) await reindex(job, d, me);
      return ok({ day: rec });
    }
    if (b.op === "repair") {
      const r = b.repair || {}, id = r.id && okId(r.id) ? r.id : null;
      const old = id ? await readRec(job, `r-${id}`) : null;
      if (id && !old) return bad("That repair isn't there anymore.", 404);
      if (old ? !(isBoss(who) || isCloser(who) || old.byId === me) : !canFlag(who)) return bad("Your position can't add repairs. An admin can turn it on in Admin > Positions.", 403);
      const to = [...new Set((Array.isArray(r.to) ? r.to : []).filter(x => onJob(users.find(u => u.id === x), job)))].slice(0, 6);
      const title = txt(r.title, 160); if (!title) return bad("Say what needs fixing.");
      if (!to.length) return bad("Pick who fixes it.");
      const photos = photosIn(r.photos, job);
      if (!old && !photos.length) return bad("Take a picture of the problem first.");
      const rec = { ...(old || {}), id: id || newId(), job, title, note: txt(r.note, 2000), to, toNames: to.map(nameOf), page: txt(r.page, 120) || undefined, pageName: txt(r.pageName, 80) || undefined,
        x: r.page ? num(r.x) : undefined, y: r.page ? num(r.y) : undefined, photos: photos.length ? photos : (old ? old.photos : []),
        inst: txt(r.inst, 200) || (old && old.inst) || undefined, noteId: /^[\w-]{1,80}$/.test(r.noteId || "") ? r.noteId : (old && old.noteId) || undefined,
        s: old ? old.s : "open", by: old ? old.by : name, byId: old ? old.byId : me, at: old ? old.at : now,
        log: [...(old ? old.log || [] : []), { s: old ? "edit" : "open", by: name, at: now }] };
      await save(job, `r-${rec.id}`, rec);
      return ok({ repair: rec });
    }
    if (["fixed", "close", "reopen"].includes(b.op)) {
      if (!okId(b.id)) return bad("Which repair?");
      const r = await readRec(job, `r-${b.id}`); if (!r) return bad("That repair isn't there anymore.", 404);
      const photos = photosIn(b.photos, job), note = txt(b.note, 1000) || undefined;
      if (b.op === "fixed") {
        if (!(r.to || []).includes(me) && !isBoss(who) && !isCloser(who)) return bad("That repair is someone else's.", 403);
        if (!photos.length) return bad("Take a picture of the fix first.");
        r.s = "fixed"; r.fix = { by: name, byId: me, at: now, photos, note };
      } else {
        if (!isCloser(who)) return bad("Only the super or foreman can close a repair. An admin can turn on \"Close repairs\" in Admin > Positions.", 403);
        if (b.op === "close") r.closed = { by: name, at: now, note };
        else { r.closed = undefined; r.fix = undefined; }
        r.s = b.op === "close" ? "closed" : "open";
      }
      r.log = [...(r.log || []), { s: r.s, by: name, at: now, note, photos: photos.length ? photos : undefined }];
      await save(job, `r-${r.id}`, r);
      return ok({ repair: r });
    }
    if (b.op === "repairdel") {
      if (!okId(b.id)) return bad("Which repair?");
      const r = await readRec(job, `r-${b.id}`); if (!r) return ok({});
      if (!isBoss(who) && !(r.byId === me && r.s === "open")) return bad("Only the person who hands out work can delete a repair.", 403);
      await drop(job, `r-${b.id}`);
      return ok({});
    }
    return bad("Unknown change.");
  } catch (e) { return bad(e.message, e.status || 500); }
}
