import { whoIs, has } from "../lib/session.js";
import { conf, jobNoIn } from "./drive.js";

/* v267 (Jonathan 2026-12-25): save into the From App Drive folder that another Claude files from.
   The app only ADDS files there, in one subfolder per job named like "26-014 Job name" (the helper finds the folder that starts with
   the job number, or makes it). Same name already there = the new file gets " (2)" on the end. Nothing is ever renamed, written
   over or deleted, and the helper script only accepts files from this app's own file storage.
   POST { jobNo, jobName, name, text, mime }        a small text file (status file, pricing .csv)
   POST { jobNo, jobName, name, url, size, mime }   a file already uploaded through api/out-upload.js (PDFs, any size)
   jobNo "" = the From App folder itself (status of a file that didn't match any job) */
const H = { "Cache-Control": "no-store" };
const bad = (error, status = 400) => Response.json({ error }, { status, headers: H });
const who0 = { id: "open", n: "Office", r: "admin", p: "admin" };
const okBlob = u => /^https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com\/team\/(out|props)\/[\w-]{1,80}\/[\w.-]{1,200}$/i.test(String(u || ""));
// v272: a sub's quote saved in the job's Documents (its file, team/docs/<job>/f-...) can be copied to From App too
const okDoc = u => /^https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com\/team\/docs\/[\w-]{1,80}\/f-[\w-]{1,120}\.\w{1,5}$/i.test(String(u || ""));
const clean = (s, n) => String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/\s+/g, " ").trim().slice(0, n);

export async function GET(request) {
  const c = await conf().catch(() => null), jf = c && c.jf && c.jf.from ? c.jf : null;
  return Response.json({ on: !!jf, fromName: jf ? jf.fromName || "From App" : "" }, { headers: H });
}

export async function POST(request) {
  try {
    const who = await whoIs(request) || who0;
    if (!(has(who, "cost") || has(who, "edit") || has(who, "admin"))) return bad("Your position can't save to the From App folder.", 403);
    const c = await conf(), jf = c && c.jf && c.jf.from ? c.jf : null;
    if (!jf) return bad("The From App folder isn't set up. An Admin sets it up once: Admin > Company & settings > Google Drive folders.", 409);
    const b = await request.json().catch(() => ({}));
    const jobNo = jobNoIn(b.jobNo), name = clean(b.name, 180);
    if (b.jobNo && !jobNo) return bad("That job number doesn't look like 26-014.");
    if (!name || /^\.+$/.test(name)) return bad("What's the file called?");
    const body = { op: "save", jobNo, jobName: clean(b.jobName, 90), name, mime: clean(b.mime, 80) || "application/octet-stream" };
    if (typeof b.text === "string") { if (b.text.length > 2e6) return bad("That text is too long."); body.text = b.text; }
    else { if (!okBlob(b.url) && !okDoc(b.url)) return bad("Which file?"); body.url = b.url; body.size = Math.max(0, Math.round(+b.size || 0)); if (!body.size) return bad("How big is the file?"); }
    const r = await fetch(c.url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ ...body, key: c.key }), redirect: "follow", cache: "no-store" });
    const t = await r.text(); let o;
    try { o = JSON.parse(t); } catch (e) { return bad("The Drive helper didn't answer right. Check its web address on the Admin page.", 502); }
    if (o.error) return bad(o.error === "Wrong key" ? "The Drive helper's key doesn't match. Set it up again from the Admin page." : "Google Drive said: " + o.error, 502);
    return Response.json({ ok: true, id: o.id || "", name: o.name || name, folder: o.folder || "" }, { headers: H });
  } catch (e) { return bad(e.message || "Couldn't save to Drive.", 502); }
}
