import { list, put } from "@vercel/blob";
import { whoIs, has } from "../lib/session.js";
import { jobOk, jobKey, isFld } from "../lib/team-store.js";
import { MODELS, H, bad, status, loadConf, saveConf, askJson, canAi, AI_WHO, noKey } from "../lib/ai.js";

// AI plan reading: settings, what's been read on a job, and "find what I mean".
// GET              -> { key, on, ready, model, models, phrases }
// GET ?job=<id>    -> the same + sheets: [{ id, at, url }]  (every sheet the AI has read on this job)
// GET ?job=<id>&sheet=<id> -> what the AI read on that sheet: { name, at, by, model, sz, w, h, title, notes: [{ t, k, r }], cost }
// POST { op: "set", on, model, phrases }  admins turn it on/off and pick the model; office people can change the key phrases
// POST { op: "ask", q }  -> { phrases: [...] }  other ways the same thing is written on drawings (about a penny)
const who0 = { id: "open", n: "Office", r: "admin", p: "admin" };
// v207 (Jonathan 2026-11-25: "add it only in admin for now"): only Admin logins see it or spend on it
export const ADMIN_ONLY = AI_WHO; // v215: Admin and Estimator
const okId = id => typeof id === "string" && /^[\w-]{1,80}$/.test(id);
async function sheetsOf(job) {
  const out = []; let cursor;
  do { const r = await list({ prefix: `team/ai/${jobKey(job)}/`, limit: 1000, cursor }); out.push(...r.blobs); cursor = r.hasMore ? r.cursor : undefined; } while (cursor);
  return out.map(b => ({ id: (/\/([\w-]+)\.json$/.exec(b.pathname) || [])[1], at: new Date(b.uploadedAt).getTime(), url: b.url })).filter(x => x.id);
}

export async function GET(request) {
  try {
    const who = await whoIs(request) || who0, u = new URL(request.url), job = u.searchParams.get("job"), sheet = u.searchParams.get("sheet");
    const st = await status();
    if (!canAi(who)) Object.assign(st, { ready: false, adminOnly: true });
    if (!job) return Response.json(st, { headers: H });
    if (!okId(job) && !/^[^/]{1,120}$/.test(job)) return bad("Which job?");
    if (!(await jobOk(who, job))) return bad("That job isn't shared with you.", 403);
    if (isFld(job)) return bad("AI is off on the field side.", 403); // v260
    const sheets = await sheetsOf(job);
    if (u.searchParams.get("flags")) {
      if (!canAi(who)) return bad(ADMIN_ONLY, 403);
      // v249: fold copies saved by earlier runs into one flag each (once; saved back so every login sees the clean list)
      const o = await loadFlags(job), n = o.flags.length; o.flags = dedupeFlags(o.flags, o.d || {});
      if (o.flags.length < n) { o.folded = n - o.flags.length; await saveFlags(job, o); }
      return Response.json(o, { headers: H });
    }
    if (sheet) {
      const s = sheets.find(x => x.id === jobKey(sheet)); if (!s) return bad("The AI hasn't read that sheet.", 404);
      const r = await fetch(s.url + "?v=" + s.at, { cache: "no-store" }); if (!r.ok) return bad("Couldn't open what the AI read.", 502);
      return Response.json({ ...(await r.json()), id: s.id, at: s.at }, { headers: H });
    }
    return Response.json({ ...st, sheets: sheets.map(({ id, at }) => ({ id, at })) }, { headers: H });
  } catch (e) { return bad(e.message || "Couldn't check the AI.", 500); }
}

