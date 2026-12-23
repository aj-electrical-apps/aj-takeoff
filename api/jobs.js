import { list, put, del } from "@vercel/blob";
import { whoIs, roleKey, has } from "../lib/session.js";
import { loadTeam, jobsFor, jobNosFor, isFld, estOf, canEst, fieldEdit, jobOk } from "../lib/team-store.js";

// The team's jobs, kept in Vercel Blob so everyone using the app sees the same list.
// Every save of a job is its own JSON file at team/data/<job id>/m<details>-<random>.json, uploaded straight
// from the app (api/team-upload). <details> is the job's name, GC, bid date and so on, so listing the files
// is enough to show the job list without opening them. The newest file for a job is its current copy; the few
// before it are kept in case one needs to come back. A deleted job gets a small "deleted" file on top.
// Plan sheets are their own images under team/sheet/<job id>/, listed inside each job's JSON.
const KEEP = 4; // the current copy plus three older ones

const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");
function parse(b) {
  const m = /^team\/data\/([\w-]{1,80})\/m([A-Za-z0-9_-]+)-[A-Za-z0-9]+\.json$/.exec(b.pathname);
  if (!m) return null;
  let d = {};
  try { d = JSON.parse(Buffer.from(m[2], "base64url").toString()); } catch (e) {}
  return { id: m[1], name: d.n || "Untitled job", customer: d.c || "", address: d.a || "", bidDate: d.b || "", created: d.cr || "", updated: d.u || "", sheets: d.s || 0, by: d.by || "",
    deleted: d.d ? String(b.uploadedAt) : undefined, url: b.url, saved: new Date(b.uploadedAt).toISOString(), size: b.size };
}
async function files(prefix) {
  const out = [];
  let cursor;
  do {
    const r = await list({ prefix, limit: 1000, cursor });
    r.blobs.forEach(b => { const f = parse(b); if (f) out.push(f); });
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => b.saved.localeCompare(a.saved));
}
const jobFiles = id => files(`team/data/${id}/`);
const okId = id => typeof id === "string" && /^[\w-]{1,80}$/.test(id);

export async function GET(request) {
  try {
    const q = new URL(request.url).searchParams, id = q.get("id");
    const who = await whoIs(request), mine = who && roleKey(who.r) === "sub" ? jobsFor((await loadTeam()).users, who) : null; // a sub sees only the jobs shared with them
    const may = f => !mine || mine.has(f) || (isFld(f) && mine.has(estOf(f)));
    if (id) {
      if (!okId(id) || !may(id) || !(await jobOk(who, id))) return Response.json({ error: "Bad job" }, { status: 400 });
      const [current] = await jobFiles(id);
      return Response.json({ current: current || null }, { headers: { "Cache-Control": "no-store" } });
    }
    const newest = new Map();
    (await files("team/data/")).forEach(f => { if (!newest.has(f.id)) newest.set(f.id, f); });
    // job numbers: any job online without one gets the next number (it never changes after)
    let nos = {};
    try { nos = await jobNosFor([...newest.values()].filter(f => !f.deleted && !isFld(f.id))); } catch (e) {}
    newest.forEach(f => { const n = nos[estOf(f.id)]; if (n) f.no = n; if (isFld(f.id)) f.field = estOf(f.id); }); // v260: a field side has its estimate's job number
    // v260: without the estimating side, an estimate whose field side is started isn't listed (only its field side)
    const est = canEst(who), fldOn = id => { const f = newest.get("fld-" + id); return !!f && !f.deleted; };
    const jobs = [...newest.values()].filter(f => (q.get("all") === "1" || !f.deleted) && may(f.id) && (est || isFld(f.id) || !fldOn(f.id))).sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
    return Response.json({ jobs }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}

// { op: "tidy", id }    after a save: removes all but the newest few copies of that job
// { op: "delete", id, by }   { op: "restore", id }
export async function POST(request) {
  try {
    const body = await request.json();
    if (!okId(body.id)) return Response.json({ error: "Bad job" }, { status: 400 });
    // v260: the field side's people save its field side (tidy after a save); deleting jobs stays with the estimate's people
    const who = await whoIs(request);
    if (who && !has(who, "edit") && !(body.op === "tidy" && isFld(body.id) && fieldEdit(who) && await jobOk(who, body.id))) return Response.json({ error: "Your position doesn't have access to that. Ask an admin." }, { status: 403 });
    const all = await jobFiles(body.id);
    if (body.op === "tidy") {
      const extra = all.slice(KEEP).map(f => f.url);
      if (extra.length) await del(extra);
      return Response.json({ removed: extra.length });
    }
    if (body.op === "delete") {
      const cur = all[0];
      if (!cur || cur.deleted) return Response.json({ ok: true }); // never saved online, or already deleted
      const d = { d: 1, n: cur.name, u: new Date().toISOString(), by: String(body.by || "").slice(0, 40) };
      await put(`team/data/${body.id}/m${b64(d)}.json`, "{}", { access: "public", contentType: "application/json", addRandomSuffix: true });
      return Response.json({ ok: true });
    }
    if (body.op === "restore") {
      const marks = [];
      for (const f of all) { if (!f.deleted) break; marks.push(f.url); }
      if (marks.length) await del(marks);
      return Response.json({ ok: true });
    }
    return Response.json({ error: "Unknown request" }, { status: 400 });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}
