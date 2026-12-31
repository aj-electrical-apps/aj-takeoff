import { list, put } from "@vercel/blob";
import { whoIs, has, roleKey } from "../lib/session.js";
import { jobOk as mayOpen, fldExists } from "../lib/team-store.js";

// Job documents (v246, Jonathan 2026-12-14: "a document section in the app that the scope letter live in and addendoms
// and it can scan them so there easly searched"). Each job keeps its scope letters, addenda, specs, RFI answers...:
//   team/docs/<job>/f-<stamp>-<random>.<ext>   the file itself, never changed
//   team/docs/<job>/t-<stamp>-<random>.json    the words the app read out of it, page by page { pages: ["...", ...] }
//   team/docs/<job>/m-<stamp>.json             { url, textUrl, name, kind, num, pages, how, by, at, ... } one per document
//   team/docs/<job>/c-<doc key>.<time>.json      a later change to it (name, kind, deleted, read again), newest wins
// Changes go in their own new files (nothing is written over) so every login sees them right away.
// Everyone who can open the job can read them; adding needs "Change the estimate", "Add and replace sheets" or
// "Prices, bid sheet and proposal" (middleware.js). Deleting only hides it (Admin or whoever added it can bring it back).
const notSub = who => !(who && roleKey(who.r) === "sub"); // scope letters can carry our price: not for subcontractor logins
const okId = id => typeof id === "string" && /^[\w-]{1,80}$/.test(id);
const okKey = k => typeof k === "string" && /^[\w-]{1,120}$/.test(k);
export const KINDS = ["scope", "addendum", "spec", "rfi", "quote", "subquote", "subprice", "invite", "report", "email", "other"];
async function blobs(job) {
  const out = [];
  let cursor;
  do {
    const r = await list({ prefix: `team/docs/${job}/`, limit: 1000, cursor });
    out.push(...r.blobs);
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  return out;
}
const str = (v, n) => String(v == null ? "" : v).slice(0, n);
const keyOf = pathname => (/\/m-([\w-]{1,120})\.json$/.exec(pathname) || [])[1] || "";
const chgOf = pathname => (/\/c-([\w-]{1,120})\.[\w-]+\.json$/.exec(pathname) || [])[1] || "";
const getJson = async url => { try { const r = await fetch(url, { cache: "no-store" }); return r.ok ? await r.json() : null; } catch (e) { return null; } };
const textOk = (all, url) => !url || all.some(b => b.url === url && /^team\/docs\/[\w-]+\/t-[\w-]+\.json$/.test(b.pathname));
const fields = (b, rec) => {
  if (b.name != null) rec.name = str(b.name, 200).trim() || rec.name || "Document";
  if (b.kind != null) rec.kind = KINDS.includes(b.kind) ? b.kind : "other";
  if (b.num != null) rec.num = str(b.num, 20).trim();
  if (b.pages != null && Number.isFinite(+b.pages)) rec.pages = Math.max(0, Math.min(5000, Math.round(+b.pages)));
  if (b.how != null) rec.how = ["text", "ocr", "mixed", "none", "typed"].includes(b.how) ? b.how : "none";
  // what an addendum did when the Bid inbox brought it in: sheets it replaced, drawing pages it couldn't match
  if (Array.isArray(b.repl)) rec.repl = b.repl.slice(0, 300).map(r => ({ n: +r.n || 0, sheet: str(r.sheet, 80) }));
  if (Array.isArray(b.miss)) rec.miss = b.miss.slice(0, 300).map(r => ({ n: +r.n || 0, label: str(r.label, 40) }));
  if (b.late != null) rec.late = !!b.late; // came in later from the Bid inbox (shows as new)
  if (b.drv != null) rec.drv = str(b.drv, 80); // the Drive file it came from (Bid inbox / From Drive), so it isn't added twice
  if (b.chars != null && Number.isFinite(+b.chars)) rec.chars = Math.max(0, Math.round(+b.chars));
  // v254 supplier quotes (Jonathan 2026-12-22): who sent it, which proposal quote line it's for, and the total read off it
  if (b.vendor != null) rec.vendor = str(b.vendor, 120).trim();
  if (b.qfor != null) rec.qfor = str(b.qfor, 80).trim();
  if (b.qg != null) rec.qg = ["gear", "light", "switch", "misc", ""].includes(b.qg) ? b.qg : ""; // v277 Supplies part
  if (b.qco != null) rec.qco = str(b.qco, 60).trim(); // v277 which proposal: "" base bid, else a change order id
  if (b.total != null) rec.total = Number.isFinite(+b.total) && +b.total > 0 ? Math.round(+b.total * 100) / 100 : 0;
  // v267 sub pricing files from the To App Drive folder: when (and who) added it to the proposal, or "no" = left off
  if (b.applied != null) rec.applied = str(b.applied, 40);
  if (b.appliedBy != null) rec.appliedBy = str(b.appliedBy, 80);
  // v272 sub quotes: each price { n: what it's for, amt, c: [categories it covers], desc, items [{q,t}] }, what's not included,
  // how it was read (free / ai / csv / typed), who checked it, when it was saved in the From App Drive folder
  if (Array.isArray(b.parts)) rec.parts = b.parts.slice(0, 30).map(x => ({ n: str(x && x.n, 160).trim(), amt: Number.isFinite(+(x && x.amt)) && +x.amt > 0 ? Math.round(+x.amt * 100) / 100 : 0,
    c: Array.isArray(x && x.c) ? [...new Set(x.c.slice(0, 20).map(y => str(y, 60).trim()).filter(Boolean))] : [], desc: str(x && x.desc, 3000),
    items: Array.isArray(x && x.items) ? x.items.slice(0, 200).map(i => ({ q: Number.isFinite(+(i && i.q)) ? Math.max(0, Math.round(+i.q)) : 0, t: str(i && i.t, 200) })) : [] }));
  if (Array.isArray(b.out)) rec.out = b.out.slice(0, 60).map(x => str(x, 400).trim()).filter(Boolean);
  if (b.rd != null) rec.rd = ["free", "ai", "csv", "typed"].includes(b.rd) ? b.rd : "free";
  if (b.ok !== undefined) rec.ok = b.ok && typeof b.ok === "object" ? { by: str(b.ok.by, 80), at: str(b.ok.at, 40) } : null;
  if (b.onDrive != null) rec.onDrive = str(b.onDrive, 40);
  if (b.subtotal != null) rec.subtotal = Number.isFinite(+b.subtotal) && +b.subtotal > 0 ? Math.round(+b.subtotal * 100) / 100 : 0;
};

async function docsOf(job) {
  const all = await blobs(job);
  const metas = all.filter(b => keyOf(b.pathname)), chgs = all.filter(b => chgOf(b.pathname));
  const docs = (await Promise.all(metas.slice(0, 1000).map(async b => { const d = await getJson(b.url); return d ? { ...d, key: keyOf(b.pathname) } : null; }))).filter(Boolean);
  const byKey = new Map(docs.map(d => [d.key, d]));
  const changes = (await Promise.all(chgs.map(async b => { const c = await getJson(b.url); return c ? { ...c, key: chgOf(b.pathname) } : null; }))).filter(Boolean)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  changes.forEach(c => { const d = byKey.get(c.key); if (!d) return; const { key, at, by, ...rest } = c; Object.assign(d, rest); d.changed = at; d.changedBy = by; });
  return { all, docs: docs.sort((a, b) => String(b.at).localeCompare(String(a.at))) };
}

export async function GET(request) {
  try {
    const q = new URL(request.url).searchParams, id = q.get("id");
    const who = await whoIs(request);
    if (!okId(id) || !notSub(who) || !await mayOpen(who, id, { shared: true })) return Response.json({ error: "Bad job" }, { status: 400 });
    const { docs } = await docsOf(id);
    // supplier quotes carry our material prices: only logins that can see prices get them (v254), and (v260) everyone working
    // a won job's field side (Jonathan 2026-12-23: "the suppliers and their pricing should carry over")
    const seeCost = has(who, "cost") || has(who, "admin") || (q.get("fld") === "1" && await fldExists(id));
    return Response.json({ docs: seeCost ? docs : docs.filter(d => d.kind !== "quote" && d.kind !== "subprice" && d.kind !== "subquote") }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}

// { op: "add", id: <job>, url: <the file just uploaded>, textUrl: <its words, uploaded too>, name, kind, num, pages, how, chars, type, size }
// { op: "edit", id, key, name?, kind?, num?, gone?: true|false, textUrl?, pages?, how?, chars? }
export async function POST(request) {
  try {
    const body = await request.json(), job = body.id, who = await whoIs(request);
    if (!okId(job) || !notSub(who) || !await mayOpen(who, job, { shared: true })) return Response.json({ error: "Bad request" }, { status: 400 });
    const now = new Date().toISOString(), by = who ? str(who.n, 60) : "";
    if (body.op === "edit") {
      if (!okKey(body.key)) return Response.json({ error: "Bad request" }, { status: 400 });
      const { all, docs } = await docsOf(job), d = docs.find(x => x.key === body.key);
      if (!d) return Response.json({ error: "That document isn't on this job." }, { status: 404 });
      const c = {};
      fields(body, c);
      if (body.textUrl != null) { if (!textOk(all, body.textUrl)) return Response.json({ error: "Those words aren't saved online." }, { status: 400 }); c.textUrl = body.textUrl; }
      if (body.gone != null) {
        // deleting only hides it; Admin or whoever added it can do it or take it back
        if (!(has(who, "admin") || (by && by === d.by))) return Response.json({ error: "Only an admin or the person who added it can delete it." }, { status: 403 });
        c.gone = body.gone ? { by, at: now } : null;
      }
      const stamp = now.replace(/[^\dT]/g, "").slice(0, 18) + Math.random().toString(36).slice(2, 7);
      await put(`team/docs/${job}/c-${body.key}.${stamp}.json`, JSON.stringify({ ...c, at: now, by }), { access: "public", addRandomSuffix: false, allowOverwrite: false, contentType: "application/json" });
      const { docs: after } = await docsOf(job);
      return Response.json({ doc: after.find(x => x.key === body.key) || null });
    }
    if (body.op !== "add") return Response.json({ error: "Unknown request" }, { status: 400 });
    const all = await blobs(job);
    // the file has to be one of this job's document files (or none, for typed / pasted text)
    const file = body.url ? all.find(b => b.url === body.url && /^team\/docs\/[\w-]+\/f-[\w-]+\.\w{1,5}$/.test(b.pathname)) : null;
    if (body.url && !file) return Response.json({ error: "That file isn't saved online." }, { status: 400 });
    if (!textOk(all, body.textUrl)) return Response.json({ error: "Those words aren't saved online." }, { status: 400 });
    if (!file && !body.textUrl) return Response.json({ error: "Nothing to add." }, { status: 400 });
    const rec = { url: file ? file.url : "", size: file ? file.size : 0, type: str(body.type, 100), textUrl: body.textUrl || "", name: "Document", kind: "other", num: "", pages: 0, how: "none", chars: 0, at: now, by, pos: who ? str(who.r, 40) : "" };
    fields(body, rec);
    const src = (file || all.find(b => b.url === body.textUrl)).pathname, stamp = src.slice(src.lastIndexOf("/") + 3, src.lastIndexOf("."));
    try { await put(`team/docs/${job}/m-${stamp}.json`, JSON.stringify(rec), { access: "public", addRandomSuffix: false, allowOverwrite: false, contentType: "application/json" }); }
    catch (e) { if (/exist/i.test(String(e && e.message))) return Response.json({ error: "Already on the list." }, { status: 409 }); throw e; }
    return Response.json({ doc: { ...rec, key: stamp } });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}