export async function POST(request) {
  try {
    const who = await whoIs(request) || who0, b = await request.json().catch(() => ({}));
    if (b.op === "set") {
      const c = await loadConf(), admin = has(who, "admin");
      if (("on" in b || "model" in b) && !admin) return bad("Only an admin can turn the AI on or off.", 403);
      if ("on" in b) c.on = !!b.on;
      if ("model" in b) { if (!MODELS[b.model]) return bad("Pick one of the listed AI models."); c.model = b.model; }
      if (Array.isArray(b.phrases)) c.phrases = [...new Set(b.phrases.map(p => String(p || "").replace(/\s+/g, " ").trim().slice(0, 80)).filter(Boolean))].slice(0, 60);
      await saveConf({ on: c.on, model: c.model, phrases: c.phrases, by: who.n || "Office", at: new Date().toISOString() });
      return Response.json(await status(), { headers: H });
    }
    if (b.op === "ask") {
      if (!canAi(who)) return bad(ADMIN_ONLY, 403);
      const st = await status();
      if (!st.key) return bad(noKey(), 400);
      if (!st.on) return bad("The AI is turned off on the Admin page.", 400);
      const q = String(b.q || "").replace(/\s+/g, " ").trim().slice(0, 120); if (!q) return bad("What should it look for?");
      const r = await askJson(st.model, {
        system: "You help an electrical estimator search the text of construction drawings (electrical, lighting, power, fire alarm, low voltage, mechanical and architectural sheets).",
        content: [{ type: "text", text: `They searched for: "${q}"\n\nList up to 15 short phrases (1 to 4 words each) that are how the same thing is likely written on drawings: the phrase itself, abbreviations, spelled-out forms, singular and plural, and common alternate wordings or tags used on electrical drawings. Only phrases that mean the same thing, nothing broader.` }],
        schema: { type: "object", properties: { phrases: { type: "array", items: { type: "string" } } }, required: ["phrases"], additionalProperties: false },
        maxTokens: 4000,
      });
      const phrases = [...new Set([q, ...(r.out.phrases || []).map(p => String(p).trim()).filter(p => p && p.length <= 60)])].slice(0, 16);
      return Response.json({ phrases, cost: r.cost }, { headers: H });
    }
    // v247: the project's name and address from the words of a job's first sheets (cover sheet, title block). About a penny.
    if (b.op === "jobinfo") {
      if (!canAi(who)) return bad(ADMIN_ONLY, 403);
      const st = await status();
      if (!st.key || !st.on) return bad("The AI is off.", 400);
      const text = String(b.text || "").slice(0, 24000); if (text.length < 20) return bad("No words to read.");
      const S = { type: "string" };
      const r = await askJson(st.model, {
        system: "You read the words of the first sheets of a construction drawing set (cover sheet and title blocks) for an electrical estimator. Lines marked [BIG] are large text.",
        content: [{ type: "text", text: `${text}\n\nWhat is this project's name (the building or project, like "Estill Springs Church of the Nazarene" or "Hangar One", not a sheet title, not the architect or engineer firm) and the address where the project will be built (not the architect's, engineer's, owner's office or contractor's address)? Leave anything you can't find as an empty string; don't guess.` }],
        schema: { type: "object", properties: { name: S, street: S, city: S, state: S, zip: S }, required: ["name", "street", "city", "state", "zip"], additionalProperties: false },
        maxTokens: 2000,
      });
      const o = r.out || {}, t = v => String(v || "").replace(/\s+/g, " ").trim().slice(0, 120);
      return Response.json({ name: t(o.name), street: t(o.street), city: t(o.city), state: t(o.state).slice(0, 20), zip: t(o.zip).slice(0, 10), cost: r.cost }, { headers: H });
    }
    // v253: a sub's emailed quote (low voltage, fire alarm...) rewritten for our proposal: priced systems with counts, exclusions, notes. About a penny.
    if (b.op === "subquote") {
      if (!canAi(who)) return bad(ADMIN_ONLY, 403);
      const st = await status();
      if (!st.key || !st.on) return bad("The AI is off.", 400);
      const text = String(b.text || "").slice(0, 20000); if (text.length < 20) return bad("Paste the quote first.");
      const S = { type: "string" }, N = { type: "number" };
      const r = await askJson(st.model, {
        system: "You help an electrical contractor put a subcontractor's emailed quote (low voltage, fire alarm, security, cameras, data, sound and similar systems) into the contractor's own proposal to a general contractor or owner. You write in the contractor's voice: short, plain, professional, third person, no first person (no I, we, my), no greetings, no thanks, no sales talk, and never the subcontractor's name, company, people or phone numbers.",
        content: [{ type: "text", text: `The subcontractor's quote, pasted from an email:\n"""\n${text}\n"""\n\nReturn:\n- systems: one entry per priced system, in the order the quote lists them. name: the system's name in title case (like "Background Music System", "Data/TV Cabling"). amt: the price exactly as written, as a number (no rounding, never invent or change a price). summary: one or two short sentences saying what the system includes and how it works, written for the proposal; it goes to the customer, so NEVER put any price, unit price, rate, dollar amount or "priced at" wording in it (the price is only in amt) (keep brand names like Honeywell, Reolink, Panduit, FireLite; leave the counts for items; keep any limit that belongs to that system, like "Hardware such as network switches and wireless access points is not included."). items: every piece of equipment with a quantity that the quote names for that system, as qty (a number; "a", "an", "the" or no number = 1; "two" = 2) and text (short, sentence case, keep the brand/model, like "Ceiling speakers (JBL)" or "Smoke detectors"). Never add equipment the quote doesn't name.\n- notes: everything else worth keeping, reworded professionally. kind "excl" = something not included that the customer should see on the proposal (like "Conduit rough-in, raceway and 120V circuits for low voltage systems"; write it as a thing, not a sentence starting with "Not"). kind "clar" = a condition or assumption the customer should see with a system (like "Fire alarm priced as a full system until the sprinkler and mechanical details are known."); put that system's name in sys. kind "internal" = only for the electrical contractor (like what the sub left out that the contractor may need to price themselves, or that the system may not be required by code). One idea per note. Leave out greetings, thanks and sign-offs.\n- company: the subcontractor's company or person if the quote names one, else "".\n- total: the quote's grand total if it states one, else 0.` }],
        schema: { type: "object", properties: {
          systems: { type: "array", items: { type: "object", properties: { name: S, amt: N, summary: S, items: { type: "array", items: { type: "object", properties: { qty: N, text: S }, required: ["qty", "text"], additionalProperties: false } } }, required: ["name", "amt", "summary", "items"], additionalProperties: false } },
          notes: { type: "array", items: { type: "object", properties: { text: S, kind: { type: "string", enum: ["excl", "clar", "internal"] }, sys: S }, required: ["text", "kind", "sys"], additionalProperties: false } },
          company: S, total: N }, required: ["systems", "notes", "company", "total"], additionalProperties: false },
        maxTokens: 8000,
      });
      const o = r.out || {}, t = (v, n = 600) => String(v || "").replace(/\s+/g, " ").trim().slice(0, n);
      return Response.json({
        systems: (o.systems || []).slice(0, 40).map(s => ({ name: t(s.name, 120), amt: Math.max(0, +s.amt || 0), summary: t(s.summary, 1200), items: (s.items || []).slice(0, 80).map(i => ({ q: Math.max(0, +i.qty || 0), t: t(i.text, 160) })).filter(i => i.t) })).filter(s => s.name),
        notes: (o.notes || []).slice(0, 40).map(n => ({ text: t(n.text, 600), kind: ["excl", "clar", "internal"].includes(n.kind) ? n.kind : "internal", sys: t(n.sys, 120) })).filter(n => n.text),
        company: t(o.company, 120), total: Math.max(0, +o.total || 0), cost: r.cost }, { headers: H });
    }
    if (b.op === "review" || b.op === "decide") {
      if (!canAi(who)) return bad(ADMIN_ONLY, 403);
      if (!b.job || !(await jobOk(who, b.job))) return bad("That job isn't shared with you.", 403);
      if (isFld(b.job)) return bad("AI is off on the field side.", 403); // v260
      if (b.op === "decide") return Response.json(await decide(who, b.job, String(b.id || ""), ["r", "y", "q", "n", "w"].includes(b.d) ? b.d : null, b.note), { headers: H });
      const st = await status();
      if (!st.key) return bad(noKey(), 400);
      if (!st.on) return bad("The AI is turned off on the Admin page.", 400);
      return Response.json(await review(who, st, b.job, b.sheets), { headers: H });
    }
    return bad("Unknown request.");
  } catch (e) { return bad(e.message || "The AI didn't answer.", e.status || 500); }
}

