import { list, put } from "@vercel/blob";
import { whoIs } from "../lib/session.js";
import { jobOk, jobKey, isFld } from "../lib/team-store.js";
import { H, bad, status, askJson, canAi, AI_WHO } from "../lib/ai.js";

/* ---------- v217 AI Counter coworker (Jonathan 2026-11-27: "lets build the take off count tool ... keep it separate from the read one
   in case i dont like it"). Kept apart from the AI Reader on purpose: own file, own saved data (team/aicount/<job>/<sheet>.json),
   own button in the app. To remove it: delete this file and the "AI Counter" block in index.html.
   The app cuts a sheet into a grid of tiles; Claude puts a point on every electrical device symbol it sees and names it.
   Nothing counts until a person picks which count type each kind is and taps Add.
   POST { job, sheet, name, w, h, tiles: [{ x, y, w, h, iw, ih, data }], types: [{ id, name }] }
     -> { name, at, by, model, cost, legend, marks: [{ id, x, y, kind, tag, type }], d: {} }
   POST { op: "decide", job, sheet, ids: [...], d: "y" | "n" | null }   y = added as a count, n = dropped
   GET ?job=<id>               -> { sheets: [{ id, at }] }
   GET ?job=<id>&sheet=<id>    -> the saved count for that sheet */
const SYSTEM = `You help an electrical estimator count devices on construction drawings. You get one drawing sheet cut into numbered tiles
that overlap a little. Find every electrical device SYMBOL drawn on the plan (not in the legend, schedules, details, title block or notes):
receptacles (duplex, quad, GFCI, weatherproof, dedicated, floor boxes, USB), switches (single pole, 3-way, 4-way, dimmer, occupancy sensor),
light fixtures (by their type tag, like A, B2, F5, EM), exit signs, emergency lights, junction boxes, disconnects, data and phone outlets,
fire alarm devices (smoke, heat, horn strobe, strobe, pull station), panels and equipment connections.
For each symbol give the tile it is on and its center point in that tile's own pixels (x across from the left, y down from the top),
a short plain kind name used the same way every time (like "Duplex receptacle", "GFCI receptacle", "Single pole switch", "Light type A",
"Exit sign", "Smoke detector"), and the tag or label written beside it if any (like A, F5, WP, GFI, "a").
Use the legend on the sheet, if there is one, to know what each symbol means. If the job's own count types are listed, use the matching
one's name as the kind and its id as "type"; otherwise leave "type" empty. A symbol in the overlap of two tiles goes in only one of them.
Symbols are drawn turned to suit the wall or room they are on: the same symbol can be turned any way (up, sideways, upside down, at an angle)
or flipped, and it is still the SAME device. The legend shows each symbol only one way. So never decide what a symbol is from which way it faces
on the page. Judge it by its shape compared to itself: the outline (circle, square, triangle, half circle), how many lines go through or stick
out of it, whether those lines are parallel to each other or cross each other, what is filled in, and the letters or numbers beside it.
For example a circle with two parallel lines is a duplex receptacle whether the lines run up and down, across, or slanted; a circle with two
pairs of lines crossing each other is a quad (double duplex), never a duplex; a circle with one line is a single receptacle.
Words like vertical, horizontal, left, right, up and down in the legend or in a count type only say how the legend happened to draw it.
When the legend says "vertical" and "horizontal" lines together, that means lines that cross each other. Tags and letters stay upright and
are read as usual.
Don't guess: leave out anything you can't tell is an electrical device. Also give "legend": one line per symbol meaning you read off the legend,
describing the symbol by its shape compared to itself (like "circle with two parallel lines"), not by vertical or horizontal.`;
/* v250 (Jonathan 2026-12-14: the legend draws a duplex with vertical lines, on the plan the same duplex sits sideways on another wall: "its the
   same thing just facing a different direction"). Symbol words that name a direction are turned into words about the symbol itself, so the
   Counter never takes a turned symbol for a different device. Same function as symRel() in index.html. */
