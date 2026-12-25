// Used by the "Test app" workflow. After a merge stops on conflicts, this settles them only when every conflict is
// nothing but a different version number (v266 vs v267 and so on): it keeps the higher one. Anything else is a real
// clash, and the script exits 1 so the workflow leaves that change out of the test app.
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
const files = execSync("git diff --name-only --diff-filter=U", { encoding: "utf8" }).split("\n").filter(Boolean);
if (!files.length) process.exit(1);
const plain = s => s.replace(/\bv\d{3}\b/g, "vX");
const top = s => Math.max(0, ...[...s.matchAll(/\bv(\d{3})\b/g)].map(m => +m[1]));
for (const f of files) {
  const lines = readFileSync(f, "utf8").split("\n"), out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("<<<<<<< ")) { out.push(lines[i]); continue; }
    const ours = [], theirs = []; let j = i + 1;
    for (; j < lines.length && !lines[j].startsWith("=======") && !lines[j].startsWith("||||||| "); j++) ours.push(lines[j]);
    if (lines[j] && lines[j].startsWith("||||||| ")) for (j++; j < lines.length && !lines[j].startsWith("======="); j++);
    for (j++; j < lines.length && !lines[j].startsWith(">>>>>>> "); j++) theirs.push(lines[j]);
    if (j >= lines.length) process.exit(1);
    const a = ours.join("\n"), b = theirs.join("\n");
    if (plain(a) !== plain(b)) { console.log("Real clash in " + f); process.exit(1); }
    out.push(...(top(b) > top(a) ? theirs : ours));
    i = j;
  }
  writeFileSync(f, out.join("\n"));
  execSync(`git add -- "${f}"`);
}
console.log("Settled version-number clashes in " + files.join(", "));
