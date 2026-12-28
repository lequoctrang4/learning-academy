// Usage: node scripts/validate_seed.mjs public/seed/<file>.json ...
import { readFileSync } from "node:fs";
let bad = 0;
for (const f of process.argv.slice(2)) {
  const errs = [];
  let c;
  try { c = JSON.parse(readFileSync(f, "utf8")); } catch (e) { console.log(`✗ ${f}: ${e.message}`); bad++; continue; }
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(c.id || "")) errs.push("id invalid");
  if (!c.title) errs.push("title missing");
  const uids = new Set(), tids = new Set();
  for (const [i, u] of (c.units || []).entries()) {
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(u.id || "")) errs.push(`unit ${i} id invalid`);
    if (uids.has(u.id)) errs.push(`dup unit ${u.id}`); uids.add(u.id);
    if (!u.title) errs.push(`unit ${u.id} title missing`);
    if (!["module", "page", undefined].includes(u.kind)) errs.push(`unit ${u.id} kind`);
    for (const t of u.tasks || []) { if (tids.has(t.id)) errs.push(`dup task ${t.id}`); tids.add(t.id); if (!t.html && !t.text) errs.push(`task ${t.id} empty`); }
    const html = (u.contentHtml || "") + (u.ledeHtml || "");
    // unescaped < inside <pre> that is not a known tag
    for (const m of html.matchAll(/<pre>([\s\S]*?)<\/pre>/g)) {
      const stray = m[1].replace(/<\/?span[^>]*>/g, "").match(/<[a-zA-Z/!]/);
      if (stray) errs.push(`unit ${u.id}: unescaped "<" in <pre> near: ${m[1].slice(Math.max(0, stray.index - 30), stray.index + 30).replace(/\n/g, " ")}`);
    }
    if (Buffer.byteLength(JSON.stringify(u)) > 900000) errs.push(`unit ${u.id} too large`);
  }
  const mods = (c.units || []).filter((u) => u.kind !== "page");
  console.log(`${errs.length ? "✗" : "✓"} ${f}: ${c.title} · ${mods.length} module · ${(c.units || []).length - mods.length} page · ${tids.size} task · ${(Buffer.byteLength(JSON.stringify(c)) / 1024).toFixed(0)} KB`);
  for (const e of errs) console.log("   - " + e);
  if (errs.length) bad++;
}
process.exit(bad ? 1 : 0);
