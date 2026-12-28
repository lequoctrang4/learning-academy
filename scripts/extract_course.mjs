// One-off: convert the hand-written course HTML into the course JSON format (see COURSE_FORMAT.md).
import { readFileSync, writeFileSync } from "node:fs";

const src = readFileSync(new URL("./source-data-engineer-claude.html", import.meta.url), "utf8");
const attr = (tag, name) => (tag.match(new RegExp(name + '="([^"]*)"')) || [])[1] || "";
const strip = (s) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

const sections = [...src.matchAll(/<section class="view"([^>]*)>([\s\S]*?)<\/section>/g)];
const course = {
  id: "data-engineer-claude",
  title: "Data Engineer cùng Claude",
  heroHtml: "Làm Data Engineer<br>cùng <em>Claude</em>",
  eyebrow: "Khoá tự học · 11 module · ~4 tuần buổi tối",
  description: "",
  level: "Trung cấp",
  duration: "~4 tuần",
  tags: ["DuckDB", "dbt", "Claude Code", "Claude API"],
  order: 1,
  published: true,
  overviewHtml: "",
  units: [],
};

for (const [, open, body] of sections) {
  const id = attr(open, "id"), group = attr(open, "data-group");
  if (id === "home") {
    course.description = strip((body.match(/<p class="lede">([\s\S]*?)<\/p>/) || [])[1] || "");
    const start = body.indexOf("<h2>Pipeline bạn sẽ xây</h2>");
    const end = body.indexOf("<h2>Tất cả module</h2>");
    course.overviewHtml = body.slice(start, end).trim();
    continue;
  }
  const header = (body.match(/<header>([\s\S]*?)<\/header>/) || [])[1] || "";
  const unit = {
    id,
    kind: group === "module" ? "module" : "page",
    no: attr(open, "data-no"),
    title: attr(open, "data-title"),
    blurb: attr(open, "data-blurb"),
    eyebrow: strip((header.match(/<span class="eyebrow">([\s\S]*?)<\/span>/) || [])[1] || ""),
    heading: strip((header.match(/<h1>([\s\S]*?)<\/h1>/) || [])[1] || ""),
    ledeHtml: ((header.match(/<p class="lede">([\s\S]*?)<\/p>/) || [])[1] || "").trim(),
    chips: [...header.matchAll(/<span class="chip">([\s\S]*?)<\/span>/g)].map((m) => strip(m[1])),
    contentHtml: "",
    tasks: [],
  };
  let content = body.replace(/<header>[\s\S]*?<\/header>/, "");
  const ti = content.indexOf('<div class="tasks"');
  if (ti >= 0) {
    const tasksHtml = content.slice(ti);
    unit.tasks = [...tasksHtml.matchAll(/<input type="checkbox" data-id="([^"]+)"><span>([\s\S]*?)<\/span><\/label>/g)]
      .map((m) => ({ id: m[1], html: m[2].trim() }));
    content = content.slice(0, ti);
  }
  unit.contentHtml = content.trim();
  course.units.push(unit);
}

writeFileSync(new URL("../public/seed/data-engineer-claude.json", import.meta.url), JSON.stringify(course, null, 2));
console.log(course.units.map((u) => `${u.id} ${u.kind} tasks=${u.tasks.length} html=${u.contentHtml.length}`).join("\n"));
console.log("overview", course.overviewHtml.length, "desc", course.description.slice(0, 60));
