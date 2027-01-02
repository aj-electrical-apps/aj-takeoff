// Positions and what each one can do (Jonathan 2026-10-30: "a full admin page so I can pick what access each position has").
// The Admin page edits the list; it's saved with the people in team/admin/users-*.json. Admin always has everything.
export const PERMS = [
  ["edit", "Change the estimate", "Counts, runs, office mark-ups, sheets, new jobs"],
  ["cost", "Prices, bid sheet and proposal", "Total cost and every dollar amount"],
  ["hours", "Man hours by category", "Hours allotted to each part of the job, no dollars"],
  ["tracker", "Bid tracker", ""],
  ["lists", "Parts lists and labor rates", "Changes wait for an admin's OK"],
  ["counts", "Count sheet, supplier sheet and underground", ""],
  ["order", "Order page", "Material order from the drawings"],
  ["marks", "Their own mark-ups", "Office mark-ups show faded, and they can hide them"],
  ["scale", "Measure and set the scale", "Their scale is used only where the office hasn't set one"],
  ["notesdel", "Delete sent messages", "Remove a Highlight & send message after it's sent (like the COO and CEO)"],
  ["pins", "Turn location pins green", "Mark a pin done once it's laid out in the field (the mark-up crew)"],
  ["inst", "Mark rough-in / trim-out", "On a won job's field side, tap a count to turn it green (roughed in), then blue (trimmed out), and a conduit run green (conduit in), then purple (wire pulled and terminated)"],
  ["instbad", "Mark work not good enough (red)", "Turn a count or run red, take a picture, circle the problem and send it to the person who has to fix it"],
  ["assign", "Assign daily work", "On a won job's field side, give a foreman or sub their work for the day, move unfinished work to another day and see who finished their day (with their pictures)"],
  ["fixok", "Close repairs", "Check a repair the sub or foreman says is fixed, then close it or send it back"],
  ["subs", "Add subcontractors", "Give a sub a password and pick which jobs they see"],
  ["sheets", "Add and replace sheets", "Upload plans, photos and blank sheets, swap in a revised sheet (addendum) and name sheets. The counts and prices stay the office's"],
  ["est", "Estimating side", "Open jobs on the estimating side. Without it, once a job is won they only see its field side (its own drawings), never the estimate"],
  ["precon", "Precon counts", "Every tool, but what they add goes in their own precon layer, never the estimate. They can take estimate counts off the Order page"],
];
export const ALL = PERMS.map(p => p[0]);
export const DEFAULT_POSITIONS = [
  { key: "admin", name: "Admin", perms: ALL },
  { key: "estimator", name: "Estimator", perms: ALL },
  { key: "pm", name: "Project manager", perms: ["cost", "hours", "tracker", "lists", "counts", "order", "marks", "scale", "subs", "sheets", "est", "inst", "instbad", "assign", "fixok"] },
  { key: "super", name: "Superintendent", perms: ["hours", "counts", "order", "marks", "scale", "sheets", "inst", "instbad", "assign", "fixok"] },
  { key: "foreman", name: "Foreman", perms: ["marks", "scale", "inst", "instbad", "fixok"] },
  // subs see only the jobs a PM shares with them (Jonathan 2026-10-30)
  { key: "sub", name: "Subcontractor", perms: ["marks"] },
  // Jonathan 2026-11-04: precon sees everything and uses every tool, but only changes its own counts (no "edit")
  { key: "precon", name: "Precon", perms: ALL.filter(p => p !== "edit" && p !== "sheets" && p !== "inst" && p !== "instbad" && p !== "assign" && p !== "fixok") },
];
// v226: "known" = the access boxes that existed when the Admin page last saved a position. A box added since then
// (like "sheets") starts the way that position starts by default; after that the Admin page's choice counts.
const OLD = ALL.filter(p => p !== "sheets" && p !== "est" && p !== "inst" && p !== "instbad" && p !== "assign" && p !== "fixok"); // positions saved before v226 knew these ("est" came in v260, "inst" in v265, "assign"/"fixok" in v273)
const fresh = p => {
  const known = Array.isArray(p.known) ? p.known : OLD, def = DEFAULT_POSITIONS.find(d => d.key === String(p.key));
  const perms = (p.perms || []).filter(x => ALL.includes(x));
  ALL.forEach(x => { if (!known.includes(x) && def && def.perms.includes(x) && !perms.includes(x)) perms.push(x); });
  return { key: String(p.key), name: String(p.name || p.key), perms, known: [...ALL] };
};
export const SUB = "sub";
const LEGACY = { office: "estimator", field: "super" };
export const roleKey = r => LEGACY[r] || r;
export function positionsOf(saved) {
  const list = Array.isArray(saved) && saved.length ? saved.map(fresh) : DEFAULT_POSITIONS.map(p => ({ ...p, perms: [...p.perms] }));
  const admin = list.find(p => p.key === "admin");
  if (admin) admin.perms = [...ALL]; else list.unshift({ key: "admin", name: "Admin", perms: [...ALL] });
  if (!list.some(p => p.key === "precon")) list.push({ ...DEFAULT_POSITIONS.find(p => p.key === "precon"), perms: ALL.filter(p => p !== "edit" && p !== "sheets" && p !== "inst" && p !== "instbad" && p !== "assign" && p !== "fixok") }); // added 2026-11-04
  if (!list.some(p => p.key === SUB)) list.push({ ...DEFAULT_POSITIONS.find(p => p.key === SUB), perms: ["marks"] }); // the PM's sub sign-ins need it
  return list;
}
// what a role can do: admin gets "admin" too
export function permsFor(positions, role) {
  const k = roleKey(role);
  if (k === "admin") return [...ALL, "admin"];
  const p = positionsOf(positions).find(x => x.key === k);
  return p ? [...p.perms] : [];
}
