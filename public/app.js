import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {
  getFirestore, collection, doc, getDoc, getDocs, query, where, orderBy,
  setDoc, onSnapshot, writeBatch,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import { firebaseConfig, ADMIN_EMAILS } from "./firebase-config.js";
import { themeOf, artOf } from "./art.js";
import { icon } from "./icons.js";

const fb = initializeApp(firebaseConfig);
const auth = getAuth(fb);
const db = getFirestore(fb);

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") n.className = v || "";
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
// Đổi nội dung một nút/nhãn thành icon + chữ.
const setLabel = (node, name, text) => { node.replaceChildren(icon(name), document.createTextNode(text)); return node; };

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
const calm = matchMedia("(prefers-reduced-motion: reduce)"); // người dùng muốn giảm chuyển động
// action = { label, run }: toast có nút, ở lại lâu hơn và không tự tắt khi đang rê chuột hoặc focus vào.
function toast(msg, action) {
  const t = $("#toast");
  clearTimeout(toast._t);
  t.inert = false;
  t.replaceChildren(el("span", { text: msg }), action ? el("button", { type: "button", class: "toast-btn", onclick: () => { hideToast(); action.run(); } }, icon("rotate-ccw"), action.label) : "");
  t.classList.toggle("act", !!action); t.classList.add("show");
  const wait = () => { toast._t = setTimeout(() => (t.matches(":hover, :focus-within") && t.classList.contains("act") ? wait() : hideToast()), action ? 8000 : 2400); };
  wait();
}
function hideToast() {
  const t = $("#toast");
  clearTimeout(toast._t);
  t.classList.remove("show"); t.inert = true; // đang ẩn: nút trong toast không nhận focus
}
function setSync(mode) {
  const s = $("#sync");
  if (!mode) { s.hidden = true; return; }
  s.hidden = false; s.dataset.s = mode;
  setLabel(s, ...{ cloud: ["cloud-check", "Đã lưu trên Firebase"], busy: ["loader-circle", "Đang lưu…"], local: ["hard-drive", "Lưu trên trình duyệt này"], err: ["cloud-alert", "Lỗi lưu, thử lại sau"] }[mode]);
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
    box.append(el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => signOut(auth) }, icon("log-out"), "Đăng xuất"));
  } else {
    box.append(el("button", { class: "btn btn-primary btn-sm", type: "button", onclick: login }, icon("log-in"), el("span", {}, "Đăng nhập", el("span", { class: "wide-only", text: " Google" }))));
  }
  setLabel($("#adminLink"), "settings", "Quản trị").hidden = !isAdmin;
}
async function login() {
  try { await signInWithPopup(auth, new GoogleAuthProvider()); }
  catch (e) { if (e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request") toast("Đăng nhập không thành công: " + (e.code || e.message)); }
}
let authReady = false;
onAuthStateChanged(auth, (u) => {
  const first = !authReady;
  const changed = first || (u && u.uid) !== (user && user.uid);
  authReady = true;
  user = u;
  isAdmin = !!(u && u.emailVerified && ADMIN_EMAILS.includes(u.email));
  renderAuth();
  try { if (u) localStorage.setItem("lastUid", u.uid); else localStorage.removeItem("lastUid"); } catch {}
  if (changed) { if (!first || isAdmin) courseList = null; if (!first) serverProg = null; favReady = loadFavs(); if (progressCourseId) bindProgress(progressCourseId, true); router(); }
});

// ---------------------------------------------------------------- data
const courseLoading = new Map(); // id -> promise đang tải
async function loadCourse(cid, force = false) {
  if (!force && courseCache.has(cid)) return courseCache.get(cid);
  if (!force && courseLoading.has(cid)) return courseLoading.get(cid);
  const job = fetchCourse(cid);
  courseLoading.set(cid, job);
  try { return await job; } finally { if (courseLoading.get(cid) === job) courseLoading.delete(cid); }
}
async function fetchCourse(cid) {
  let snap;
  try { snap = await getDoc(doc(db, "courses", cid)); }
  catch (e) { if (e.code === "permission-denied") return null; throw e; }
  if (!snap.exists()) return null;
  const us = await getDocs(query(collection(db, "courses", cid, "units"), orderBy("order")));
  const entry = { course: { id: cid, ...snap.data() }, units: us.docs.map((d) => ({ id: d.id, ...d.data() })) };
  courseCache.set(cid, entry);
  return entry;
}

let courseList = null; // danh sách khoá đã tải, xoá khi đổi tài khoản hoặc sửa khoá
async function loadCourseList(force = false) {
  if (courseList && !force) return courseList;
  const q = isAdmin ? collection(db, "courses") : query(collection(db, "courses"), where("published", "==", true));
  const snap = await getDocs(q);
  courseList = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
  try { localStorage.setItem("cache:courses", JSON.stringify(courseList.filter((c) => c.published))); } catch {}
  return courseList;
}
// Danh sách đã biết (bộ nhớ, rồi localStorage) để vẽ ngay trong lúc tải bản mới.
function knownCourses() {
  if (courseList) return courseList;
  try { const v = JSON.parse(localStorage.getItem("cache:courses") || "null"); return Array.isArray(v) && v.length ? v : null; } catch { return null; }
}

// ---------------------------------------------------------------- khoá yêu thích
// Chưa đăng nhập: localStorage. Đã đăng nhập: users/{uid}/prefs/favorites, kèm bản lưu cục bộ để dùng khi mất mạng.
let favs = new Set();
let favReady = Promise.resolve();
let onFavChange = null; // trang đang mở tự cập nhật khi danh sách đổi
const favKey = () => (user ? "favorites:" + user.uid : "favorites");
const favLocal = (key) => { try { const v = JSON.parse(localStorage.getItem(key) || "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; } };
const favStore = () => { try { localStorage.setItem(favKey(), JSON.stringify([...favs])); } catch {} };
const favWrite = (uid) => setDoc(doc(db, "users", uid, "prefs", "favorites"), { courses: [...favs], updatedAt: new Date().toISOString() });
async function loadFavs() {
  const uid = user && user.uid;
  favs = new Set(favLocal(favKey()));
  if (uid) {
    const anon = favLocal("favorites");
    for (const id of anon) favs.add(id);
    try {
      const snap = await getDoc(doc(db, "users", uid, "prefs", "favorites"));
      if (!user || user.uid !== uid) return;
      const remote = snap.exists() ? snap.data().courses || [] : null;
      if (remote) favs = new Set([...remote, ...anon]);
      if (remote ? anon.some((id) => !remote.includes(id)) : favs.size) await favWrite(uid);
      favStore();
      localStorage.removeItem("favorites"); // đã gộp vào tài khoản
    } catch (e) { console.warn("Không đồng bộ được khoá yêu thích:", e); }
  }
  refreshFavs();
}
async function toggleFav(cid, title) {
  await favReady;
  const on = !favs.has(cid);
  if (on) favs.add(cid); else favs.delete(cid);
  favStore(); refreshFavs();
  toast(on ? `Đã thêm ${title} vào yêu thích` : `Đã bỏ ${title} khỏi yêu thích`);
  if (user) favWrite(user.uid).catch((e) => { console.warn(e); toast("Yêu thích mới chỉ lưu trên trình duyệt này"); });
}
function paintFav(b) {
  const on = favs.has(b.dataset.fav);
  b.setAttribute("aria-pressed", on ? "true" : "false");
  b.title = on ? "Bỏ khỏi yêu thích" : "Thêm vào yêu thích";
}
function refreshFavs() {
  document.querySelectorAll("[data-fav]").forEach(paintFav);
  document.querySelectorAll(".fav-count").forEach((n) => { n.textContent = favs.size || ""; });
  if (onFavChange) onFavChange();
}
function favButton(c) {
  const b = el("button", { class: "fav", type: "button", "data-fav": c.id, "aria-label": `Yêu thích ${c.title}`, onclick: () => toggleFav(c.id, c.title) }, icon("heart"));
  paintFav(b);
  return b;
}

// Rời khoá: ghi nốt thay đổi đang chờ rồi ngừng lắng nghe.
let lastSave = Promise.resolve();
function unbindProgress() {
  if (writeTimer && progressRef) lastSave = setDoc(progressRef, JSON.parse(JSON.stringify(progress))).catch((e) => console.error(e));
  clearTimeout(writeTimer); writeTimer = null;
  if (progressUnsub) { progressUnsub(); progressUnsub = null; }
  progressCourseId = null; progressRef = null;
  if ($("#toast").classList.contains("act")) hideToast(); // "Hoàn tác" chỉ đúng với khoá và tài khoản vừa thao tác
}

// progress binding: local for signed-out, Firestore for signed-in
function bindProgress(cid, force = false) {
  if (!force && progressCourseId === cid) return;
  unbindProgress();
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
  writeTimer = null;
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
  if (parts[0] === "courses") return { name: "list" };
  if (parts[0] === "favorites") return { name: "list", fav: true };
  if (parts[0] === "admin") return { name: "admin" };
  if (parts[0] === "c" && parts[1]) return { name: parts[2] ? "unit" : "course", cid: parts[1], uid: parts[2] };
  return { name: "catalog" };
}
async function router() {
  const r = parseHash(); currentRoute = r; onFavChange = null;
  try {
    if (r.name === "catalog" || r.name === "list") {
      setSync(null); unbindProgress(); courseDom = null;
      return await (r.name === "list" ? renderList(r) : renderCatalog(r));
    }
    if (r.name === "admin") { if (!authReady) return showSkeleton("page"); setSync(null); unbindProgress(); courseDom = null; clearTimeout(skTimer); return await renderAdmin(); }
    return await renderCourse(r);
  } catch (e) {
    console.error(e);
    if (currentRoute !== r) return;
    mountMessage("Không tải được dữ liệu: " + (e.code || e.message));
  }
}
// Nhớ vị trí cuộn theo từng mục lịch sử: Back/Forward về đúng chỗ cũ, mở trang mới thì ở đầu trang.
// Không dùng cơ chế tự động của trình duyệt vì nó chạy đua với lúc vẽ trang.
history.scrollRestoration = "manual";
let scrollAt = {}; try { scrollAt = JSON.parse(sessionStorage.getItem("scroll") || "{}") || {}; } catch {}
const entryKey = () => {
  if (!history.state || !history.state.k) history.replaceState({ k: Date.now().toString(36) + Math.random().toString(36).slice(2, 6) }, "");
  return history.state.k;
};
let entry = entryKey(), landing = false; // landing: vừa dựng một trang khác, chờ đặt vị trí cuộn
function land() { if (landing) { landing = false; window.scrollTo(0, scrollAt[entry] || 0); } }
const keepScroll = () => { if (shownRoute) scrollAt[entry] = window.scrollY; }; // khung chờ đang hiện thì giữ vị trí đã nhớ
window.addEventListener("pagehide", () => { keepScroll(); try { sessionStorage.setItem("scroll", JSON.stringify(scrollAt)); } catch {} });
window.addEventListener("hashchange", () => { keepScroll(); entry = entryKey(); closeNav(); router(); });
// Tải trước khoá khi người dùng rê chuột hoặc chạm vào link.
for (const type of ["pointerover", "touchstart", "focusin"]) {
  document.addEventListener(type, (ev) => {
    const link = ev.target.closest && ev.target.closest('a[href^="#/c/"]');
    if (link) loadCourse(decodeURIComponent(link.getAttribute("href").split("/")[2])).catch(() => {});
  }, { passive: true });
}

// ---------------------------------------------------------------- layout
const courseHref = (cid, uid) => `#/c/${encodeURIComponent(cid)}${uid ? "/" + encodeURIComponent(uid) : ""}`;
const pctOf = (d, n) => (!n ? 0 : d >= n ? 100 : Math.min(99, Math.round((d / n) * 100))); // 100% chỉ khi xong hết
const bar = (pct = 0, id) => el("div", { class: "bar" + (pct === 100 ? " full" : "") }, el("i", { id, style: `width:${pct}%` }));
const setBar = (i, pct) => { if (!i) return; i.style.width = pct + "%"; i.parentNode.classList.toggle("full", pct === 100); };
const scene = (theme, cls, ...kids) => { const n = el("div", { class: `scene ${theme} ${cls || ""}`, html: artOf(theme) }); n.append(...kids.filter(Boolean)); return n; };
const heading = (text, name) => el("h2", {}, name ? icon(name) : null, text);
const card = ([title, ic], ...kids) => el("section", { class: "panel-card" }, title ? heading(title, ic) : null, ...kids);

// Trang vừa mở khác trang đang hiện? Vẽ lại cùng trang (dữ liệu mới, đăng nhập xong) thì không chạy hiệu ứng, không đổi vị trí cuộn.
let shownRoute = null;
function arrive(...title) {
  document.title = [...title.filter(Boolean), "Learn Academy"].join(" · ");
  const key = JSON.stringify(parseHash()), isNew = key !== shownRoute;
  shownRoute = key;
  return isNew;
}
// Cột đen (#side) luôn là một phần tử, chỉ thay nội dung, để ngăn mục lục trên điện thoại trượt đóng trọn vẹn khi đổi trang.
function frame(key, sideIn, pane, busy) {
  let side = $("#side");
  if (!side || !$(".shell > .pane")) {
    side = el("nav", { class: "side", id: "side", "aria-label": "Mục lục" });
    app.replaceChildren(el("div", { class: "shell" }, side, pane));
  } else $(".shell > .pane").replaceWith(pane);
  if (sideIn) side.replaceChildren(sideIn);
  if (key) side.dataset.key = key; else delete side.dataset.key;
  side.parentNode.toggleAttribute("aria-busy", !!busy);
  pane.inert = navOpen;
}
// Khung chung: cột đen bên trái, vùng nội dung sáng, cột thẻ bên phải (có thể trống).
// sideKey giống lần trước thì giữ nguyên mục lục (vị trí cuộn, nhóm đang mở), chỉ thay phần nội dung.
function mount({ side, sideKey, title, main, aside, foot, unit }) {
  clearTimeout(skTimer);
  const isNew = arrive(...[title].flat());
  const cards = (aside || []).filter(Boolean);
  const pane = el("div", { class: "pane" + (cards.length ? "" : " solo") + (isNew ? " enter" : ""), "data-unit": unit },
    el("main", {}, main.filter(Boolean)),
    cards.length ? el("aside", {}, cards) : null,
    foot || null);
  const old = $("#side"), same = sideKey && old && old.dataset.key === sideKey;
  frame(sideKey || "-", same ? null : el("div", { class: "side-in" }, side().filter(Boolean)), pane);
  $("#menuBtn").hidden = false;
  if (isNew) landing = true;
  return pane;
}
// Khung chờ đúng bố cục trang sắp hiện. Đang xem trang khác thì đợi một nhịp, tải nhanh sẽ không thấy khung.
let skTimer = null;
let navOpen = false; // ngăn mục lục đang mở (màn hẹp)
const sk = (cls) => el("div", { class: "sk " + cls });
function showSkeleton(kind) {
  clearTimeout(skTimer);
  const draw = () => {
    const lines = () => el("div", { class: "panel-card sk-lines" }, sk("w40"), sk(""), sk(""), sk("w70"));
    const grid = (n) => el("div", { class: "catalog" + (kind === "list" ? " full" : "") }, Array.from({ length: n }, () => el("div", { class: "course-card" }, sk("sk-art"), sk("w70"), sk("w40"))));
    const main = { home: [sk("sk-hero"), grid(3)], list: [sk("sk-title"), sk("sk-bar"), grid(4)], course: [sk("sk-hero"), lines()], unit: [sk("sk-banner"), lines(), lines()], page: [sk("sk-title"), lines()] }[kind];
    const solo = kind === "list" || kind === "page";
    shownRoute = null;
    frame(null, el("div", { class: "side-in sk-side" }, Array.from({ length: 6 }, () => sk(""))),
      el("div", { class: "pane" + (solo ? " solo" : "") }, el("main", {}, main), solo ? null : el("aside", {}, lines(), lines())), true);
  };
  if (!app.querySelector("[data-key], .single")) draw(); else skTimer = setTimeout(draw, 180);
}
setLabel($("#menuBtn"), "menu", "Mục lục");
// Ngăn mục lục trên màn hẹp. Trên desktop cột đen luôn hiện nên các hàm này không có tác dụng gì.
function openNav() {
  const side = $("#side"); if (!side || navOpen) return;
  navOpen = true;
  document.documentElement.classList.add("nav-open");
  $("#menuBtn").setAttribute("aria-expanded", "true"); setLabel($("#menuBtn"), "x", "Mục lục");
  const pane = $(".shell > .pane"); if (pane) pane.inert = true;
  const box = $(".side-in", side), here = $('a[aria-current="page"]', side) || $("a", side);
  if (!box || !here) return;
  box.scrollTop += here.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 2;
  here.focus({ preventScroll: true });
}
function closeNav() {
  if (!navOpen) return;
  navOpen = false;
  document.documentElement.classList.remove("nav-open");
  $("#menuBtn").setAttribute("aria-expanded", "false"); setLabel($("#menuBtn"), "menu", "Mục lục");
  const pane = $(".shell > .pane"); if (pane) pane.inert = false;
  $("#menuBtn").focus({ preventScroll: true });
}
$("#menuBtn").addEventListener("click", () => (navOpen ? closeNav() : openNav()));
$("#scrim").addEventListener("click", closeNav);
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeNav(); });
document.addEventListener("click", (ev) => { if (navOpen && ev.target.closest("#side a")) closeNav(); });
matchMedia("(min-width:821px)").addEventListener("change", closeNav);

// Đóng/mở <details> mượt cho trình duyệt chưa hỗ trợ bằng CSS (::details-content + interpolate-size).
if (!CSS.supports("(interpolate-size: allow-keywords) and selector(::details-content)")) {
  document.addEventListener("click", (ev) => {
    const sum = ev.target.closest("summary"), box = sum && sum.parentNode;
    if (!box || box.tagName !== "DETAILS" || calm.matches || !box.animate) return;
    ev.preventDefault();
    const from = box.offsetHeight, opening = box._closing || !box.open;
    if (box._anim) box._anim.cancel();
    box._closing = !opening;
    box.open = opening; const to = box.offsetHeight; box.open = true;
    box.style.overflow = "hidden";
    box._anim = box.animate({ height: [from + "px", to + "px"] }, { duration: 280, easing: "cubic-bezier(.2,.7,.2,1)" });
    box._anim.onfinish = () => { box.open = opening; box.style.overflow = ""; box._anim = null; box._closing = false; };
  });
}
function mountMessage(...content) {
  clearTimeout(skTimer);
  $("#menuBtn").hidden = true;
  app.replaceChildren(el("div", { class: "single" + (arrive() ? " enter" : "") }, el("div", { class: "empty" }, ...content)));
}
function signInCard() {
  if (user) return null;
  return card(["Lưu tiến độ của bạn", "cloud"],
    el("p", { class: "dim", text: "Tiến độ đang lưu tạm trên trình duyệt này. Đăng nhập để học tiếp trên máy khác." }),
    el("button", { class: "btn btn-ghost wide", type: "button", onclick: login }, icon("log-in"), "Đăng nhập Google"));
}

// ---------------------------------------------------------------- trang chủ + danh sách khoá
function mainNav(active) {
  const link = (href, name, text, extra) => el("li", {}, el("a", { href, "aria-current": active === href ? "page" : null }, icon(name), el("span", { text }), extra || null));
  return el("ul", { class: "nav main-nav" },
    link("#/", "house", "Trang chủ"),
    link("#/courses", "library", "Khoá học"),
    link("#/favorites", "heart", "Yêu thích", el("span", { class: "part fav-count", text: favs.size || "" })),
    isAdmin ? link("#/admin", "settings", "Quản trị") : null);
}
// Danh sách khoá kèm tiến độ của người đang xem.
let serverProg = null; // tiến độ đọc từ Firestore lần gần nhất
async function loadStats() {
  await lastSave;
  const jobs = [loadCourseList(true)];
  if (user) {
    jobs.push(getDocs(collection(db, "users", user.uid, "progress")).then((s) => { serverProg = {}; s.forEach((d) => { serverProg[d.id] = normalize(d.data()); }); }).catch((e) => console.warn(e)));
  }
  const [courses] = await Promise.all(jobs);
  return statsOf(courses, user ? serverProg || {} : null);
}
function quickStats() {
  const courses = knownCourses();
  if (!courses) return null;
  const prog = {};
  for (const c of courses) {
    const local = lsLoad(c.id), remote = serverProg && serverProg[c.id];
    prog[c.id] = remote && (remote.updatedAt || "") > (local.updatedAt || "") ? remote : local;
  }
  return statsOf(courses, prog);
}
// Vẽ ngay bằng dữ liệu đã có, tải bản mới, và chỉ vẽ lại khi có gì khác.
async function showStats(r, kind, paint) {
  const sign = (stats) => JSON.stringify([isAdmin, !!user, stats.map((s) => [s.c, s.d, s.at])]);
  const quick = quickStats();
  if (quick) { paint(quick, true); land(); } else showSkeleton(kind);
  if (!authReady) return;
  let fresh;
  try { fresh = await loadStats(); } catch (e) { if (quick) { console.warn(e); return; } throw e; }
  if (currentRoute !== r || (quick && sign(quick) === sign(fresh))) return;
  if (!fresh.length) { noCourses(); return; }
  paint(fresh, !quick); land();
}
function statsOf(courses, prog) {
  if (!prog) { prog = {}; for (const c of courses) prog[c.id] = lsLoad(c.id); }
  return courses.map((c) => {
    const p = prog[c.id] || normalize(null);
    const ids = taskIdsOf(c);
    const mods = (c.outline || []).filter((o) => o.kind === "module");
    const todo = mods.filter((o) => (o.taskIds || []).some((id) => !p.done[id]));
    const d = ids.filter((id) => p.done[id]).length;
    return { c, theme: themeOf(c), n: ids.length, d, mods, todo, at: p.updatedAt || "", status: !d ? "new" : d === ids.length ? "done" : "doing" };
  });
}
function courseCard(s, full) {
  return el("article", { class: "course-card" },
    scene(s.theme),
    favButton(s.c),
    el("h3", {}, el("a", { href: courseHref(s.c.id), text: s.c.title })),
    full && s.c.description ? el("p", { text: s.c.description }) : null,
    el("ul", { class: "facts" },
      el("li", {}, icon("layers"), `${s.mods.length} module`),
      s.c.duration ? el("li", {}, icon("clock"), s.c.duration) : null,
      s.c.level ? el("li", {}, icon("signal"), s.c.level) : null),
    s.c.published ? null : el("span", { class: "draft", text: "Bản nháp" }),
    el("div", { class: "row" }, bar(pctOf(s.d, s.n)), s.status === "done" ? el("span", { class: "full-label", text: "Đã xong" }) : el("span", { text: `${pctOf(s.d, s.n)}%` })));
}
const noCourses = () => mountMessage(isAdmin ? "Chưa có khoá học nào. Vào trang Quản trị để nhập khoá học đầu tiên." : "Chưa có khoá học nào được xuất bản.");

const renderCatalog = (r) => showStats(r, "home", paintCatalog);
function paintCatalog(stats) {
  // Khoá đang học dở gần nhất; chưa học gì thì lấy khoá đầu tiên.
  const cur = stats.filter((s) => s.status === "doing").sort((a, b) => b.at.localeCompare(a.at))[0] || stats.find((s) => s.todo.length) || stats[0];
  const next = cur.todo[0];
  const total = stats.reduce((n, s) => n + s.n, 0), done = stats.reduce((n, s) => n + s.d, 0);

  const favBox = el("section");
  const drawFavs = () => {
    const list = stats.filter((s) => favs.has(s.c.id));
    favBox.hidden = !list.length;
    favBox.replaceChildren(el("div", { class: "sec-head" }, heading("Khoá yêu thích", "heart"), list.length > 3 ? el("a", { href: "#/favorites" }, "Xem tất cả", icon("chevron-right")) : ""),
      el("div", { class: "catalog" }, list.slice(0, 3).map((s) => courseCard(s))));
  };
  drawFavs();
  mount({
    side: () => [mainNav("#/"), heading("Khoá của bạn"),
      el("ul", { class: "nav" }, stats.map((s) => el("li", {}, el("a", { href: courseHref(s.c.id), class: s.status === "done" ? "complete" : null }, el("span", { class: "mk" }, s.status === "done" ? icon("check") : s.c.title.charAt(0)), el("span", { text: s.c.title }), el("span", { class: "part", text: s.status === "done" ? "Xong" : s.d ? pctOf(s.d, s.n) + "%" : "" })))))],
    main: [
      scene(cur.theme, "hero",
        next ? el("span", { class: "ghost-no", "aria-hidden": "true", text: next.no }) : null,
        el("h1", { text: cur.c.title }),
        el("p", { text: next ? `${cur.d ? "Bài tiếp theo" : "Bài đầu tiên"}: ${next.title}` : "Bạn đã hoàn thành khoá này." }),
        el("a", { class: "btn btn-light", href: courseHref(cur.c.id, next && next.id) }, icon(next ? "play" : "rotate-ccw"), next ? `${cur.d ? "Học tiếp" : "Bắt đầu"} ${next.no}` : "Xem lại")),
      favBox,
      el("section", {}, el("div", { class: "sec-head" }, heading("Tất cả khoá học", "library"), el("a", { href: "#/courses" }, "Tìm và lọc", icon("chevron-right"))),
        el("div", { class: "catalog" }, stats.slice(0, 6).map((s) => courseCard(s)))),
    ],
    aside: [
      card(["Tiến độ của bạn", "trophy"], el("p", { class: "count" }, String(done), el("small", { text: ` trên ${total} việc đã xong` })), bar(pctOf(done, total))),
      cur.todo.length ? card(["Tiếp theo", "list-checks"], el("ul", { class: "next" }, cur.todo.slice(0, 4).map((o) => el("li", {}, el("a", { href: courseHref(cur.c.id, o.id) }, el("b", { text: o.no }), el("span", { text: o.title })))))) : null,
      signInCard(),
    ],
  });
  onFavChange = drawFavs;
}

// Xếp grid thành đúng danh sách nodes: thẻ cũ trượt từ chỗ đang đứng, thẻ mới hiện dần, thẻ thừa mờ đi.
// Gọi dồn dập (gõ nhanh) vẫn mượt vì mỗi lần đều bắt đầu từ vị trí đang thấy trên màn hình.
function arrange(grid, nodes) {
  const live = [...grid.children].filter((n) => !n.classList.contains("leaving"));
  if (live.length === nodes.length && live.every((n, i) => n === nodes[i])) return;
  const smooth = !calm.matches && live.length > 0 && !!grid.animate;
  const from = new Map();
  if (smooth) {
    const g = grid.getBoundingClientRect();
    for (const n of grid.children) {
      const b = n._anim && n.getBoundingClientRect();
      from.set(n, { x: b ? b.left - g.left : n.offsetLeft, y: b ? b.top - g.top : n.offsetTop, w: n.offsetWidth, h: n.offsetHeight, o: b ? +getComputedStyle(n).opacity : 1 });
    }
  }
  const play = (n, frames, duration, done) => {
    const a = (n._anim = n.animate(frames, { duration, easing: "cubic-bezier(.2,.7,.2,1)" }));
    a.onfinish = () => { if (n._anim === a) n._anim = null; if (done) done(); };
  };
  const stop = (n) => { if (n._anim) { n._anim.onfinish = null; n._anim.cancel(); n._anim = null; } };
  const keep = new Set(nodes);
  for (const n of [...grid.children]) {
    if (keep.has(n)) { stop(n); n.classList.remove("leaving"); n.inert = false; n.removeAttribute("style"); }
    else if (!smooth) { stop(n); n.remove(); }
    else if (!n.classList.contains("leaving")) {
      const f = from.get(n);
      stop(n); n.classList.add("leaving"); n.inert = true;
      Object.assign(n.style, { left: f.x + "px", top: f.y + "px", width: f.w + "px", height: f.h + "px" });
      play(n, { opacity: [f.o, 0], transform: ["none", "scale(.97)"] }, 140, () => { n.remove(); n.classList.remove("leaving"); n.inert = false; n.removeAttribute("style"); });
    }
  }
  let cur = grid.firstElementChild;
  for (const n of nodes) {
    while (cur && cur.classList.contains("leaving")) cur = cur.nextElementSibling;
    if (cur === n) cur = cur.nextElementSibling; else grid.insertBefore(n, cur);
  }
  if (!smooth) return;
  const to = nodes.map((n) => [n, n.offsetLeft, n.offsetTop]);
  for (const [n, x, y] of to) {
    const f = from.get(n);
    if (!f) play(n, { opacity: [0, 1], transform: ["scale(.97)", "none"] }, 220);
    else if (f.x !== x || f.y !== y || f.o < 1) play(n, { opacity: [f.o, 1], transform: [`translate(${f.x - x}px, ${f.y - y}px)`, "none"] }, 240);
  }
}

// Bộ lọc được giữ khi chuyển trang rồi quay lại.
const listState = { q: "", status: "all", level: "", sort: "order" };
const fold = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase();
const STATUS = [["all", "Tất cả"], ["doing", "Đang học"], ["new", "Chưa bắt đầu"], ["done", "Đã xong"]];
const SORTS = {
  order: ["Thứ tự gợi ý", () => 0],
  recent: ["Học gần đây", (a, b) => b.at.localeCompare(a.at)],
  name: ["Tên A–Z", (a, b) => a.c.title.localeCompare(b.c.title, "vi")],
  progress: ["Tiến độ cao trước", (a, b) => pctOf(b.d, b.n) - pctOf(a.d, a.n)],
};
async function renderList(r) {
  let update = null;
  await showStats(r, "list", (stats, first) => { if (first || !update) update = mountList(r, stats); else update(stats); });
}
function mountList(r, stats) {
  let text;
  const setStats = (list) => { stats = list; text = new Map(stats.map((s) => [s, fold([s.c.title, s.c.description, s.c.level, ...(s.c.tags || []), ...(s.c.outline || []).map((o) => o.title)].join(" "))])); };
  setStats(stats);
  const levels = [...new Set(stats.map((s) => s.c.level).filter(Boolean))];
  if (listState.level && !levels.includes(listState.level)) listState.level = "";

  // Mỗi khoá một thẻ, dùng lại giữa các lần lọc; số liệu đổi thì thay thẻ tại chỗ.
  const cards = new Map(); // id -> { sig, node }
  const cardOf = (s) => {
    const sig = JSON.stringify([s.c, s.d, s.n]), had = cards.get(s.c.id);
    if (had && had.sig === sig) return had.node;
    const node = courseCard(s, true);
    if (had) had.node.replaceWith(node);
    cards.set(s.c.id, { sig, node });
    return node;
  };
  const noFav = el("div", { class: "empty" }, icon("heart"), el("p", { text: "Chưa có khoá yêu thích. Bấm hình trái tim trên một khoá để lưu vào đây." }), el("a", { class: "btn btn-primary", href: "#/courses" }, "Xem khoá học"));
  const noMatch = el("div", { class: "empty" }, icon("search-x"), el("p", { text: "Không có khoá nào khớp với bộ lọc này." }), el("button", { class: "btn btn-ghost", type: "button", onclick: () => reset() }, "Xoá bộ lọc"));

  const count = el("p", { class: "dim", role: "status" });
  const grid = el("div", { class: "catalog full" });
  const search = el("input", { type: "search", id: "courseSearch", placeholder: "Tìm theo tên, chủ đề, bài học…", "aria-label": "Tìm khoá học", autocomplete: "off" });
  const select = (id, label, opts) => { const n = el("select", { id, "aria-label": label }, opts.map(([v, t]) => el("option", { value: v, text: t }))); return n; };
  const level = select("courseLevel", "Trình độ", [["", "Mọi trình độ"], ...levels.map((l) => [l, l])]);
  const sort = select("courseSort", "Sắp xếp", Object.entries(SORTS).map(([k, v]) => [k, v[0]]));
  const tabs = STATUS.map(([k, t]) => el("button", { type: "button", class: "tab", "data-k": k, onclick: () => { listState.status = k; draw(); } }, t, el("span", { class: "n" })));

  const reset = () => { Object.assign(listState, { q: "", status: "all", level: "" }); draw(); search.focus(); };
  function draw() {
    if (search.value !== listState.q) search.value = listState.q;
    level.value = listState.level; sort.value = listState.sort;
    const words = fold(listState.q).split(/\s+/).filter(Boolean);
    const pool = stats.filter((s) => (!r.fav || favs.has(s.c.id)) && (!listState.level || s.c.level === listState.level) && words.every((w) => text.get(s).includes(w)));
    for (const b of tabs) {
      b.setAttribute("aria-pressed", b.dataset.k === listState.status ? "true" : "false");
      b.querySelector(".n").textContent = pool.filter((s) => b.dataset.k === "all" || s.status === b.dataset.k).length;
    }
    const list = pool.filter((s) => listState.status === "all" || s.status === listState.status).sort(SORTS[listState.sort][1]);
    count.textContent = `${list.length} khoá học`;
    arrange(grid, list.length ? list.map(cardOf) : [r.fav && !stats.some((s) => favs.has(s.c.id)) ? noFav : noMatch]);
  }
  search.addEventListener("input", () => { listState.q = search.value; draw(); });
  level.addEventListener("change", () => { listState.level = level.value; draw(); });
  sort.addEventListener("change", () => { listState.sort = sort.value; draw(); });

  mount({
    title: r.fav ? "Khoá yêu thích" : "Khoá học",
    side: () => [mainNav(r.fav ? "#/favorites" : "#/courses")],
    main: [
      el("div", { class: "list-head" }, el("h1", { text: r.fav ? "Khoá yêu thích" : "Khoá học" }), count),
      el("div", { class: "filters" }, el("div", { class: "search" }, icon("search"), search), level, sort),
      el("div", { class: "tabs", role: "group", "aria-label": "Lọc theo tiến độ" }, tabs),
      grid,
    ],
  });
  draw();
  onFavChange = draw;
  return (list) => { setStats(list); draw(); };
}

// ---------------------------------------------------------------- course + units
let courseDom = null; // { cid }
// Nhóm trong mục lục lấy từ eyebrow: "Giai đoạn 1: Nền tảng · Tuần 1" hoặc "Module 1 · Tuần 1".
const weekOf = (u) => ((u.eyebrow || "").match(/Giai đoạn[^·|<]*/) || (u.eyebrow || "").match(/Tuần[^·,|<]*/) || ["Các module"])[0].trim();

async function renderCourse(r) {
  if (!courseCache.has(r.cid)) showSkeleton(r.uid ? "unit" : "course");
  const entry = await loadCourse(r.cid);
  if (currentRoute !== r || !authReady) return; // chưa rõ đăng nhập: khung chờ giữ nguyên, router chạy lại ngay sau đó
  if (!entry) { mountMessage("Không tìm thấy khoá học này. ", el("a", { href: "#/" }, "Về danh sách")); return; }
  bindProgress(r.cid);
  const { course, units } = entry;
  const modules = units.filter((u) => u.kind === "module");
  const pages = units.filter((u) => u.kind !== "module");
  const unit = r.uid ? units.find((u) => u.id === r.uid) : null;

  const item = (id, mark, title) => el("li", {}, el("a", { href: courseHref(course.id, id), "data-view": id || "_home" },
    el("span", { class: "mk", "data-no": mark }, id ? mark : icon("info")), el("span", { text: title }), el("span", { class: "part" })));
  const weeks = [...new Set(modules.map(weekOf))];
  const group = (name, list, open) => el("details", { open }, el("summary", {}, el("span", { text: name }), icon("chevron-down")), el("ul", { class: "nav" }, list.map((u) => item(u.id, (u.no || "").replace(/^[A-Z](?=\d)/, ""), u.title))));
  const side = () => [
    el("a", { class: "back", href: "#/courses" }, icon("chevron-left"), "Tất cả khoá học"),
    el("h2", { text: course.title }),
    el("ul", { class: "nav" }, item("", "i", "Tổng quan")),
    ...weeks.map((w) => { const list = modules.filter((u) => weekOf(u) === w); return group(w, list, weeks.length === 1 || list.includes(unit)); }),
    pages.length ? group("Tra cứu", pages, pages.includes(unit)) : null,
  ];
  const parts = r.uid && !unit ? { main: [el("div", { class: "empty", text: "Không tìm thấy bài học này." })] }
    : unit ? renderUnit(course, unit, [...modules, ...pages]) : renderOverview(course, modules);
  const title = unit ? [[unit.no, unit.title].filter(Boolean).join(" "), course.title] : course.title;
  const pane = mount({ side, sideKey: "course:" + course.id + ":" + (course.updatedAt || ""), title, ...parts });
  decorate(pane);
  courseDom = { cid: course.id };
  refreshProgressUI();
  land();
}

function renderOverview(course, modules) {
  const theme = themeOf(course);
  const others = el("div");
  (courseList ? Promise.resolve(courseList) : loadCourseList()).then((list) => {
    const rest = list.filter((c) => c.id !== course.id);
    if (rest.length) others.replaceWith(card(["Khoá khác", "library"], el("div", { class: "others" }, rest.map((c) => el("a", { href: courseHref(c.id) }, scene(themeOf(c)), el("b", { text: c.title }))))));
    else others.remove();
  }).catch((e) => { console.warn(e); others.remove(); });
  const stat = (name, label, value) => (value ? el("div", {}, icon(name), el("span", { text: label }), el("b", { text: value })) : null);
  return {
    main: [
      scene(theme, "hero",
        el("span", { class: "ghost-no", "aria-hidden": "true", id: "heroNo" }),
        el("h1", { html: course.heroHtml || escapeHtml(course.title) }),
        el("p", { text: (course.tags || []).join(", ") }),
        el("a", { class: "btn btn-light", id: "heroResume", href: "#" }), // màn hẹp: thẻ tiến độ nằm tít cuối trang nên nút chính lên banner
        favButton(course)),
      course.description ? el("section", {}, heading("Giới thiệu", "book-open"), el("p", { class: "intro", text: course.description })) : null,
      el("section", {}, heading("Thông tin khoá", "info"), el("div", { class: "stats" },
        stat("layers", "Module", String(modules.length)), stat("list-checks", "Việc cần làm", String(taskIdsOf(course).length)), stat("clock", "Thời lượng", course.duration), stat("signal", "Trình độ", course.level))),
      card(["Nội dung khoá", "map"], el("div", { class: "lessons" }, modules.map((m) => el("a", { class: "lesson", href: courseHref(course.id, m.id), "data-view": m.id },
        scene(theme, "thumb", el("span", { text: m.no })),
        el("span", {}, el("strong", { text: m.title }), el("small", { text: m.blurb || "" }), bar()),
        el("span", { class: "part" }))))),
      course.overviewHtml ? el("article", { class: "panel-card doc", html: course.overviewHtml }) : null,
    ],
    aside: [
      card(["Tiến độ khoá", "trophy"], el("p", { class: "count" }, el("span", { id: "coursePct" }), el("small", { id: "courseCount" })), bar(0, "courseBar"),
        el("p", { id: "resumeText" }), el("a", { class: "btn btn-primary wide", id: "resumeBtn", href: "#" }, "Bắt đầu học")),
      signInCard(),
      others,
    ],
  };
}

function renderUnit(course, u, seq) {
  const main = [
    scene(themeOf(course), "banner", el("h1", { text: u.heading || u.title }), el("p", { text: [u.eyebrow, ...(u.chips || [])].filter(Boolean).join(" · ") })),
    el("article", { class: "panel-card doc" }, u.ledeHtml ? el("p", { class: "lede", html: u.ledeHtml }) : null, el("div", { class: "unit-body", html: u.contentHtml || "" })),
  ];
  const i = seq.findIndex((x) => x.id === u.id);
  const prev = seq[i - 1], next = seq[i + 1];
  const aside = [];
  if ((u.tasks || []).length) {
    const box = card(["Việc cần làm", "list-checks"], el("p", { class: "tasks-count" }), bar(0, "unitBar"));
    for (const t of u.tasks) {
      const cb = el("input", { type: "checkbox", id: "task-" + t.id.replace(/[^\w-]/g, "-"), "data-id": t.id });
      cb.addEventListener("change", () => {
        if (cb.checked) progress.done[t.id] = new Date().toISOString(); else delete progress.done[t.id];
        persist(); refreshProgressUI();
        const ids = u.tasks.map((x) => x.id);
        if (cb.checked && ids.every((id) => progress.done[id])) { toast(`Xong ${u.no}. Sang bài tiếp theo nhé!`); showDone(); }
      });
      box.append(el("label", { class: "task" }, cb, el("span", { html: t.html })));
    }
    // Lời chúc hiện ngay trong thẻ khi xong hết việc, kèm nút sang bài sau.
    const nextMod = next && next.kind === "module" ? next : null;
    const doneBox = el("div", { class: "done-box", id: "doneBox" }, el("div", {}, el("div", { class: "done-in" },
      el("p", { class: "done-msg" }, icon("trophy"), el("b", { text: `Xong ${u.no || "bài này"}, làm tốt lắm!` }), el("span", { class: "done-stamp", id: "doneStamp" })),
      el("a", { class: "btn btn-primary wide", href: courseHref(course.id, nextMod && nextMod.id) }, nextMod ? `Học tiếp ${nextMod.no || "bài sau"}` : "Về tổng quan khoá", icon("arrow-right")))));
    const showDone = () => setTimeout(() => { if (doneBox.isConnected) doneBox.scrollIntoView({ block: "nearest", behavior: calm.matches ? "auto" : "smooth" }); }, calm.matches ? 0 : 300);
    const allBtn = el("button", { type: "button", class: "btn btn-ghost wide", id: "btnAll" });
    allBtn.addEventListener("click", () => {
      const ids = u.tasks.map((x) => x.id);
      if (ids.every((id) => progress.done[id])) {
        const was = Object.fromEntries(ids.map((id) => [id, progress.done[id]]));
        for (const id of ids) delete progress.done[id];
        persist(); refreshProgressUI();
        toast(`Đã bỏ đánh dấu ${ids.length} việc`, { label: "Hoàn tác", run: () => { Object.assign(progress.done, was); persist(); refreshProgressUI(); toast("Đã khôi phục tiến độ"); } });
        return;
      }
      const now = new Date().toISOString();
      for (const id of ids) if (!progress.done[id]) progress.done[id] = now;
      persist(); refreshProgressUI();
      toast(`Hoàn thành ${u.no} · ${u.title}`); showDone();
    });
    box.append(doneBox, allBtn);
    // Màn hẹp: checklist nằm dưới bài, thanh dính đáy cho biết tiến độ và đưa tới đó.
    box.tabIndex = -1; box.style.outline = "none";
    main.push(el("button", { type: "button", class: "dock", id: "dock", onclick: () => { box.scrollIntoView({ block: "start", behavior: calm.matches ? "auto" : "smooth" }); box.focus({ preventScroll: true }); } },
      icon("list-checks"), el("span", { id: "dockText" }), bar(0, "dockBar"), icon("chevron-down")));

    const ta = el("textarea", { id: "notes-" + u.id, placeholder: "Lỗi đã gặp, lệnh hay, câu hỏi còn mở…" });
    ta.value = progress.notes[u.id] || "";
    let nt; ta.addEventListener("input", () => { progress.notes[u.id] = ta.value; lsSave(); clearTimeout(nt); nt = setTimeout(() => persist(0), 900); });
    aside.push(box, el("section", { class: "panel-card notes" }, el("label", { for: ta.id }, icon("notebook-pen"), `Ghi chú của bạn cho ${u.no}`), ta), signInCard());
  }
  const foot = el("nav", { class: "pager", "aria-label": "Chuyển bài" },
    el("a", { href: courseHref(course.id, prev && prev.id) }, el("small", {}, icon("arrow-left"), "Bài trước"), prev ? prev.title : "Tổng quan"),
    next ? el("a", { href: courseHref(course.id, next.id) }, el("small", {}, "Bài tiếp theo", icon("arrow-right")), next.title) : null);
  return { main, aside, foot, unit: u.id };
}

// copy buttons on code + prompt blocks inside rendered HTML
function decorate(root) {
  const addCopy = (block, headCls, label) => {
    const pre = block.querySelector("pre"); if (!pre) return;
    let head = block.querySelector("." + headCls);
    if (!head) { head = el("div", { class: headCls }, el("span", { text: label })); block.insertBefore(head, pre); }
    const b = el("button", { type: "button", class: "copy" }, icon("copy"), "Sao chép");
    b.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(pre.innerText.replace(/\n$/, "")); setLabel(b, "check", "Đã chép"); b.classList.add("ok"); }
      catch { const rg = document.createRange(); rg.selectNodeContents(pre); const s = getSelection(); s.removeAllRanges(); s.addRange(rg); b.textContent = "Đã chọn, nhấn ⌘C"; }
      setTimeout(() => { setLabel(b, "copy", "Sao chép"); b.classList.remove("ok"); }, 1600);
    });
    head.append(b);
  };
  root.querySelectorAll(".code").forEach((c) => addCopy(c, "code-head", c.dataset.lang || "code"));
  root.querySelectorAll(".note > b:first-child").forEach((b) => b.prepend(icon(b.parentNode.classList.contains("warn") ? "triangle-alert" : "lightbulb")));
  // Khung cuộn ngang: đánh dấu mép còn nội dung để CSS làm mờ mép đó.
  root.querySelectorAll(".pipe-wrap").forEach((w) => {
    const mark = () => {
      const max = w.scrollWidth - w.clientWidth;
      w.classList.toggle("can-scroll", max > 1); w.classList.toggle("more-l", w.scrollLeft > 4); w.classList.toggle("more-r", w.scrollLeft < max - 4);
      if (max > 1) w.tabIndex = 0; else w.removeAttribute("tabindex");
    };
    w.addEventListener("scroll", mark, { passive: true });
    new ResizeObserver(mark).observe(w);
  });
  root.querySelectorAll(".prompt").forEach((p) => addCopy(p, "prompt-head", "Prompt"));
}

