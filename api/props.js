import { list, put, del } from "@vercel/blob";
import { whoIs, has } from "../lib/session.js";
import { jobOk as mayOpen } from "../lib/team-store.js";

// Saved proposals (v236, Jonathan 2026-12-03: "when i say make proposal it saves that copy so i can look back later at
// the date and time printed it and i can view it"). Every time someone makes a proposal or change order PDF, the app
// uploads that exact PDF (api/prop-upload) and then tells this file who made it and when:
//   team/props/<job>/p-<time>-<random>.pdf   the PDF itself, never changed
//   team/props/<job>/m-<time>-<random>.json  { key, url, name, made, by, kind, co, alt, total, ... } one per PDF
// Only logins with "Prices, bid sheet and proposal" (cost) get here (middleware.js). Admin can delete one.
const okId = id => typeof id === "string" && /^[\w-]{1,80}$/.test(id);
async function blobs(job) {
  const out = [];
  let cursor;
  do {
    const r = await list({ prefix: `team/props/${job}/`, limit: 1000, cursor });
    out.push(...r.blobs);
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  return out;
}
const str = (v, n) => String(v == null ? "" : v).slice(0, n);
const keyOf = pathname => (/\/m-([\w-]{1,120})\.json$/.exec(pathname) || [])[1] || "";

export async function GET(request) {
  try {
    const id = new URL(request.url).searchParams.get("id");
    if (!okId(id) || !await mayOpen(await whoIs(request), id)) return Response.json({ error: "Bad job" }, { status: 400 });
    const metas = (await blobs(id)).filter(b => /\/m-[\w-]+\.json$/.test(b.pathname))
      .sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt)).slice(0, 500);
    const props = (await Promise.all(metas.map(async b => {
      try { const r = await fetch(b.url, { cache: "no-store" }); if (!r.ok) return null; return { ...(await r.json()), key: keyOf(b.pathname) }; }
      catch (e) { return null; }
    }))).filter(Boolean).sort((a, b) => String(b.made || b.at).localeCompare(String(a.made || a.at)));
    return Response.json({ props }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}

// { op: "add", id: <job>, url: <the PDF just uploaded>, name, made, kind, co, alt, total, number }
// { op: "delete", id: <job>, key }   Admin only: takes the PDF and its line off the list
export async function POST(request) {
  try {
    const body = await request.json(), job = body.id, who = await whoIs(request);
    if (!okId(job) || !await mayOpen(who, job)) return Response.json({ error: "Bad request" }, { status: 400 });
    const all = await blobs(job);
    if (body.op === "delete") {
      if (!has(who, "admin")) return Response.json({ error: "Only an admin can delete a saved proposal." }, { status: 403 });
      const m = all.find(b => keyOf(b.pathname) === str(body.key, 130) && body.key);
      if (!m) return Response.json({ ok: true });
      const p = all.find(b => b.pathname === `team/props/${job}/p-${keyOf(m.pathname)}.pdf`);
      await del([m.url, ...(p ? [p.url] : [])]);
      return Response.json({ ok: true });
    }
    if (body.op !== "add") return Response.json({ error: "Unknown request" }, { status: 400 });
    // the PDF has to be one of this job's saved proposal files
    const pdf = all.find(b => b.url === body.url && /^team\/props\/[\w-]+\/p-[\w-]+\.pdf$/.test(b.pathname));
    if (!pdf) return Response.json({ error: "That PDF isn't saved online." }, { status: 400 });
    const now = new Date(), made = Date.parse(body.made), co = body.co && typeof body.co === "object" ? body.co : null, alt = body.alt && typeof body.alt === "object" ? body.alt : null;
    const rec = {
      url: pdf.url, size: pdf.size, name: str(body.name, 200),
      // the time it was made on the device (it may reach the internet a bit later); never in the future
      made: new Date(Number.isFinite(made) && made <= now.getTime() + 6e4 && made > now.getTime() - 30 * 864e5 ? made : now.getTime()).toISOString(),
      at: now.toISOString(), by: who ? str(who.n, 60) : "", pos: who ? str(who.r, 40) : "",
      kind: co ? "co" : "base",
      co: co ? { n: +co.n || 0, ...(+co.rev > 0 ? { rev: Math.min(999, Math.floor(+co.rev)) } : {}), name: str(co.name, 120), deduct: !!co.deduct } : null, // v276 keeps the revision number
      ...(body.why === "rev" ? { why: "rev" } : {}), // v276: saved by ↻ Update (new rev), the old revision's copy
      alt: alt ? { n: +alt.n || 0, name: str(alt.name, 120) } : null,
      total: Number.isFinite(+body.total) ? Math.round(+body.total * 100) / 100 : null,
      number: str(body.number, 40),
    };
    const stamp = pdf.pathname.slice(pdf.pathname.lastIndexOf("/p-") + 3, -4);
    try { await put(`team/props/${job}/m-${stamp}.json`, JSON.stringify(rec), { access: "public", addRandomSuffix: false, allowOverwrite: false, contentType: "application/json" }); }
    catch (e) { if (/exist/i.test(String(e && e.message))) return Response.json({ error: "Already on the list." }, { status: 409 }); throw e; }
    return Response.json({ rec: { ...rec, key: stamp } });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}