export function symRel(t) {
  let s = String(t || "");
  const v = /\bvertical(ly)?\b/i.test(s), h = /\bhorizontal(ly)?\b/i.test(s);
  if (v && h) return s.replace(/\b(vertical|horizontal)(ly)?\b/gi, (m, w) => w.toLowerCase() === "vertical" ? "parallel" : "crossing");
  if (!v && !h) return s;
  return s.replace(/\b(vertical|horizontal)(ly)?\s+(lines|bars|marks|strokes)\b/gi, "parallel $3").replace(/\s*\b(vertical|horizontal)(ly)?\b/gi, "").trim();
}
const SCHEMA = {
  type: "object",
  properties: {
    legend: { type: "array", items: { type: "string" } },
    marks: { type: "array", items: { type: "object", properties: {
      tile: { type: "integer" }, x: { type: "integer" }, y: { type: "integer" },
      kind: { type: "string" }, tag: { type: "string" }, type: { type: "string" },
    }, required: ["tile", "x", "y", "kind", "tag", "type"], additionalProperties: false } },
  },
  required: ["legend", "marks"], additionalProperties: false,
};
/* v244 AI Setup (Jonathan 2026-12-10: "program the AI to look for the lighting schedule and then look at dedicated receptacles and standard
   off the legend to make everything up based on our tools"). The AI reads the light fixture schedule and the symbol legend on a sheet and
   matches each fixture type and each legend device to one of the app's own toolbox kinds. Nothing is made until a person checks the list.
   POST { op: "setup", job, sheet, name, w, h, tiles, kinds: ["cat|Type", ...] }
     -> { schedule, legend, fixtures: [{ type, desc, maker, model, watts, volts, mount, em, kind }], devices: [{ name, looks, tag, kind, note }],
          units: [{ tag, what, panel, ckt, volts, brk, poles, phase, mca, disc, fused, fuse, wire }] (v256), cost, model } */
const SETUP_SYSTEM = `You help an electrical estimator set up a takeoff before counting. You get one drawing sheet cut into numbered tiles that overlap a little.
Find two things on it, if they are there:
1. The light fixture schedule (also called luminaire schedule or lighting fixture schedule). Give one entry per fixture type row: the type tag
   exactly as written (like A, A1, F5, X1, EM), the description, manufacturer, catalog / model number, watts, volts, mounting, and whether it has
   an emergency battery or is an emergency fixture.
2. The electrical symbol legend (symbols list). Give one entry per DEVICE symbol a person would count on the plans: receptacles (standard duplex,
   dedicated, GFCI, weatherproof, quad, floor, USB, special purpose), switches, dimmers, occupancy and vacancy sensors, light fixtures, exit signs,
   emergency lights, junction boxes, disconnects, panels, data, phone, cameras, fire alarm devices and the like. Skip lines for wiring, conduit,
   home runs, circuit tags, abbreviations, keynote bubbles, detail and section marks.
   For each: the name exactly as the legend writes it, a short description of what the symbol looks like (like "circle with two lines and a
   triangle"), and any letters drawn with the symbol (like GFI, WP, D, USB, 3, OS). On the plans the same symbol is drawn turned any way to suit
   the wall, so describe it by its shape compared to itself, never by which way it faces on the page: say "two parallel lines" (not "two vertical
   lines"), "two pairs of lines crossing" (not "two vertical and two horizontal lines"), "one line" (not "one horizontal line").
For every fixture and device, pick the ONE toolbox kind from the list given that is the same thing, and copy it exactly (like "rcp|Dedicated receptacle").
Be strict: a dedicated receptacle is "Dedicated receptacle", not "Duplex"; a GFCI is "GFCI"; a weatherproof GFCI is "WR GFCI"; a dedicated GFCI is
"Dedicated GFCI". If nothing in the list is really the same thing, leave kind empty and say in "note" what it is, so the estimator can decide.
Never make up a kind that isn't in the list. If a word is too small to read, leave it out rather than guess.
Say whether you found a light fixture schedule and whether you found a symbol legend on this sheet.
3. v256: the units that need a disconnect, read off any panel schedule, mechanical equipment (connection) schedule or equipment schedule on
   the sheet: rooftop units, condensers, heat pumps, air handlers, furnaces, fan coils, unit heaters, make-up air, ERV/DOAS, exhaust fans,
   pumps, water heaters, boilers, chillers, compressors, walk-in coolers and freezers, kitchen equipment, elevators and the like. One entry per
   unit (not per panel row): its tag exactly as written (like RTU-1, CU-2, EF-3, WH-1; "" if none), what it is, the panel and circuit number(s),
   the voltage as written (the panel's voltage line, or the unit's own like "208/3/60" or "460V 3PH"), the breaker trip amps (or MOCP / max fuse),
   the poles (1, 2 or 3), the phase (1 or 3; a 3-pole breaker is 3 phase, 1 or 2 poles on a panel is single phase; 0 if you can't tell),
   MCA (minimum circuit amps) if written, the disconnect size if the drawings give one (like "60A/3P NF" = 60), whether it is fused and the fuse
   amps, and the wire as written if the schedule gives it (like "3#8, #10G, 3/4\"C"), else "". Use 0 for any number you can't read; don't guess.
   Skip lights, receptacles, spares and spaces.`;
