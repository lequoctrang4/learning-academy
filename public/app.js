import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {
  getFirestore, collection, doc, getDoc, getDocs, query, where, orderBy,
  setDoc, onSnapshot, writeBatch,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import { firebaseConfig, ADMIN_EMAILS } from "./firebase-config.js";

const fb = initializeApp(firebaseConfig);
const auth = getAuth(fb);
const db = getFirestore(fb);

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") n.className = v;
    else if (k === "html") n.innerHTML = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v === true) n.setAttribute(k, "");
    else if (v !== false && v != null) n.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) n.append(kid);
  return n;
};
const app = $("#app");

// ---------------------------------------------------------------- state
let user = null;
let isAdmin = false;
const courseCache = new Map(); // id -> { course, units: [] }
let progress = { done: {}, notes: {}, updatedAt: null };
let progressCourseId = null;
let progressUnsub = null;
let progressRef = null;
let firstSnap = true;
let writing = false, writeAgain = false, writeTimer = null;
let currentRoute = null;

// ---------------------------------------------------------------- utils
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.classList.add("show");
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), 2400);
}
function setSync(mode) {
  const s = $("#sync");
  if (!mode) { s.hidden = true; return; }
  s.hidden = false; s.dataset.s = mode;
  s.textContent = { cloud: "Đã lưu trên Firebase", busy: "Đang lưu…", local: "Lưu trên trình duyệt này", err: "Lỗi lưu, thử lại sau" }[mode];
}
const lsKey = (cid) => "progress:" + cid;
function lsLoad(cid) {
  try { const s = JSON.parse(localStorage.getItem(lsKey(cid)) || "null"); if (s) return normalize(s); } catch {}
  return normalize(null);
}
function lsSave() { if (!progressCourseId) return; try { localStorage.setItem(lsKey(progressCourseId), JSON.stringify(progress)); } catch {} }
function normalize(s) {
  return {
    done: s && typeof s.done === "object" && s.done ? { ...s.done } : {},
    notes: s && typeof s.notes === "object" && s.notes ? { ...s.notes } : {},
    updatedAt: (s && s.updatedAt) || null,
  };
}
function fmtDate(iso) {
  try { return new Date(iso).toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric" }); } catch { return ""; }
}
function taskIdsOf(course) { return (course.outline || []).flatMap((u) => u.taskIds || []); }

// ---------------------------------------------------------------- auth
function renderAuth() {
  const box = $("#auth"); box.replaceChildren();
  if (user) {
    if (user.photoURL) box.append(el("img", { src: user.photoURL, alt: "", referrerpolicy: "no-referrer" }));
    box.append(el("span", { class: "who", text: user.displayName || user.email || "" }));
    box.append(el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => signOut(auth) }, "Đăng xuất"));
  } else {
    box.append(el("button", { class: "btn btn-primary btn-sm", type: "button", onclick: login }, "Đăng nhập Google"));
  }
  $("#adminLink").hidden = !isAdmin;
}
async function login() {
  try { await signInWithPopup(auth, new GoogleAuthProvider()); }
  catch (e) { if (e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request") toast("Đăng nhập không thành công: " + (e.code || e.message)); }
}
let authReady = false;
onAuthStateChanged(auth, (u) => {
  const changed = !authReady || (u && u.uid) !== (user && user.uid);
  authReady = true;
  user = u;
  isAdmin = !!(u && u.emailVerified && ADMIN_EMAILS.includes(u.email));
  renderAuth();
  if (changed) { if (progressCourseId) bindProgress(progressCourseId, true); router(); }
});

// ---------------------------------------------------------------- data
async function loadCourse(cid, force = false) {
  if (!force && courseCache.has(cid)) return courseCache.get(cid);
  let snap;
  try { snap = await getDoc(doc(db, "courses", cid)); }
  catch (e) { if (e.code === "permission-denied") return null; throw e; }
  if (!snap.exists()) return null;
  const us = await getDocs(query(collection(db, "courses", cid, "units"), orderBy("order")));
  const entry = { course: { id: cid, ...snap.data() }, units: us.docs.map((d) => ({ id: d.id, ...d.data() })) };
  courseCache.set(cid, entry);
  return entry;
}

// progress binding: local for signed-out, Firestore for signed-in
function bindProgress(cid, force = false) {
  if (!force && progressCourseId === cid) return;
  if (progressUnsub) { progressUnsub(); progressUnsub = null; }
  progressCourseId = cid; progressRef = null; firstSnap = true;
  progress = lsLoad(cid);
  if (!user) { setSync("local"); return; }
  progressRef = doc(db, "users", user.uid, "progress", cid);
  setSync("busy");
  progressUnsub = onSnapshot(progressRef, (snap) => {
    if (snap.metadata.hasPendingWrites) return;
    const remote = snap.exists() ? normalize(snap.data()) : null;
    if (firstSnap) {
      firstSnap = false;
      const merged = normalize(remote);
      for (const [k, v] of Object.entries(progress.done)) if (!merged.done[k]) merged.done[k] = v;
      for (const [k, v] of Object.entries(progress.notes)) if (v && !merged.notes[k]) merged.notes[k] = v;
      const changed = !remote || JSON.stringify(merged.done) !== JSON.stringify(remote.done) || JSON.stringify(merged.notes) !== JSON.stringify(remote.notes);
      progress = merged; lsSave(); refreshProgressUI();
      if (changed && (Object.keys(merged.done).length || Object.keys(merged.notes).length)) persist(0); else setSync("cloud");
    } else if (remote && !writing) {
      progress = remote; lsSave(); refreshProgressUI(); setSync("cloud");
    }
  }, (err) => { console.error(err); setSync("err"); });
}
function persist(delay = 400) {
  progress.updatedAt = new Date().toISOString();
  lsSave();
  if (!progressRef) return;
  setSync("busy");
  clearTimeout(writeTimer); writeTimer = setTimeout(flush, delay);
}
async function flush() {
  if (!progressRef) return;
  if (writing) { writeAgain = true; return; }
  writing = true;
  try { await setDoc(progressRef, JSON.parse(JSON.stringify(progress))); setSync("cloud"); }
  catch (e) { console.error(e); setSync("err"); }
  writing = false;
  if (writeAgain) { writeAgain = false; flush(); }
}

// ---------------------------------------------------------------- router
function parseHash() {
  const parts = (location.hash.replace(/^#\/?/, "") || "").split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "admin") return { name: "admin" };
  if (parts[0] === "c" && parts[1]) return { name: parts[2] ? "unit" : "course", cid: parts[1], uid: parts[2] };
  return { name: "catalog" };
}
async function router() {
  const r = parseHash(); currentRoute = r;
  $("#overall").hidden = true; $("#spacer").hidden = false;
  try {
    if (r.name === "catalog") { setSync(null); progressCourseId = null; if (progressUnsub) { progressUnsub(); progressUnsub = null; } return await renderCatalog(); }
    if (r.name === "admin") { setSync(null); return await renderAdmin(); }
    return await renderCourse(r);
  } catch (e) {
    console.error(e);
    app.replaceChildren(el("div", { class: "single" }, el("div", { class: "empty", text: "Không tải được dữ liệu: " + (e.code || e.message) })));
  }
}
window.addEventListener("hashchange", () => { if (authReady) router(); });

// ---------------------------------------------------------------- catalog
async function renderCatalog() {
  app.replaceChildren(el("div", { class: "single loading", text: "Đang tải khoá học…" }));
  const q = isAdmin ? collection(db, "courses") : query(collection(db, "courses"), where("published", "==", true));
  const snap = await getDocs(q);
  const courses = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
  let prog = {};
  if (user) {
    try { (await getDocs(collection(db, "users", user.uid, "progress"))).forEach((d) => { prog[d.id] = d.data(); }); } catch (e) { console.warn(e); }
  } else {
    for (const c of courses) prog[c.id] = lsLoad(c.id);
  }
  if (currentRoute.name !== "catalog") return;

  const grid = el("div", { class: "catalog" });
  for (const c of courses) {
    const ids = taskIdsOf(c);
    const done = ids.filter((id) => prog[c.id] && prog[c.id].done && prog[c.id].done[id]).length;
    const pct = ids.length ? Math.round((done / ids.length) * 100) : 0;
    const bar = el("div", { class: "bar" }, el("i", { style: `width:${pct}%` }));
    grid.append(el("a", { class: "course-card", href: `#/c/${encodeURIComponent(c.id)}` },
      el("span", { class: "eyebrow", text: [c.level, c.duration].filter(Boolean).join(" · ") }),
      el("h2", { text: c.title }),
      el("p", { text: c.description || "" }),
      bar,
      el("div", { class: "row" }, el("span", { text: `${done}/${ids.length} mục · ${pct}%` }), c.published ? null : el("span", { class: "draft", text: "Bản nháp" })),
    ));
  }
  app.replaceChildren(el("div", { class: "single" },
    el("div", { class: "catalog-hero" },
      el("span", { class: "eyebrow", text: "Learn Academy" }),
      el("h1", { text: "Khoá học của bạn" }),
      el("p", { class: "lede", text: user ? "Tiến độ được lưu trên Firebase theo tài khoản Google của bạn." : "Đăng nhập Google để lưu tiến độ trên mọi thiết bị. Chưa đăng nhập thì tiến độ chỉ nằm trên trình duyệt này." }),
    ),
    courses.length ? grid : el("div", { class: "empty", text: isAdmin ? "Chưa có khoá học nào. Vào trang Quản trị để nhập khoá học đầu tiên." : "Chưa có khoá học nào được xuất bản." }),
  ));
}

// ---------------------------------------------------------------- course + units
let courseDom = null; // { cid, refs }
async function renderCourse(r) {
  const cached = courseCache.get(r.cid);
  if (!cached) app.replaceChildren(el("div", { class: "single loading", text: "Đang tải khoá học…" }));
  const entry = await loadCourse(r.cid);
  if (!entry) { app.replaceChildren(el("div", { class: "single" }, el("div", { class: "empty" }, "Không tìm thấy khoá học này. ", el("a", { href: "#/" }, "Về danh sách")))); return; }
  bindProgress(r.cid);
  if (currentRoute !== r) return;
  const { course, units } = entry;
  const modules = units.filter((u) => u.kind === "module");
  const pages = units.filter((u) => u.kind !== "module");
  $("#overall").hidden = false; $("#spacer").hidden = true;

  // rail
  const navItem = (id, no, title) => el("li", {}, el("a", { href: `#/c/${encodeURIComponent(course.id)}${id ? "/" + encodeURIComponent(id) : ""}`, "data-view": id || "_home" },
    el("span", { class: "no", text: no }), el("span", { text: title }), el("span", { class: "pct" })));
  const rail = el("aside", { class: "rail" },
    el("details", { id: "railDetails", open: !matchMedia("(max-width: 860px)").matches },
      el("summary", {}, el("span", { text: "Mục lục khoá học" }), el("span", { id: "railSummaryPct" })),
      el("div", { class: "rail-body" },
        el("p", { class: "rail-label", text: "Bắt đầu" }),
        el("ul", { class: "nav" }, navItem("", "◎", "Tổng quan")),
        el("p", { class: "rail-label", text: "Các module" }),
        el("ul", { class: "nav" }, modules.map((u) => navItem(u.id, u.no, u.title))),
        pages.length ? el("p", { class: "rail-label", text: "Tra cứu" }) : null,
        pages.length ? el("ul", { class: "nav" }, pages.map((u) => navItem(u.id, u.no, u.title))) : null,
      )));

  const main = el("main");
  const unit = r.uid ? units.find((u) => u.id === r.uid) : null;
  if (r.uid && !unit) main.append(el("div", { class: "empty", text: "Không tìm thấy bài học này." }));
  else if (!unit) main.append(renderOverview(course, modules));
  else main.append(renderUnit(course, unit, modules, pages));

  app.replaceChildren(el("div", { class: "shell" }, rail, main));
  decorate(main);
  courseDom = { cid: course.id, modules };
  refreshProgressUI();
  window.scrollTo(0, 0);
}

function signInBanner() {
  if (user) return null;
  return el("div", { class: "banner" },
    el("p", { text: "Bạn chưa đăng nhập: tiến độ đang lưu tạm trên trình duyệt này. Đăng nhập để lưu lên Firebase và học tiếp trên máy khác." }),
    el("button", { class: "btn btn-primary btn-sm", type: "button", onclick: login }, "Đăng nhập Google"));
}

function renderOverview(course, modules) {
  const sec = el("section", { class: "view" });
  sec.append(signInBanner() || "");
  sec.append(el("div", { class: "hero course-head" },
    el("span", { class: "eyebrow", text: course.eyebrow || "" }),
    el("h1", { html: course.heroHtml || "" }),
    el("p", { class: "lede", text: course.description || "" })));
  sec.append(el("div", { class: "resume" }, el("p", { id: "resumeText" }), el("a", { class: "btn btn-primary", id: "resumeBtn", href: "#" }, "Bắt đầu học →")));
  sec.append(el("div", { html: course.overviewHtml || "" }));
  sec.append(el("h2", { text: "Tất cả module" }));
  sec.append(el("div", { class: "cards" }, modules.map((m) => el("a", { class: "card", href: `#/c/${encodeURIComponent(course.id)}/${encodeURIComponent(m.id)}`, "data-view": m.id },
    el("span", { class: "no", text: m.no }), el("strong", { text: m.title }), el("small", { text: m.blurb || "" }),
    el("div", { class: "bar" }, el("i"))))));
  return sec;
}

function renderUnit(course, u, modules, pages) {
  const sec = el("section", { class: "view", "data-unit": u.id });
  sec.append(signInBanner() || "");
  sec.append(el("header", {},
    el("span", { class: "eyebrow", text: u.eyebrow || "" }),
    el("h1", { text: u.heading || u.title }),
    u.ledeHtml ? el("p", { class: "lede", html: u.ledeHtml }) : null,
    (u.chips || []).length ? el("div", { class: "meta" }, u.chips.map((c) => el("span", { class: "chip", text: c }))) : null));
  sec.append(el("div", { class: "unit-body", html: u.contentHtml || "" }));

  if ((u.tasks || []).length) {
    const box = el("div", { class: "tasks" },
      el("div", { class: "tasks-head" }, el("h2", { text: "Checklist" }), el("span", { class: "tasks-count" })));
    for (const t of u.tasks) {
      const cb = el("input", { type: "checkbox", id: "task-" + t.id.replace(/[^\w-]/g, "-"), "data-id": t.id });
      cb.addEventListener("change", () => {
        if (cb.checked) progress.done[t.id] = new Date().toISOString(); else delete progress.done[t.id];
        persist(); refreshProgressUI();
        const ids = u.tasks.map((x) => x.id);
        if (cb.checked && ids.every((id) => progress.done[id])) toast(`Xong ${u.no}. Sang module tiếp theo nhé!`);
      });
      box.append(el("label", { class: "task" }, cb, el("span", { html: t.html })));
    }
    const allBtn = el("button", { type: "button", class: "btn btn-ghost", id: "btnAll" });
    allBtn.addEventListener("click", () => {
      const ids = u.tasks.map((x) => x.id);
      const markAll = !ids.every((id) => progress.done[id]);
      const now = new Date().toISOString();
      for (const id of ids) { if (markAll) { if (!progress.done[id]) progress.done[id] = now; } else delete progress.done[id]; }
      persist(); refreshProgressUI();
      if (markAll) toast(`Hoàn thành ${u.no} · ${u.title}`);
    });
    box.append(el("div", { class: "tasks-foot" }, el("span", { class: "done-stamp", id: "doneStamp" }), allBtn));

    const ta = el("textarea", { id: "notes-" + u.id, placeholder: "Lỗi đã gặp, lệnh hay, câu hỏi còn mở…" });
    ta.value = progress.notes[u.id] || "";
    let nt; ta.addEventListener("input", () => { progress.notes[u.id] = ta.value; lsSave(); clearTimeout(nt); nt = setTimeout(() => persist(0), 900); });
    box.append(el("div", { class: "notes" }, el("label", { for: ta.id, text: `Ghi chú của bạn cho ${u.no}` }), ta));
    sec.append(box);
  }

  const seq = [...modules, ...pages];
  const i = seq.findIndex((x) => x.id === u.id);
  const prev = seq[i - 1], next = seq[i + 1];
  const base = `#/c/${encodeURIComponent(course.id)}`;
  sec.append(el("nav", { class: "pager", "aria-label": "Chuyển bài" },
    el("a", { href: prev ? `${base}/${encodeURIComponent(prev.id)}` : base, text: "← " + (prev ? `${prev.no} ${prev.title}` : "Tổng quan") }),
    next ? el("a", { href: `${base}/${encodeURIComponent(next.id)}`, text: `${next.no} ${next.title} →` }) : el("span")));
  return sec;
}

// copy buttons on code + prompt blocks inside rendered HTML
function decorate(root) {
  const addCopy = (block, headCls, label) => {
    const pre = block.querySelector("pre"); if (!pre) return;
    let head = block.querySelector("." + headCls);
    if (!head) { head = el("div", { class: headCls }, el("span", { text: label })); block.insertBefore(head, pre); }
    const b = el("button", { type: "button", class: "copy", text: "Sao chép" });
    b.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(pre.innerText.replace(/\n$/, "")); b.textContent = "Đã chép"; b.classList.add("ok"); }
      catch { const rg = document.createRange(); rg.selectNodeContents(pre); const s = getSelection(); s.removeAllRanges(); s.addRange(rg); b.textContent = "Đã chọn, nhấn ⌘C"; }
      setTimeout(() => { b.textContent = "Sao chép"; b.classList.remove("ok"); }, 1600);
    });
    head.append(b);
  };
  root.querySelectorAll(".code").forEach((c) => addCopy(c, "code-head", c.dataset.lang || "code"));
  root.querySelectorAll(".prompt").forEach((p) => addCopy(p, "prompt-head", "Prompt"));
}

function refreshProgressUI() {
  if (!courseDom || !courseCache.has(courseDom.cid) || progressCourseId !== courseDom.cid) return;
  const { course } = courseCache.get(courseDom.cid);
  const outline = course.outline || [];
  const all = taskIdsOf(course);
  const totalDone = all.filter((id) => progress.done[id]).length;
  const pct = all.length ? Math.round((totalDone / all.length) * 100) : 0;
  $("#overallBar").style.width = pct + "%";
  $("#overallNum").textContent = `${totalDone}/${all.length} · ${pct}%`;
  const rs = $("#railSummaryPct"); if (rs) rs.textContent = pct + "%";

  let firstIncomplete = null;
  for (const o of outline) {
    if (o.kind !== "module") continue;
    const ids = o.taskIds || [];
    const d = ids.filter((id) => progress.done[id]).length;
    const complete = ids.length > 0 && d === ids.length;
    if (!complete && !firstIncomplete) firstIncomplete = { ...o, d, n: ids.length };
    const a = document.querySelector(`.nav a[data-view="${CSS.escape(o.id)}"]`);
    if (a) { a.classList.toggle("complete", complete); a.querySelector(".pct").textContent = complete ? "✓" : d ? `${d}/${ids.length}` : ""; }
    const card = document.querySelector(`.card[data-view="${CSS.escape(o.id)}"]`);
    if (card) { card.classList.toggle("complete", complete); card.querySelector(".bar > i").style.width = (ids.length ? Math.round((d / ids.length) * 100) : 0) + "%"; }
  }
  const cur = parseHash();
  document.querySelectorAll(".nav a").forEach((a) => a.toggleAttribute("aria-current", a.dataset.view === (cur.uid || "_home")));
  document.querySelectorAll(".nav a[aria-current]").forEach((a) => a.setAttribute("aria-current", "page"));

  const rt = $("#resumeText"), rb = $("#resumeBtn");
  if (rt && rb) {
    const base = `#/c/${encodeURIComponent(course.id)}`;
    const firstMod = outline.find((o) => o.kind === "module");
    if (!firstIncomplete) { rt.textContent = "Bạn đã hoàn thành toàn bộ khoá học."; rb.textContent = "Xem lại →"; rb.href = firstMod ? `${base}/${firstMod.id}` : base; }
    else if (!totalDone) { rt.textContent = `Bắt đầu từ ${firstIncomplete.no}: ${firstIncomplete.title}.`; rb.textContent = "Bắt đầu học →"; rb.href = `${base}/${firstIncomplete.id}`; }
    else { rt.textContent = `Đã xong ${totalDone}/${all.length} mục. Đang học: ${firstIncomplete.no} · ${firstIncomplete.title} (${firstIncomplete.d}/${firstIncomplete.n}).`; rb.textContent = "Học tiếp →"; rb.href = `${base}/${firstIncomplete.id}`; }
  }

  const sec = document.querySelector(".view[data-unit]");
  if (sec) {
    const uid = sec.dataset.unit;
    const o = outline.find((x) => x.id === uid);
    const ids = (o && o.taskIds) || [];
    sec.querySelectorAll(".task input").forEach((cb) => { cb.checked = !!progress.done[cb.dataset.id]; });
    const d = ids.filter((id) => progress.done[id]).length;
    const complete = ids.length > 0 && d === ids.length;
    const cnt = sec.querySelector(".tasks-count"); if (cnt) cnt.textContent = `${d}/${ids.length} mục`;
    const btn = $("#btnAll");
    if (btn) { btn.textContent = complete ? "Bỏ đánh dấu cả module" : "Đánh dấu hoàn thành cả module"; btn.setAttribute("aria-pressed", complete ? "true" : "false"); }
    const st = $("#doneStamp");
    if (st) { const dates = ids.map((id) => progress.done[id]).filter(Boolean).sort(); st.textContent = complete ? "Hoàn thành ngày " + fmtDate(dates[dates.length - 1]) : ""; }
    const ta = sec.querySelector("textarea");
    if (ta && document.activeElement !== ta) ta.value = progress.notes[uid] || "";
  }
}

// ---------------------------------------------------------------- admin
function validateCourse(c) {
  const errs = [];
  if (!c || typeof c !== "object") return ["JSON phải là một object."];
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(c.id || "")) errs.push("id: chỉ gồm chữ thường, số, dấu gạch ngang (vd: data-engineer-claude).");
  if (!c.title) errs.push("title: bắt buộc.");
  if (!Array.isArray(c.units) || !c.units.length) errs.push("units: phải là mảng có ít nhất 1 phần tử.");
  const uids = new Set(), tids = new Set();
  (c.units || []).forEach((u, i) => {
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(u.id || "")) errs.push(`units[${i}].id không hợp lệ.`);
    if (uids.has(u.id)) errs.push(`units[${i}].id trùng: ${u.id}`); uids.add(u.id);
    if (!u.title) errs.push(`units[${i}].title: bắt buộc.`);
    if (u.kind && !["module", "page"].includes(u.kind)) errs.push(`units[${i}].kind phải là "module" hoặc "page".`);
    (u.tasks || []).forEach((t, j) => {
      if (!t.id) errs.push(`units[${i}].tasks[${j}].id: bắt buộc.`);
      if (tids.has(t.id)) errs.push(`Task id trùng trong khoá: ${t.id}`); tids.add(t.id);
      if (!t.html && !t.text) errs.push(`units[${i}].tasks[${j}]: cần html hoặc text.`);
    });
  });
  const size = new Blob([JSON.stringify(c)]).size;
  (c.units || []).forEach((u) => { if (new Blob([JSON.stringify(u)]).size > 900000) errs.push(`Unit ${u.id} quá lớn (>900KB).`); });
  if (size > 20e6) errs.push("Khoá học quá lớn.");
  return errs;
}