function refreshProgressUI() {
  if (!courseDom || !courseCache.has(courseDom.cid) || progressCourseId !== courseDom.cid) return;
  const { course } = courseCache.get(courseDom.cid);
  const outline = course.outline || [];
  const all = taskIdsOf(course);
  const totalDone = all.filter((id) => progress.done[id]).length;
  const pct = pctOf(totalDone, all.length);
  if ($("#coursePct")) { $("#coursePct").textContent = pct + "%"; $("#courseCount").textContent = ` ${totalDone}/${all.length} việc`; setBar($("#courseBar"), pct); }

  let firstIncomplete = null;
  for (const o of outline) {
    if (o.kind !== "module") continue;
    const ids = o.taskIds || [];
    const d = ids.filter((id) => progress.done[id]).length;
    const complete = ids.length > 0 && d === ids.length;
    if (!complete && !firstIncomplete) firstIncomplete = { ...o, d, n: ids.length };
    const a = document.querySelector(`.nav a[data-view="${CSS.escape(o.id)}"]`);
    if (a) {
      a.classList.toggle("complete", complete);
      const mk = a.querySelector(".mk"); if (!complete) mk.textContent = mk.dataset.no; else if (!$(".ic", mk)) mk.replaceChildren(icon("check"));
      a.querySelector(".part").textContent = d && !complete ? `${d}/${ids.length}` : complete ? "Xong" : "";
    }
    const row = document.querySelector(`.lesson[data-view="${CSS.escape(o.id)}"]`);
    if (row) { row.querySelector(".part").textContent = `${d}/${ids.length} việc`; setBar(row.querySelector(".bar > i"), pctOf(d, ids.length)); }
  }
  const cur = parseHash();
  document.querySelectorAll(".nav a").forEach((a) => a.toggleAttribute("aria-current", a.dataset.view === (cur.uid || "_home")));
  document.querySelectorAll(".nav a[aria-current]").forEach((a) => a.setAttribute("aria-current", "page"));

  const here = document.querySelector('.nav a[aria-current="page"]');
  const box = here && here.closest("details");
  if (box && courseDom.at !== cur.uid) { box.open = true; courseDom.at = cur.uid; }
  if (!cur.uid && firstIncomplete) {
    const a = document.querySelector(`.nav a[data-view="${CSS.escape(firstIncomplete.id)}"]`);
    if (a && a.closest("details") && courseDom.opened !== firstIncomplete.id) { a.closest("details").open = true; courseDom.opened = firstIncomplete.id; }
  }
  if ($("#heroNo")) $("#heroNo").textContent = firstIncomplete ? firstIncomplete.no : "";

  const rt = $("#resumeText");
  if (rt) {
    const firstMod = outline.find((o) => o.kind === "module"), go = firstIncomplete || firstMod;
    rt.textContent = !firstIncomplete ? "Bạn đã hoàn thành toàn bộ khoá học." : `${totalDone ? "Bài tiếp theo" : "Bài đầu tiên"}: ${firstIncomplete.title}`;
    for (const b of [$("#resumeBtn"), $("#heroResume")]) {
      setLabel(b, firstIncomplete ? "play" : "rotate-ccw", !firstIncomplete ? "Xem lại từ đầu" : `${totalDone ? "Học tiếp" : "Bắt đầu"} ${firstIncomplete.no}`);
      b.href = courseHref(course.id, go && go.id);
    }
  }

  const sec = document.querySelector(".pane[data-unit]");
  if (sec) {
    const uid = sec.dataset.unit;
    const o = outline.find((x) => x.id === uid);
    const ids = (o && o.taskIds) || [];
    sec.querySelectorAll(".task input").forEach((cb) => { cb.checked = !!progress.done[cb.dataset.id]; });
    const d = ids.filter((id) => progress.done[id]).length;
    const complete = ids.length > 0 && d === ids.length;
    const cnt = sec.querySelector(".tasks-count"); if (cnt) cnt.textContent = `${d}/${ids.length} việc đã xong`;
    setBar($("#unitBar"), pctOf(d, ids.length));
    if ($("#dock")) {
      $("#dockText").textContent = complete ? `Đã xong ${d}/${ids.length} việc` : `${d}/${ids.length} việc`;
      setBar($("#dockBar"), pctOf(d, ids.length)); $("#dock").classList.toggle("full", complete);
      $("#dock").setAttribute("aria-label", `Tới danh sách việc cần làm, đã xong ${d}/${ids.length}`);
    }
    if ($("#doneBox")) $("#doneBox").classList.toggle("show", complete);
    const btn = $("#btnAll");
    if (btn) { setLabel(btn, complete ? "rotate-ccw" : "circle-check", complete ? "Bỏ đánh dấu tất cả" : "Đánh dấu xong tất cả"); btn.classList.toggle("quiet", complete); }
    const st = $("#doneStamp");
    if (st) { const dates = ids.map((id) => progress.done[id]).filter(Boolean).sort(); if (complete) st.textContent = "Hoàn thành ngày " + fmtDate(dates[dates.length - 1]); }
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
  courseCache.delete(cid); courseList = null;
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
  courseCache.delete(cid); courseList = null;
}

function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = el("a", { href: url, download: name }); document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function renderAdmin() {
  $("#menuBtn").hidden = true;
  const wrap = el("div", { class: "single" + (arrive("Quản trị") ? " enter" : "") });
  app.replaceChildren(wrap);
  wrap.append(el("div", { class: "catalog-hero" }, el("h1", { text: "Quản lý khoá học" })));
  if (!user || !isAdmin) {
    wrap.append(!user
      ? el("div", { class: "alert" }, el("p", { text: "Đăng nhập bằng tài khoản quản trị để tạo, sửa và xoá khoá học." }), el("button", { class: "btn btn-primary btn-sm", type: "button", onclick: login }, "Đăng nhập Google"))
      : el("div", { class: "alert" }, el("p", { text: `Tài khoản ${user.email} không có quyền quản trị. Thêm email vào ADMIN_EMAILS (firebase-config.js) và firestore.rules rồi deploy lại.` })));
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
        try { await setDoc(doc(db, "courses", c.id), { published: pub.checked }, { merge: true }); courseCache.delete(c.id); courseList = null; toast(pub.checked ? "Đã xuất bản" : "Đã chuyển về bản nháp"); }
        catch (e) { pub.checked = !pub.checked; toast("Lỗi: " + (e.code || e.message)); }
      });
      const confirmDel = el("button", { class: "btn btn-danger btn-sm", type: "button", hidden: true, text: "Xác nhận xoá" });
      const delBtn = el("button", { class: "btn btn-ghost btn-sm", type: "button", }, icon("trash-2"), "Xoá");
      delBtn.addEventListener("click", () => { confirmDel.hidden = false; delBtn.hidden = true; setTimeout(() => { confirmDel.hidden = true; delBtn.hidden = false; }, 5000); });
      confirmDel.addEventListener("click", async () => { try { await deleteCourse(c.id); toast("Đã xoá " + c.title); refreshList(); } catch (e) { toast("Lỗi: " + (e.code || e.message)); } });
      table.append(el("tr", {},
        el("td", {}, el("a", { href: `#/c/${encodeURIComponent(c.id)}`, text: c.title }), el("br"), el("code", { text: c.id })),
        el("td", { text: `${(c.outline || []).length} / ${taskIdsOf(c).length}` }),
        el("td", {}, el("label", { class: "switch" }, pub, "Công khai")),
        el("td", {}, el("div", { class: "actions" },
          el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: async () => { area.value = JSON.stringify(await exportCourse(c.id), null, 2); area.scrollIntoView({ behavior: "smooth", block: "center" }); } }, icon("pencil"), "Sửa JSON"),
          el("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: async () => download(c.id + ".json", JSON.stringify(await exportCourse(c.id), null, 2)) }, icon("download"), "Tải JSON"),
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
      el("button", { class: "btn btn-ghost", type: "button", onclick: () => { const c = parse(); if (!c) return; const errs = validateCourse(c); show(errs.length ? errs.join("\n") : `Hợp lệ: ${c.title} · ${c.units.length} bài · ${c.units.reduce((n, u) => n + (u.tasks || []).length, 0)} mục checklist.`, errs.length ? "err" : "ok"); } }, icon("circle-check"), "Kiểm tra"),
      el("button", { class: "btn btn-primary", type: "button", id: "saveCourse", onclick: async (ev) => {
        const c = parse(); if (!c) return; const errs = validateCourse(c); if (errs.length) { show(errs.join("\n"), "err"); return; }
        const btn = ev.currentTarget; btn.disabled = true; show("Đang lưu…");
        try { await importCourse(c); show(`Đã lưu "${c.title}" (${c.units.length} bài).`, "ok"); refreshList(); }
        catch (e) { show("Lưu thất bại: " + (e.code || e.message), "err"); }
        btn.disabled = false;
      } }, icon("upload"), "Lưu lên Firebase")),
    msg));

  refreshList().catch((e) => tableWrap.replaceChildren(el("p", { style: "padding:12px", text: "Lỗi: " + (e.code || e.message) })));
}

// Vẽ ngay từ dữ liệu đã lưu, không chờ Firebase trả lời về đăng nhập.
{
  let uid = null; try { uid = localStorage.getItem("lastUid"); } catch {}
  favs = new Set(favLocal(uid ? "favorites:" + uid : "favorites"));
  router();
}