const SETUP_SCHEMA = {
  type: "object",
  properties: {
    schedule: { type: "boolean" }, legend: { type: "boolean" },
    fixtures: { type: "array", items: { type: "object", properties: {
      type: { type: "string" }, desc: { type: "string" }, maker: { type: "string" }, model: { type: "string" }, watts: { type: "string" },
      volts: { type: "string" }, mount: { type: "string" }, em: { type: "boolean" }, kind: { type: "string" },
    }, required: ["type", "desc", "maker", "model", "watts", "volts", "mount", "em", "kind"], additionalProperties: false } },
    devices: { type: "array", items: { type: "object", properties: {
      name: { type: "string" }, looks: { type: "string" }, tag: { type: "string" }, kind: { type: "string" }, note: { type: "string" },
    }, required: ["name", "looks", "tag", "kind", "note"], additionalProperties: false } },
    units: { type: "array", items: { type: "object", properties: {
      tag: { type: "string" }, what: { type: "string" }, panel: { type: "string" }, ckt: { type: "string" }, volts: { type: "string" },
      brk: { type: "integer" }, poles: { type: "integer" }, phase: { type: "integer" }, mca: { type: "number" }, disc: { type: "integer" },
      fused: { type: "boolean" }, fuse: { type: "integer" }, wire: { type: "string" },
    }, required: ["tag", "what", "panel", "ckt", "volts", "brk", "poles", "phase", "mca", "disc", "fused", "fuse", "wire"], additionalProperties: false } },
  },
  required: ["schedule", "legend", "fixtures", "devices", "units"], additionalProperties: false,
};
const num = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(+v || 0)));
const key = (job, sheet) => `team/aicount/${jobKey(job)}/${jobKey(sheet)}.json`;
const save = (job, sheet, o) => put(key(job, sheet), JSON.stringify(o), { access: "public", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json", cacheControlMaxAge: 0 });
async function sheetsOf(job) {
  const out = []; let cursor;
  do { const r = await list({ prefix: `team/aicount/${jobKey(job)}/`, limit: 1000, cursor }); out.push(...r.blobs); cursor = r.hasMore ? r.cursor : undefined; } while (cursor);
  return out.map(b => ({ id: (/\/([\w-]+)\.json$/.exec(b.pathname) || [])[1], at: new Date(b.uploadedAt).getTime(), url: b.url })).filter(x => x.id);
}
async function load(job, sheet) {
  const s = (await sheetsOf(job)).find(x => x.id === jobKey(sheet)); if (!s) return null;
  const r = await fetch(s.url + "?v=" + s.at, { cache: "no-store" }); return r.ok ? { ...(await r.json()), at: s.at } : null;
}
const rid = () => Math.random().toString(36).slice(2, 10);
const who0 = { id: "open", n: "Office", r: "admin", p: "admin" };

export async function GET(request) {
  try {
    const who = await whoIs(request) || who0, u = new URL(request.url), job = u.searchParams.get("job"), sheet = u.searchParams.get("sheet");
    if (!canAi(who)) return bad(AI_WHO, 403);
    if (!job || !(await jobOk(who, job))) return bad("That job isn't shared with you.", 403);
    if (sheet) { const o = await load(job, sheet); return o ? Response.json(o, { headers: H }) : bad("The AI hasn't counted that sheet.", 404); }
    return Response.json({ sheets: (await sheetsOf(job)).map(({ id, at }) => ({ id, at })) }, { headers: H });
  } catch (e) { return bad(e.message || "Couldn't open the AI count.", 500); }
}

export async function POST(request) {
  try {
    const who = await whoIs(request) || who0;
    if (!canAi(who)) return bad(AI_WHO, 403);
    const b = await request.json().catch(() => null);
    if (!b || !b.job || !b.sheet) return bad("Which sheet?");
    if (!(await jobOk(who, b.job))) return bad("That job isn't shared with you.", 403);
    if (isFld(b.job)) return bad("AI is off on the field side.", 403); // v260
    if (b.op === "decide") {
      const o = await load(b.job, b.sheet); if (!o) return bad("That AI count is gone. Count the sheet again.", 404);
      o.d = o.d || {}; (Array.isArray(b.ids) ? b.ids : []).slice(0, 2000).forEach(id => { if (["y", "n"].includes(b.d)) o.d[id] = b.d; else delete o.d[id]; });
      await save(b.job, b.sheet, o); return Response.json({ ...o, at: Date.now() }, { headers: H });
    }
    if (b.op === "setup") return setup(b, who);
    if (b.op === "panels") return panels(b, who);
    if (!Array.isArray(b.tiles) || !b.tiles.length || b.tiles.length > 16) return bad("Send the sheet's tiles.");
    const st = await status();
    if (!st.key) return bad("The AI isn't set up (no ANTHROPIC_API_KEY in Vercel).", 400);
    if (!st.on) return bad("The AI is turned off on the Admin page.", 400);
    const W = num(b.w, 1, 1e6), Hh = num(b.h, 1, 1e6);
    const tiles = b.tiles.map(t => ({ x: num(t.x, 0, W), y: num(t.y, 0, Hh), w: num(t.w, 1, W), h: num(t.h, 1, Hh), iw: num(t.iw, 1, 8000), ih: num(t.ih, 1, 8000), data: String(t.data || "") }));
    if (tiles.some(t => !/^[A-Za-z0-9+/=]{100,}$/.test(t.data))) return bad("A tile of the sheet couldn't be read.");
    const types = (Array.isArray(b.types) ? b.types : []).slice(0, 300).map(t => ({ id: String(t.id || "").slice(0, 80), name: String(t.name || "").replace(/\s+/g, " ").slice(0, 200) })).filter(t => t.id && t.name);
    const content = [];
    tiles.forEach((t, i) => { content.push({ type: "text", text: `Tile ${i + 1} of ${tiles.length} (${t.iw} x ${t.ih} pixels):` }); content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: t.data } }); });
    content.push({ type: "text", text: `Sheet name in the app: ${String(b.name || "").slice(0, 120) || "(not named)"}.\n${types.length ? `The job's own count types (id: name):\n${types.map(t => `${t.id}: ${symRel(t.name)}`).join("\n")}` : "The job has no count types yet."}\nA symbol turned any way is the same device as the legend shows.\nCount every electrical device symbol on all ${tiles.length} tiles.` });
    const r = await askJson(st.model, { system: SYSTEM, content, schema: SCHEMA, maxTokens: 32000 });
    // tile pixels -> sheet pixels; the same kind found twice in an overlap counts once
    const marks = [], near = Math.max(W, Hh) * 0.006;
    (r.out.marks || []).slice(0, 3000).forEach(m => {
      const t = tiles[num(m.tile, 1, tiles.length) - 1]; if (!t) return;
      const x = num(t.x + num(m.x, 0, t.iw) * t.w / t.iw, 0, W), y = num(t.y + num(m.y, 0, t.ih) * t.h / t.ih, 0, Hh);
      const kind = String(m.kind || "").replace(/\s+/g, " ").trim().slice(0, 60) || "Device";
      if (marks.some(o => o.kind === kind && Math.hypot(o.x - x, o.y - y) < near)) return;
      marks.push({ id: rid(), x, y, kind, tag: String(m.tag || "").trim().slice(0, 20), type: types.some(t2 => t2.id === m.type) ? m.type : "" });
    });
    const out = { name: String(b.name || "").slice(0, 120), at: new Date().toISOString(), by: who.n || "Office", model: r.model, w: W, h: Hh,
      legend: (r.out.legend || []).slice(0, 80).map(l => symRel(String(l).slice(0, 200))), marks, d: {}, cost: r.cost, cut: r.cut || undefined };
    await save(b.job, b.sheet, out);
    return Response.json({ ...out, at: Date.now() }, { headers: H });
  } catch (e) { return bad(e.message || "The AI couldn't count that sheet.", e.status || 500); }
}

// v244 AI Setup: read the fixture schedule + symbol legend on one sheet and match each to a toolbox kind
const txt = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);
async function setup(b, who) {
  if (!Array.isArray(b.tiles) || !b.tiles.length || b.tiles.length > 16) return bad("Send the sheet's tiles.");
  const st = await status();
  if (!st.key) return bad("The AI isn't set up (no ANTHROPIC_API_KEY in Vercel).", 400);
  if (!st.on) return bad("The AI is turned off on the Admin page.", 400);
  const W = num(b.w, 1, 1e6), Hh = num(b.h, 1, 1e6);
  const tiles = b.tiles.map(t => ({ iw: num(t.iw, 1, 8000), ih: num(t.ih, 1, 8000), data: String(t.data || "") }));
  if (tiles.some(t => !/^[A-Za-z0-9+/=]{100,}$/.test(t.data))) return bad("A tile of the sheet couldn't be read.");
  const kinds = [...new Set((Array.isArray(b.kinds) ? b.kinds : []).map(k => txt(k, 80)).filter(k => /^[a-z]+\|./.test(k)))].slice(0, 300);
  if (!kinds.length) return bad("Send the toolbox kinds.");
  const content = [];
  tiles.forEach((t, i) => { content.push({ type: "text", text: `Tile ${i + 1} of ${tiles.length} (${t.iw} x ${t.ih} pixels):` }); content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: t.data } }); });
  content.push({ type: "text", text: `Sheet name in the app: ${txt(b.name, 120) || "(not named)"} (${W} x ${Hh}).\nThe toolbox kinds (category|kind):\n${kinds.join("\n")}\nFind the light fixture schedule, the symbol legend and the units that need disconnects (panel and equipment schedules) on all ${tiles.length} tiles.` });
  const r = await askJson(st.model, { system: SETUP_SYSTEM, content, schema: SETUP_SCHEMA, maxTokens: 16000 });
  const ok = k => kinds.includes(txt(k, 80)) ? txt(k, 80) : "";
  const o = r.out || {};
  return Response.json({
    name: txt(b.name, 120), at: new Date().toISOString(), by: who.n || "Office", model: r.model, cost: r.cost, cut: r.cut || undefined,
    schedule: !!o.schedule, legend: !!o.legend,
    fixtures: (o.fixtures || []).slice(0, 150).map(f => ({ type: txt(f.type, 20), desc: txt(f.desc, 300), maker: txt(f.maker, 80), model: txt(f.model, 160), watts: txt(f.watts, 20),
      volts: txt(f.volts, 30), mount: txt(f.mount, 60), em: !!f.em, kind: ok(f.kind) })).filter(f => f.type || f.desc),
    devices: (o.devices || []).slice(0, 150).map(d => ({ name: txt(d.name, 120), looks: symRel(txt(d.looks, 160)), tag: txt(d.tag, 20), kind: ok(d.kind), note: txt(d.note, 200) })).filter(d => d.name),
    units: (o.units || []).slice(0, 200).map(u => ({ tag: txt(u.tag, 20), what: txt(u.what, 80), panel: txt(u.panel, 30), ckt: txt(u.ckt, 20), volts: txt(u.volts, 60),
      brk: num(u.brk, 0, 6000), poles: num(u.poles, 0, 3), phase: [1, 3].includes(+u.phase) ? +u.phase : 0, mca: Math.max(0, Math.min(6000, +u.mca || 0)),
      disc: num(u.disc, 0, 6000), fused: !!u.fused, fuse: num(u.fuse, 0, 6000), wire: txt(u.wire, 60) })).filter(u => u.tag || u.what),
  }, { headers: H });
}