async function importCourse(c) {
  const cid = c.id;
  const units = c.units.map((u, i) => ({
    kind: u.kind || "module", no: u.no || "", title: u.title, blurb: u.blurb || "", eyebrow: u.eyebrow || "",
    heading: u.heading || u.title, ledeHtml: u.ledeHtml || "", chips: u.chips || [], contentHtml: u.contentHtml || "",
    tasks: (u.tasks || []).map((t) => ({ id: t.id, html: t.html || escapeHtml(t.text || "") })),
    order: i, id: u.id,
  }));
  const courseDoc = {
    title: c.title, heroHtml: c.heroHtml || escapeHtml(c.title), eyebrow: c.eyebrow || "", description: c.description || "",
    level: c.level || "", duration: c.duration || "", tags: c.tags || [], order: c.order ?? 99, published: c.published !== false,
    overviewHtml: c.overviewHtml || "",
    outline: units.map((u) => ({ id: u.id, kind: u.kind, no: u.no, title: u.title, taskIds: u.tasks.map((t) => t.id) })),
    updatedAt: new Date().toISOString(), updatedBy: user.email,
  };
  let existing = [];
  try { existing = (await getDocs(collection(db, "courses", cid, "units"))).docs.map((d) => d.id); } catch {}
  const batch = writeBatch(db);
  batch.set(doc(db, "courses", cid), courseDoc);
  for (const u of units) { const { id, ...rest } = u; batch.set(doc(db, "courses", cid, "units", id), rest); }
  for (const old of existing) if (!units.some((u) => u.id === old)) batch.delete(doc(db, "courses", cid, "units", old));
  await batch.commit();
  courseCache.delete(cid);
}