/* ---------- v214 AI Reader coworker (Jonathan 2026-11-27: "co workers in the app ... others read everything and mark it up") ----------
   After the AI has read the sheets (aiscan), the Reader goes over the words of a group of sheets at once and flags what an
   electrical estimator must not miss. Flags are saved with the job (team/aiflags/<job>.json) and show as teal boxes until
   someone turns each one into a red note, yellow note or RFI, or skips it. Nothing counts until a person accepts it.
   { at, by, flags: [{ id, sheet, name, r: [x, y, w, h], t, cat, lvl, why, ask, at, by, model }], d: { <flagId>: { d: "r"|"y"|"q"|"n", by, at } }, runs: [...] } */
export const FLAG_CATS = ["scope", "alternate", "material", "device", "lighting", "equipment", "lowvolt", "general", "conflict", "question"];
const READER = `You are an experienced commercial electrical estimator's second set of eyes. You get the words an AI copied off a job's drawing sheets
(and spec pages if they were loaded as sheets), as numbered blocks like [s2n14]. Flag the blocks an estimator must not miss when pricing the electrical work:
- scope: work by others / by owner / not in contract (NIC) / owner furnished contractor installed (OFCI) / by EC / by division 26 vs 23 or 28,
- alternate: alternates, allowances, unit prices, add/deduct items, phasing,
- material: required materials or methods (conduit types, MC allowed or not, aluminum, minimum wire size, plenum rated, home run rules, separate neutrals, copper only),
- device: device requirements (GFCI, AFCI, tamper or weather resistant, hospital or spec grade, colors, mounting heights that change the device or box, USB, floor boxes),
- lighting: fixture schedule items, emergency or battery units, lighting controls, occupancy and daylight sensors, dimming, lighting control panels, programming,
- equipment: equipment connections, disconnects, VFDs, starters (and who furnishes them), generators, transfer switches, EV chargers, solar,
- lowvolt: fire alarm, data, security, access control, AV, nurse call, empty raceway systems,
- general: temporary power, permits, testing, commissioning, demolition, existing to remain or relocate, working hours, coordination that costs money,
- conflict: two sheets or a sheet and a spec say different things,
- question: something unclear or missing that needs an RFI.
Numbers, schedules and totals (v249, Jonathan 2026-12-14: an area schedule listing Entry 90 + First floor 4,878 + Second floor 1,348
= Total 6,317 SF was flagged as a "conflict" with the 4,500 SF footprint on the site plan):
- Schedule and table rows come as their own blocks, cells joined with " | ", in order under the schedule's title. Read the rows of one schedule
  together: a "Total" (or "Gross", "Sum") row adds up the rows above it, and each row is one part (one floor, area, panel or load) of that total.
- Different measures are not a conflict. A building's footprint (site plan, first floor outline, roof) is not its gross area: gross area adds up
  every floor, mezzanine, entry and canopy, so a two story building's total is bigger than its footprint. Likewise heated vs unheated area,
  one floor vs the whole building, one phase vs the whole job, existing vs new, connected load vs demand load, and a panel's bus vs its main breaker.
- Only call two numbers a conflict when they describe the very same thing (same floor, same area, same equipment) and still differ after you work
  it out. Before writing any flag about numbers, do the math yourself from the blocks. If the parts add up to the total (or are within rounding),
  there is nothing to flag.
- In "math", show the numbers and the arithmetic you checked, with what each number is (like "First floor 4,878 + second floor 1,348 + entry 90
  = 6,316 SF; the schedule's total says 6,317 SF, 1 SF off, rounding" or "Site plan footprint 4,918 SF is the first floor only, not a conflict").
  Write "" when the flag isn't about numbers.
Only flag things that change the price, the counts or what gets bought, or that a careful estimator would write down. Skip boilerplate code references,
sheet titles, plain room names, plain device tags and anything obvious. One flag per item; if the same thing is written on several sheets, flag it once and list
all its block numbers. Level: "red" = it changes price, counts or materials; "yellow" = good to know; "rfi" = needs a question to the architect or engineer.
"why" is one or two short plain-English sentences to the estimator saying what to do about it (like "Price tamper resistant receptacles everywhere, not standard.").
For "rfi" also write "ask": the question to send, polite and specific. Write at most 80 flags, the most important first.
Also write "summary": a short scope summary for the estimator, 4 to 12 lines, each with a heading (like "Our scope", "By others",
"Alternates", "Lighting", "Power and equipment", "Fire alarm and low voltage", "Watch out for") and one or two plain sentences,
with the block numbers it comes from so they can check it on the drawings. Only say what the blocks say; don't guess.
Also say whether this looks like a national account: a job for a national or regional chain, brand or franchise (stores, restaurants, banks,
hotels, pharmacies, auto parts, dollar stores and the like) that has its own prototype drawings, standards, national vendors or owner-furnished
packages. Give the brand name, why you think so, and the block numbers. And list every contact on the sheets that has an email address or phone
number (name, company, role, email, phone, block numbers), copying emails exactly as written.`;
const FLAG_SCHEMA = {
  type: "object",
  properties: {
    flags: { type: "array", items: { type: "object", properties: {
    refs: { type: "array", items: { type: "string" } },
    cat: { type: "string", enum: FLAG_CATS },
    lvl: { type: "string", enum: ["red", "yellow", "rfi"] },
    why: { type: "string" }, ask: { type: "string" }, math: { type: "string" },
  }, required: ["refs", "cat", "lvl", "why", "ask", "math"], additionalProperties: false } },
    summary: { type: "array", items: { type: "object", properties: {
      head: { type: "string" }, text: { type: "string" }, refs: { type: "array", items: { type: "string" } },
    }, required: ["head", "text", "refs"], additionalProperties: false } },
    national: { type: "object", properties: {
      is: { type: "string", enum: ["yes", "no", "maybe"] }, brand: { type: "string" }, why: { type: "string" }, refs: { type: "array", items: { type: "string" } },
    }, required: ["is", "brand", "why", "refs"], additionalProperties: false },
    contacts: { type: "array", items: { type: "object", properties: {
      name: { type: "string" }, company: { type: "string" }, role: { type: "string" }, email: { type: "string" }, phone: { type: "string" }, refs: { type: "array", items: { type: "string" } },
    }, required: ["name", "company", "role", "email", "phone", "refs"], additionalProperties: false } },
  },
  required: ["flags", "summary", "national", "contacts"], additionalProperties: false,
};
const flagKey = job => `team/aiflags/${jobKey(job)}.json`;
export async function loadFlags(job) {
  try {
    const { blobs } = await list({ prefix: flagKey(job) });
    const b = blobs.find(x => x.pathname === flagKey(job));
    if (b) { const r = await fetch(b.url + "?v=" + new Date(b.uploadedAt).getTime(), { cache: "no-store" }); if (r.ok) { const o = await r.json(); return { flags: [], d: {}, runs: [], sums: [], ...o }; } }
  } catch (e) {}
  return { flags: [], d: {}, runs: [], sums: [] };
}
const saveFlags = (job, o) => put(flagKey(job), JSON.stringify(o), { access: "public", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json", cacheControlMaxAge: 0 });
/* v249 "AI was wrong" (Jonathan 2026-12-14): a person marks a flag wrong (and can say why). The last ones, from every job, go with the next
   AI Reader run so it doesn't make the same mistake twice. team/admin/ai-wrong.json = { list: [{ id, job, t, why, cat, note, by, at }] } */
const WRONG = "team/admin/ai-wrong.json";
export async function loadWrong() {
  try {
    const { blobs } = await list({ prefix: WRONG });
    const b = blobs.find(x => x.pathname === WRONG);
    if (b) { const r = await fetch(b.url + "?v=" + new Date(b.uploadedAt).getTime(), { cache: "no-store" }); if (r.ok) { const o = await r.json(); return Array.isArray(o.list) ? o.list : []; } }
  } catch (e) {}
  return [];
}
const saveWrong = l => put(WRONG, JSON.stringify({ list: l.slice(-40) }), { access: "public", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json", cacheControlMaxAge: 0 });
export const wrongText = l => !l.length ? "" : `People checked past flags from this AI Reader and marked these WRONG. Don't make the same kind of mistake again:\n${
  l.slice(-25).map(w => `- It flagged "${String(w.t).slice(0, 200)}" saying "${String(w.why).slice(0, 240)}"${w.note ? `. The person said: "${String(w.note).slice(0, 300)}"` : ""}`).join("\n")}\n\n`;
/* v249 (Jonathan 2026-12-14: "over half the ai flags are the same thing copied"): the same general note is printed on many sheets and
   big jobs are checked in groups of sheets, so each group flagged it again. Same thing = same kind and the same words (or nearly the
   same words with the same numbers) in the quote or in the AI's note. The copies fold into one flag that lists the other pages. */
const toks = t => String(t || "").toLowerCase().replace(/[^a-z0-9.\-\/ ]+/g, " ").split(/\s+/).map(w => w.replace(/^[.\-\/]+|[.\-\/]+$/g, "")).filter(w => w.length > 1);
const nums = t => toks(t).filter(w => /\d/.test(w)).sort().join(" ");
const jac = (a, b) => { const A = new Set(a), B = new Set(b); if (!A.size || !B.size) return 0; let n = 0; A.forEach(x => { if (B.has(x)) n++; }); return n / (A.size + B.size - n); };
export function sameFlag(a, b) {
  if (a.cat !== b.cat && !(a.lvl === "rfi" && b.lvl === "rfi")) return false;
  const ta = toks(a.t), tb = toks(b.t), wa = toks(a.why), wb = toks(b.why);
  if ((ta.join(" ") === tb.join(" ") && ta.length) || (wa.join(" ") === wb.join(" ") && wa.length > 3)) return true;
  if (nums(a.t + " " + a.why) !== nums(b.t + " " + b.why)) return false; // LP-2 is not LP-3
  return jac(ta, tb) >= 0.7 || jac(wa, wb) >= 0.6;
}
// keeps the first of each set of copies (a decided one before an undecided one) and adds the copies' pages to its "also on"
export function dedupeFlags(flags, d = {}) {
  const order = [...flags].sort((a, b) => (d[b.id] ? 1 : 0) - (d[a.id] ? 1 : 0)), out = [];
  for (const f of order) {
    const k = out.find(x => sameFlag(x, f) && !(d[x.id] && d[f.id]));
    if (!k) { out.push({ ...f, also: [...(f.also || [])] }); continue; }
    const names = [f.sheet !== k.sheet ? f.name || "another sheet" : null, ...(f.also || [])].filter(n => n && n !== k.name);
    k.also = [...new Set([...(k.also || []), ...names])].slice(0, 12);
  }
  return flags.map(f => out.find(x => x.id === f.id)).filter(Boolean);
}
const rid = () => Math.random().toString(36).slice(2, 10);
const MAX_CHARS = 320000; // about 80k tokens of drawing words in one go; the app sends bigger jobs in groups of sheets
export async function review(who, st, job, sheetIds) {
  const all = await sheetsOf(job), want = [...new Set((sheetIds || []).map(String))].slice(0, 200), got = [];
  for (let i = 0; i < want.length; i += 8) await Promise.all(want.slice(i, i + 8).map(async (id, k) => {
    const s = all.find(x => x.id === jobKey(id)); if (!s) return;
    try { const r = await fetch(s.url + "?v=" + s.at, { cache: "no-store" }); if (r.ok) got[i + k] = { id, ...(await r.json()) }; } catch (e) {}
  }));
  const reads = got.filter(Boolean);
  if (!reads.length) throw Object.assign(new Error("The AI hasn't read these sheets yet. Read them first."), { status: 400 });
  let text = "", n = 0;
  reads.forEach((s, i) => {
    text += `\n=== Sheet s${i}: ${s.name || "(not named)"}${s.title ? " · " + s.title : ""} ===\n`;
    (s.notes || []).forEach((b, j) => { if (b && b.t) { text += `[s${i}n${j}] (${b.k}) ${b.t}\n`; n++; } });
  });
  if (!n) throw Object.assign(new Error("The AI found no words on these sheets."), { status: 400 });
  if (text.length > MAX_CHARS) throw Object.assign(new Error("Too many words to check at once."), { status: 413 });
  const wrong = await loadWrong(), prev = await loadFlags(job), inGroup = new Set(reads.map(s => s.id));
  const before = prev.flags.filter(f => !inGroup.has(f.sheet)).slice(0, 120);
  const already = before.length ? `Already flagged from the job's other sheets (don't flag these again; skip anything that is the same thing):\n${before.map(f => `- (${f.cat}) "${String(f.t).slice(0, 160)}": ${String(f.why).slice(0, 160)}`).join("\n")}\n\n` : "";
  const r = await askJson(st.model, { system: READER, effort: "medium", content: [{ type: "text", text: `The job's sheets:\n${text}\n\n${already}${wrongText(wrong)}${(st.phrases || []).length ? `This company also always wants these flagged wherever they show up (their "key phrases"): ${st.phrases.join("; ")}.\n\n` : ""}Flag what the estimator must not miss.` }], schema: FLAG_SCHEMA, maxTokens: 32000 });
  const now = new Date().toISOString(), fresh = [];
  const refsOf = a => (a || []).map(x => /^\[?s(\d+)n(\d+)\]?$/.exec(String(x).trim())).filter(Boolean).map(m => ({ s: reads[+m[1]], b: reads[+m[1]] && (reads[+m[1]].notes || [])[+m[2]] })).filter(x => x.s && x.b);
  (r.out.flags || []).slice(0, 80).forEach(f => {
    const refs = refsOf(f.refs);
    if (!refs.length) return;
    const s = refs[0].s, here = refs.filter(x => x.s === s).map(x => x.b.r);
    const x0 = Math.min(...here.map(q => q[0])), y0 = Math.min(...here.map(q => q[1])), x1 = Math.max(...here.map(q => q[0] + q[2])), y1 = Math.max(...here.map(q => q[1] + q[3]));
    const also = [...new Set(refs.filter(x => x.s !== s).map(x => x.s.name || "another sheet"))];
    fresh.push({ id: rid(), sheet: s.id, name: String(s.name || "").slice(0, 120), r: [x0, y0, Math.max(8, x1 - x0), Math.max(8, y1 - y0)],
      t: refs.filter(x => x.s === s).map(x => x.b.t).join(" … ").slice(0, 600), also: also.slice(0, 8),
      cat: FLAG_CATS.includes(f.cat) ? f.cat : "general", lvl: ["red", "yellow", "rfi"].includes(f.lvl) ? f.lvl : "yellow",
      why: String(f.why || "").slice(0, 500), math: String(f.math || "").slice(0, 600), ask: f.lvl === "rfi" ? String(f.ask || "").slice(0, 800) : "", at: now, by: who.n || "Office", model: r.model });
  });
  const o = await loadFlags(job), sheets = new Set(reads.map(s => s.id)), dec = o.d || {};
  // a new run replaces the undecided flags on these sheets; flags someone already decided stay, and the same thing isn't flagged twice
  const keep = o.flags.filter(f => !sheets.has(f.sheet) || dec[f.id]);
  const same = (a, b) => a.sheet === b.sheet && a.t.toLowerCase() === b.t.toLowerCase();
  o.flags = dedupeFlags([...keep, ...fresh.filter(f => !keep.some(k => same(k, f)))], dec);
  // the scope summary from this group of sheets replaces the one from any earlier run on the same sheets
  const lines = (r.out.summary || []).slice(0, 16).map(l => ({ head: String(l.head || "").slice(0, 60), text: String(l.text || "").slice(0, 600),
    refs: refsOf(l.refs).slice(0, 6).map(x => ({ sheet: x.s.id, name: String(x.s.name || "").slice(0, 120), r: x.b.r, t: String(x.b.t).slice(0, 300) })) })).filter(l => l.text);
  o.sums = [...(o.sums || []).filter(g => !(g.sheets || []).some(id => sheets.has(id))), { sheets: [...sheets], at: now, by: who.n || "Office", lines }];
  // national account and contacts (Jonathan 2026-11-27: "is it a national account and if it is list the email so they can be copy and pasted")
  const refOf = a => refsOf(a).slice(0, 4).map(x => ({ sheet: x.s.id, name: String(x.s.name || "").slice(0, 120), r: x.b.r, t: String(x.b.t).slice(0, 300) }));
  const nat = r.out.national || {}, nOld = o.national && !(o.national.sheets || []).every(id => sheets.has(id)) ? o.national : null;
  const nNew = { is: ["yes", "no", "maybe"].includes(nat.is) ? nat.is : "no", brand: String(nat.brand || "").slice(0, 80), why: String(nat.why || "").slice(0, 400), refs: refOf(nat.refs), sheets: [...sheets] };
  const rank = { yes: 2, maybe: 1, no: 0 };
  o.national = nOld && rank[nOld.is] > rank[nNew.is] ? nOld : nNew;
  const EM = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, cs = (o.contacts || []).filter(c => !sheets.has(c.sheet));
  const addC = c => { const e = String(c.email || "").trim().toLowerCase(); if (e && cs.some(x => x.email.toLowerCase() === e)) return; if (!e && !c.phone) return;
    if (!e && cs.some(x => !x.email && x.phone === c.phone)) return; cs.push(c); };
  (r.out.contacts || []).slice(0, 60).forEach(c => { const rf = refOf(c.refs); const m = String(c.email || "").match(EM);
    addC({ name: String(c.name || "").slice(0, 80), company: String(c.company || "").slice(0, 80), role: String(c.role || "").slice(0, 60), email: m ? m[0] : "", phone: String(c.phone || "").slice(0, 40), sheet: rf[0] ? rf[0].sheet : reads[0].id, refs: rf }); });
  // any email the AI copied off a sheet but didn't list as a contact
  reads.forEach(sh => (sh.notes || []).forEach(b => (String(b.t || "").match(EM) || []).forEach(e => addC({ name: "", company: "", role: "", email: e, phone: "", sheet: sh.id, refs: [{ sheet: sh.id, name: String(sh.name || "").slice(0, 120), r: b.r, t: String(b.t).slice(0, 300) }] }))));
  o.contacts = cs.slice(0, 150);
  o.runs = [...(o.runs || []), { at: now, by: who.n || "Office", sheets: reads.length, flags: fresh.length, cost: r.cost, model: r.model }].slice(-50);
  o.at = now; o.by = who.n || "Office";
  await saveFlags(job, o);
  return { ...o, cost: r.cost, added: fresh.filter(f => o.flags.some(x => x.id === f.id)).length };
}
export async function decide(who, job, id, d, note) {
  const o = await loadFlags(job), f = o.flags.find(x => x.id === id);
  if (!f) throw Object.assign(new Error("That AI flag is gone. Open the AI Reader again."), { status: 404 });
  o.d = o.d || {};
  const was = o.d[id], at = new Date().toISOString(), why = String(note || "").replace(/\s+/g, " ").trim().slice(0, 400);
  if (d) o.d[id] = { d, by: who.n || "Office", at, ...(d === "w" && why ? { note: why } : {}) }; else delete o.d[id];
  await saveFlags(job, o);
  // "AI was wrong" teaches the next run; undoing it takes the lesson back
  if (d === "w" || (was && was.d === "w")) {
    const l = (await loadWrong()).filter(w => w.id !== id);
    if (d === "w") l.push({ id, job: String(job).slice(0, 80), t: String(f.t || "").slice(0, 300), why: String(f.why || "").slice(0, 300), cat: f.cat, note: why, by: who.n || "Office", at });
    await saveWrong(l);
  }
  return o;
}