/* v244 AI Panel reader (Jonathan 2026-12-10: "it needs to read the panel legend and double check all the counts and ... recommend wire feeds
   and wire size between all light and panels and switching"). Reads every panel schedule on one sheet: the panel, what feeds it, and every
   circuit's trip, poles, load and description. The app turns it into the panel's breaker list (after a person checks it).
   POST { op: "panels", job, sheet, name, w, h, tiles } -> { panels: [{ name, volts, main, bus, fed, loc, circuits: [{ ckt, desc, a, p, va, st }] }], cost, model } */
const PANEL_SYSTEM = `You read electrical panel schedules on construction drawings for an estimator. You get one drawing sheet cut into numbered tiles
that overlap a little. Find every panelboard, distribution panel and switchboard schedule on the sheet. For each one give:
the panel name as written (like LP-1, HA, MDP), the voltage line as written (like "208Y/120V 3PH 4W"), the main breaker amps (0 if main lugs only),
the bus amps, the name of the panel or switchboard it is fed from if the schedule or a riser note says so (else ""), its location if written,
and one entry for EVERY circuit row on both sides: circuit number(s) as written, the description, the breaker trip amps (0 if none), the poles (1, 2 or 3),
the connected load in VA for the whole circuit (convert kVA to VA; 0 if not given), and the status: "new", "spare" (breaker, nothing connected),
"space" (no breaker), or "existing". A 2- or 3-pole breaker is ONE entry, not one per row it spans.
Copy numbers exactly; if a number is too small to read, use 0 rather than guess. Skip panels that are only mentioned, not scheduled.`;
const PANEL_SCHEMA = {
  type: "object",
  properties: { panels: { type: "array", items: { type: "object", properties: {
    name: { type: "string" }, volts: { type: "string" }, main: { type: "integer" }, bus: { type: "integer" }, fed: { type: "string" }, loc: { type: "string" },
    circuits: { type: "array", items: { type: "object", properties: {
      ckt: { type: "string" }, desc: { type: "string" }, a: { type: "integer" }, p: { type: "integer" }, va: { type: "integer" },
      st: { type: "string", enum: ["new", "spare", "space", "existing"] },
    }, required: ["ckt", "desc", "a", "p", "va", "st"], additionalProperties: false } },
  }, required: ["name", "volts", "main", "bus", "fed", "loc", "circuits"], additionalProperties: false } } },
  required: ["panels"], additionalProperties: false,
};
async function panels(b, who) {
  if (!Array.isArray(b.tiles) || !b.tiles.length || b.tiles.length > 16) return bad("Send the sheet's tiles.");
  const st = await status();
  if (!st.key) return bad("The AI isn't set up (no ANTHROPIC_API_KEY in Vercel).", 400);
  if (!st.on) return bad("The AI is turned off on the Admin page.", 400);
  const tiles = b.tiles.map(t => ({ iw: num(t.iw, 1, 8000), ih: num(t.ih, 1, 8000), data: String(t.data || "") }));
  if (tiles.some(t => !/^[A-Za-z0-9+/=]{100,}$/.test(t.data))) return bad("A tile of the sheet couldn't be read.");
  const content = [];
  tiles.forEach((t, i) => { content.push({ type: "text", text: `Tile ${i + 1} of ${tiles.length} (${t.iw} x ${t.ih} pixels):` }); content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: t.data } }); });
  content.push({ type: "text", text: `Sheet name in the app: ${txt(b.name, 120) || "(not named)"}. Read every panel schedule on all ${tiles.length} tiles.` });
  const r = await askJson(st.model, { system: PANEL_SYSTEM, content, schema: PANEL_SCHEMA, maxTokens: 32000 });
  const A = v => num(v, 0, 6000);
  return Response.json({
    name: txt(b.name, 120), at: new Date().toISOString(), by: who.n || "Office", model: r.model, cost: r.cost, cut: r.cut || undefined,
    panels: ((r.out || {}).panels || []).slice(0, 40).map(p => ({ name: txt(p.name, 30), volts: txt(p.volts, 60), main: A(p.main), bus: A(p.bus), fed: txt(p.fed, 40), loc: txt(p.loc, 80),
      circuits: (p.circuits || []).slice(0, 200).map(c => ({ ckt: txt(c.ckt, 20), desc: txt(c.desc, 80), a: A(c.a), p: num(c.p, 1, 3), va: num(c.va, 0, 2e6),
        st: ["new", "spare", "space", "existing"].includes(c.st) ? c.st : "new" })) })).filter(p => p.name),
  }, { headers: H });
}