async function exportCourse(cid) {
  const entry = await loadCourse(cid, true);
  const { course, units } = entry;
  const { outline, updatedAt, updatedBy, ...meta } = course;
  return { ...meta, id: cid, units: units.map(({ order, ...u }) => u) };
}

async function deleteCourse(cid) {
  const batch = writeBatch(db);
  (await getDocs(collection(db, "courses", cid, "units"))).forEach((d) => batch.delete(d.ref));
  batch.delete(doc(db, "courses", cid));
  await batch.commit();
  courseCache.delete(cid);
}

function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = el("a", { href: url, download: name }); document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function renderAdmin() {
  const wrap = el("div", { class: "single" });
  app.replaceChildren(wrap);
  wrap.append(el("div", { class: "catalog-hero" }, el("span", { class: "eyebrow", text: "Quản trị" }), el("h1", { text: "Quản lý khoá học" })));
  if (!user || !isAdmin) {
    wrap.append(!user
      ? el("div", { class: "banner" }, el("p", { text: "Đăng nhập bằng tài khoản quản trị để tạo, sửa và xoá khoá học." }), el("button", { class: "btn btn-primary btn-sm", type: "button", onclick: login }, "Đăng nhập Google"))
      : el("div", { class: "banner" }, el("p", { text: `Tài khoản ${user.email} không có quyền quản trị. Thêm email vào ADMIN_EMAILS (firebase-config.js) và firestore.rules rồi deploy lại.` })));
    const panel = el("div", { class: "panel" }, el("h2", { text: "Khoá học đang xuất bản" }), el("p", { class: "loading", style: "padding:0", text: "Đang tải…" }));
    wrap.append(panel);
    const snap = await getDocs(query(collection(db, "courses"), where("published", "==", true)));
    const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
    const body = rows.length
      ? el("div", { class: "table-wrap" }, el("table", {},
          el("tr", {}, el("th", { text: "Khoá học" }), el("th", { text: "Bài / mục" }), el("th", { text: "Cập nhật" })),
          rows.map((c) => el("tr", {},
            el("td", {}, el("a", { href: `#/c/${encodeURIComponent(c.id)}`, text: c.title }), el("br"), el("code", { text: c.id })),
            el("td", { text: `${(c.outline || []).length} / ${taskIdsOf(c).length}` }),
            el("td", { text: c.updatedAt ? fmtDate(c.updatedAt) : "" })))))
      : el("div", { class: "empty", text: "Firestore chưa có khoá học nào. Đăng nhập tài khoản quản trị rồi dùng mục \"Tạo hoặc cập nhật khoá học từ JSON\" để nạp khoá đầu tiên." });
    panel.lastChild.replaceWith(body);
    return;
  }

  const grid = el("div", { class: "admin-grid" });
  wrap.append(grid);

  // list
  const listPanel = el("div", { class: "panel" }, el("h2", { text: "Khoá học hiện có" }));
  const tableWrap = el("div", { class: "table-wrap" });
  listPanel.append(tableWrap);
  grid.append(listPanel);
  async function refreshList() {
    tableWrap.replaceChildren(el("p", { class: "loading", style: "padding:12px", text: "Đang tải…" }));
    const snap = await getDocs(collection(db, "courses"));
    const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
    if (!rows.length) { tableWrap.replaceChildren(el("p", { style: "padding:12px", text: "Chưa có khoá học nào." })); return; }
    const table = el("table", {}, el("tr", {}, el("th", { text: "Khoá học" }), el("th", { text: "Bài / mục" }), el("th", { text: "Xuất bản" }), el("th", { text: "Thao tác" })));
    for (const c of rows) {
      const pub = el("input", { type: "checkbox", id: "pub-" + c.id }); pub.checked = !!c.published;
      pub.addEventListener("change", async () => {
        try { await setDoc(doc(db, "courses", c.id), { published: pub.checked }, { merge: true }); courseCache.delete(c.id); toast(pub.checked ? "Đã xuất bản" : "Đã chuyển về bản nháp"); }
        catch (e) { pub.checked = !pub.checked; toast("Lỗi: " + (e.code || e.message)); }
      });
      const confirmDel = el("button", { class: "btn btn-danger btn-sm", type: "button", hidden: true, text: "Xác nhận xoá" });
      const delBtn = el("button", { class: "btn btn-ghost btn-sm", type: "button", text: "Xoá" });
      delBtn.addEventListener("click", () => { confirmDel.hidden = false; delBtn.hidden = true; setTimeout(() => { confirmDel.hidden = true; delBtn.hidden = false; }, 5000); });
      confirmDel.addEventListener("click", async () => { try { await deleteCourse(c.id); toast("Đã xoá " + c.title); refreshList(); } catch (e) { toast("Lỗi: " + (e.code || e.message)); } });
      table.append(el("tr", {},
        el("td", {}, el("a", { href: `#/c/${encodeURIComponent(c.id)}`, text: c.title }), el("br"), el("code", { text: c.id })),
        el("td", { text: `${(c.outline || []).length} / ${taskIdsOf(c).length}` }),
        el("td", {}, el("label", { class: "switch" }, pub, "Công khai")),
        el("td", {}, el("div", { class: "actions" },
          el("button", { class: "btn btn-ghost btn-sm", type: "button", text: "Sửa JSON", onclick: async () => { area.value = JSON.stringify(await exportCourse(c.id), null, 2); area.scrollIntoView({ behavior: "smooth", block: "center" }); } }),
          el("button", { class: "btn btn-ghost btn-sm", type: "button", text: "Tải JSON", onclick: async () => download(c.id + ".json", JSON.stringify(await exportCourse(c.id), null, 2)) }),
          delBtn, confirmDel))));
    }
    tableWrap.replaceChildren(table);
  }

  // import
  const area = el("textarea", { id: "courseJson", spellcheck: "false", placeholder: '{ "id": "ten-khoa-hoc", "title": "...", "units": [ ... ] }' });
  const msg = el("div", { class: "msg", hidden: true });
  const show = (text, kind) => { msg.hidden = false; msg.className = "msg " + (kind || ""); msg.textContent = text; };
  const fileIn = el("input", { type: "file", accept: ".json,application/json", id: "courseFile" });
  fileIn.addEventListener("change", async () => { const f = fileIn.files[0]; if (f) { area.value = await f.text(); show(`Đã đọc ${f.name}. Bấm "Kiểm tra" hoặc "Lưu lên Firebase".`); } });
  const parse = () => { try { return JSON.parse(area.value); } catch (e) { show("JSON lỗi cú pháp: " + e.message, "err"); return null; } };
  const loadSeed = async (path) => { const res = await fetch(path, { cache: "no-store" }); area.value = await res.text(); show("Đã nạp " + path + " vào ô bên dưới. Bấm \"Lưu lên Firebase\" để ghi."); };
  const seedBar = el("div", { class: "actions" });
  const seedBtn = (label, path) => el("button", { class: "btn btn-ghost btn-sm", type: "button", text: label, onclick: () => loadSeed(path) });
  fetch("/seed/index.json", { cache: "no-store" }).then((r) => r.json()).then((list) => {
    for (const s of list) seedBar.append(seedBtn("Nạp mẫu: " + s.title, "/seed/" + s.file));
  }).catch(() => {}).finally(() => { seedBar.append(seedBtn("Nạp khung khoá học trống", "/seed/course-template.json"), fileIn); });

  grid.append(el("div", { class: "panel" },
    el("h2", { text: "Tạo hoặc cập nhật khoá học từ JSON" }),
    el("p", { class: "lede", style: "font-size:.92rem", html: 'Khoá học có cùng <code>id</code> sẽ bị ghi đè. Định dạng xem trong <a href="/seed/course-template.json" target="_blank">course-template.json</a>.' }),
    seedBar,
    area,
    el("div", { class: "actions" },
      el("button", { class: "btn btn-ghost", type: "button", text: "Kiểm tra", onclick: () => { const c = parse(); if (!c) return; const errs = validateCourse(c); show(errs.length ? errs.join("\n") : `Hợp lệ: ${c.title} · ${c.units.length} bài · ${c.units.reduce((n, u) => n + (u.tasks || []).length, 0)} mục checklist.`, errs.length ? "err" : "ok"); } }),
      el("button", { class: "btn btn-primary", type: "button", id: "saveCourse", text: "Lưu lên Firebase", onclick: async (ev) => {
        const c = parse(); if (!c) return; const errs = validateCourse(c); if (errs.length) { show(errs.join("\n"), "err"); return; }
        ev.target.disabled = true; show("Đang lưu…");
        try { await importCourse(c); show(`Đã lưu "${c.title}" (${c.units.length} bài).`, "ok"); refreshList(); }
        catch (e) { show("Lưu thất bại: " + (e.code || e.message), "err"); }
        ev.target.disabled = false;
      } })),
    msg));

  refreshList().catch((e) => tableWrap.replaceChildren(el("p", { style: "padding:12px", text: "Lỗi: " + (e.code || e.message) })));
}

renderAuth();
