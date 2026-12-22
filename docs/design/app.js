// Shared mockup behaviour: theme, sidebar (rename / hide / reorder), top bar popovers.
(function () {
  const saved = localStorage.getItem("quay-theme");
  if (saved) document.documentElement.dataset.theme = saved;
})();

const ICONS = {
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  filter: '<path d="M4 5h16l-6 7.5V18l-4 2v-7.5z"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  bell: '<path d="M6.5 16v-5a5.5 5.5 0 0 1 11 0v5l1.5 2h-14z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  moon: '<path d="M19.5 14.5A7.5 7.5 0 1 1 9.5 4.5a6 6 0 0 0 10 10z"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  more: '<circle cx="5.5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18.5" cy="12" r="1.2"/>',
  grip: '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
  left: '<path d="m14.5 6-6 6 6 6"/>',
  right: '<path d="m9.5 6 6 6-6 6"/>',
  down: '<path d="m6 9.5 6 6 6-6"/>',
  cal: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  git: '<circle cx="7" cy="6" r="2.2"/><circle cx="7" cy="18" r="2.2"/><circle cx="17" cy="8" r="2.2"/><path d="M7 8.2v7.6M17 10.2c0 4-5 3.5-8.6 6.4"/>',
  win: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 9h17"/>',
  out: '<path d="M14 4.5h5.5V10M19.5 4.5 11 13M18 14v4.5a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1H10"/>',
  x: '<path d="m6.5 6.5 11 11M17.5 6.5l-11 11"/>',
  layout: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M10 4.5v15M10 12h10.5"/>',
  lines: '<path d="M5 7h14M5 12h14M5 17h9"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  play: '<path d="M8 5.5v13l10-6.5z"/>',
  pause: '<path d="M8.5 5.5v13M15.5 5.5v13"/>',
  pen: '<path d="M4.5 19.5h4l10-10a2.8 2.8 0 0 0-4-4l-10 10z"/><path d="m13.5 6.5 4 4"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6 6l1.6 1.6M16.4 16.4 18 18M6 18l1.6-1.6M16.4 7.6 18 6"/>',
  lock: '<rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>',
  sort: '<path d="M8 5v14M4.5 15.5 8 19l3.5-3.5M16 19V5M12.5 8.5 16 5l3.5 3.5"/>',
  spark: '<path d="M10 3.5l1.8 5 5 1.8-5 1.8-1.8 5-1.8-5-5-1.8 5-1.8z"/><path d="M18 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>',
};
const SPARK = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3.5l1.8 5 5 1.8-5 1.8-1.8 5-1.8-5-5-1.8 5-1.8z"/><path d="M18 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/></svg>';
function icon(name, cls) {
  return `<svg class="${cls || "ico"}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ""}</svg>`;
}
function esc(s) {
  return String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
}

const WORST = new URLSearchParams(location.search).get("content") === "worst";
function contentSwitch() {
  mockSwitch("Content:", [["normal", "Normal"], ["worst", "Worst case"]], (c) => {
    if ((c === "worst") === WORST) return;
    const u = new URL(location.href);
    if (c === "worst") u.searchParams.set("content", "worst"); else u.searchParams.delete("content");
    location.href = u.toString();
  }, "content");
}

const SIDEBAR = [
  { id: "dashboards", title: "Dashboards", items: [
    { id: "dash-support", label: "Support desk", href: "index.html", icon: "grid" },
    { id: "dash-sprint", label: "Platform sprint", href: "#", icon: "grid" },
    { id: "dash-week", label: "My week", href: "#", icon: "grid" },
  ] },
  { id: "spaces", title: "Spaces", hidden: 6, items: [
    { id: "sp-hal", label: "Halden Logistics", href: "ticket.html", c: "#e4572e", meta: "12" },
    { id: "sp-brt", label: "Brightwell Foods", href: "#", c: "#2e7dbd", meta: "7" },
    { id: "sp-oka", label: "Okapi Studio", href: "#", c: "#5f8a2a", meta: "4" },
    { id: "sp-mfc", label: "Marlow & Finch", href: "#", c: "#b23a6f", meta: "9" },
  ] },
  { id: "filters", title: "Filters", items: [
    { id: "f-replied", label: "Client replied", href: "#", icon: "filter", meta: "8" },
    { id: "f-waiting", label: "Waiting on me", href: "#", icon: "filter", meta: "5" },
    { id: "f-unassigned", label: "Unassigned this week", href: "#", icon: "filter", meta: "4" },
  ] },
  { id: "time", title: "Time", items: [
    { id: "tempo", label: "Timesheet", href: "timesheet.html", icon: "clock", meta: "5h 45m" },
  ] },
];

function renderSidebar(active) {
  const el = document.querySelector(".sidebar");
  if (!el) return;
  if (WORST && !SIDEBAR._worst) {
    SIDEBAR._worst = true;
    SIDEBAR[0].items[1].label = "Platform sprint 47: payments, onboarding and the scanner rollout";
    SIDEBAR[1].hidden = 38;
    SIDEBAR[1].items[1].label = "Brightwell Foods International Holdings (EMEA) Limited";
    SIDEBAR[1].items[1].meta = "1,284";
    SIDEBAR[2].items[0].meta = "999+";
    SIDEBAR[2].items[1].label = "Waiting on me, excluding automated and internal tickets";
    SIDEBAR[3].items[0].meta = "11h 05m";
  }
  const secs = SIDEBAR.map((s) => `
    <section class="side-sec" data-sec="${s.id}">
      <h2><span>${s.title}</span><button class="side-add" title="Add to ${s.title}">${icon("plus")}</button></h2>
      <ul class="side-list">${s.items.map((it) => `
        <li><a class="side-item${it.id === active ? " active" : ""}${it.c ? " spc" : ""}" href="${WORST && it.href !== "#" ? it.href + "?content=worst" : it.href}" draggable="true" data-id="${it.id}"${it.c ? ` style="--c:${it.c}"` : ""}>
          ${it.c ? `<span class="swatch" style="--c:${it.c}"></span>` : icon(it.icon)}
          <span class="label">${esc(it.label)}</span>${it.meta ? `<span class="meta">${it.meta}</span>` : ""}
        </a></li>`).join("")}
      </ul>
      ${s.hidden ? `<button class="side-hidden" data-hidden="${s.hidden}">${s.hidden} hidden</button>` : ""}
    </section>`).join("");
  el.innerHTML = `
    <div class="traffic" aria-hidden="true"><i></i><i></i><i></i></div>
    <button class="side-search">${icon("search")}<span>Jump to ticket or Space</span><kbd>⌘K</kbd></button>
    <nav class="side-scroll" aria-label="Sidebar">${secs}</nav>
    <div class="side-foot">
      <a class="side-item${active === "settings" ? " active" : ""}" href="settings.html${WORST ? "?content=worst" : ""}">${icon("sliders")}<span class="label">Settings</span></a>
    </div>`;
  wireSidebar(el);
}

function wireSidebar(el) {
  const ctx = document.createElement("div");
  ctx.className = "ctx";
  ctx.setAttribute("role", "menu");
  ctx.innerHTML = `
    <button data-act="rename">Rename <kbd>Enter</kbd></button>
    <button data-act="colour">Change colour…</button>
    <button data-act="move">Move to section…</button>
    <hr>
    <button data-act="hide" class="danger">Hide from sidebar</button>`;
  document.body.appendChild(ctx);
  let target = null;
  let clickTimer = null;

  const startRename = (a) => {
    const label = a.querySelector(".label");
    label.contentEditable = "true";
    label.focus();
    const r = document.createRange();
    r.selectNodeContents(label);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
    const done = () => { label.contentEditable = "false"; label.removeEventListener("blur", done); };
    label.addEventListener("blur", done);
    label.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); label.blur(); }
    });
  };

  el.addEventListener("click", (e) => {
    const a = e.target.closest(".side-item");
    if (!a || a.querySelector('[contenteditable="true"]')) { if (a) e.preventDefault(); return; }
    e.preventDefault();
    clearTimeout(clickTimer);
    const href = a.getAttribute("href");
    clickTimer = setTimeout(() => { if (href && href !== "#") location.href = href; }, 230);
  });
  el.addEventListener("dblclick", (e) => {
    const a = e.target.closest(".side-item");
    if (!a) return;
    clearTimeout(clickTimer);
    startRename(a);
  });
  el.addEventListener("contextmenu", (e) => {
    const a = e.target.closest(".side-item");
    if (!a) return;
    e.preventDefault();
    target = a;
    ctx.style.left = Math.min(e.clientX, innerWidth - 220) + "px";
    ctx.style.top = e.clientY + "px";
    ctx.classList.add("on");
  });
  ctx.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || !target) return;
    ctx.classList.remove("on");
    if (b.dataset.act === "rename") startRename(target);
    if (b.dataset.act === "hide") {
      const sec = target.closest(".side-sec");
      target.closest("li").remove();
      let hb = sec.querySelector(".side-hidden");
      if (!hb) { hb = document.createElement("button"); hb.className = "side-hidden"; hb.dataset.hidden = "0"; sec.appendChild(hb); }
      hb.dataset.hidden = String(+hb.dataset.hidden + 1);
      hb.textContent = hb.dataset.hidden + " hidden";
    }
  });
  document.addEventListener("click", (e) => { if (!ctx.contains(e.target)) ctx.classList.remove("on"); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") ctx.classList.remove("on"); });

  // drag to reorder within a section
  let dragLi = null;
  el.addEventListener("dragstart", (e) => {
    const a = e.target.closest(".side-item");
    if (!a) return;
    dragLi = a.closest("li");
    a.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", a.dataset.id);
  });
  el.addEventListener("dragover", (e) => {
    const li = e.target.closest(".side-list li");
    if (!dragLi || !li || li === dragLi || li.parentNode !== dragLi.parentNode) return;
    e.preventDefault();
    const box = li.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    el.querySelectorAll(".drop-before,.drop-after").forEach((n) => n.classList.remove("drop-before", "drop-after"));
    li.classList.add(after ? "drop-after" : "drop-before");
  });
  el.addEventListener("drop", (e) => {
    const li = e.target.closest(".side-list li");
    if (!dragLi || !li || li.parentNode !== dragLi.parentNode) return;
    e.preventDefault();
    if (li.classList.contains("drop-after")) li.after(dragLi); else li.before(dragLi);
  });
  el.addEventListener("dragend", () => {
    el.querySelectorAll(".drop-before,.drop-after").forEach((n) => n.classList.remove("drop-before", "drop-after"));
    el.querySelectorAll(".dragging").forEach((n) => n.classList.remove("dragging"));
    dragLi = null;
  });
}

// Top bar: notifications popover and Do not disturb
function wireTopbar() {
  const bell = document.querySelector("[data-bell]");
  const pop = document.querySelector(".notif-pop");
  if (bell && pop) {
    bell.addEventListener("click", (e) => { e.stopPropagation(); pop.classList.toggle("on"); });
    document.addEventListener("click", (e) => { if (!pop.contains(e.target)) pop.classList.remove("on"); });
  }
  const dnd = document.querySelector("[data-dnd]");
  if (dnd) {
    const sync = () => {
      const on = localStorage.getItem("quay-dnd") === "1";
      dnd.setAttribute("aria-pressed", on ? "true" : "false");
      dnd.title = "Do not disturb";
      const lbl = dnd.querySelector("span");
      if (lbl) lbl.textContent = on ? "Do not disturb" : "";
      dnd.classList.toggle("icon", !on);
    };
    dnd.addEventListener("click", () => {
      localStorage.setItem("quay-dnd", localStorage.getItem("quay-dnd") === "1" ? "0" : "1");
      sync();
    });
    sync();
  }
}

function toast(html, undo) {
  let t = document.querySelector(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); document.body.appendChild(t); }
  t.innerHTML = `<span>${html}</span>${undo ? "<button>Undo</button>" : ""}`;
  t.classList.add("on");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("on"), 5200);
  const b = t.querySelector("button");
  if (b) b.addEventListener("click", () => { undo(); t.classList.remove("on"); });
}

/* ---------- Busy state: the button's icon becomes a spinner, the label stays put ---------- */
function busy(btn, ms, done) {
  const ico = btn.querySelector(".ico");
  const sp = document.createElement("span");
  sp.className = "spin";
  sp.setAttribute("aria-hidden", "true");
  if (ico) ico.replaceWith(sp); else btn.prepend(sp);
  btn.setAttribute("aria-busy", "true");
  setTimeout(() => {
    if (ico) sp.replaceWith(ico); else sp.remove();
    btn.removeAttribute("aria-busy");
    if (done) done();
  }, ms);
}

/* ---------- Mockup-only state switcher ---------- */
function mockSwitch(label, states, apply, key) {
  const want = new URLSearchParams(location.search).get(key || "state");
  const first = states.find((s) => s[0] === want) ? want : states[0][0];
  let box = document.querySelector(".mocks");
  if (!box) { box = document.createElement("div"); box.className = "mocks"; document.body.appendChild(box); }
  const el = document.createElement("div");
  el.className = "mock";
  el.innerHTML = `<b>Mockup</b><span>${label}</span><div class="seg">${states.map(([id, name]) => `<button data-s="${id}" aria-pressed="${id === first}">${name}</button>`).join("")}</div>`;
  box.appendChild(el);
  el.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    el.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", x === b ? "true" : "false"));
    apply(b.dataset.s);
  });
  apply(first);
  return (id) => { const b = el.querySelector(`[data-s="${id}"]`); if (b) b.click(); };
}

/* ---------- Colour picker ---------- */
const hexToRgb = (h) => { h = h.replace("#", ""); if (h.length === 3) h = h.split("").map((c) => c + c).join(""); const n = parseInt(h, 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const rgbToHex = (r, g, b) => "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) { h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h *= 60; if (h < 0) h += 360; }
  return [h, mx ? d / mx : 0, mx];
}
function hsvToRgb(h, s, v) {
  const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}
function luminance(rgb) {
  const a = rgb.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
}
const contrastRatio = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

const PICKER_SWATCHES = ["#c2410c", "#e4572e", "#d39012", "#8a6d3b", "#5f8a2a", "#1d6b57", "#0f7c86", "#2e7dbd",
  "#2b59c3", "#4b4fbf", "#7a3f8f", "#b23a6f", "#b8325a", "#6b4b3e", "#4a525b", "#1f2a37"];

function openColourPicker({ anchor, value, logo, onPick }) {
  document.querySelectorAll(".cp").forEach((n) => n.remove());
  let [h, s, v] = rgbToHsv(...hexToRgb(value || "#1d6b57"));
  const el = document.createElement("div");
  el.className = "cp";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", "Pick a colour");
  el.innerHTML = `
    <div class="cp-sv"><span class="cp-knob"></span></div>
    <div class="cp-hue"><span class="cp-knob"></span></div>
    <div class="cp-row"><span class="cp-prev"></span><input class="inp" aria-label="Hex colour" maxlength="7"></div>
    ${logo ? `<span class="cp-label">Logo</span><div class="cp-sw">${logo.map((c) => `<button style="--c:${c}" data-c="${c}" title="${c}"></button>`).join("")}</div>` : ""}
    <span class="cp-label">Presets</span>
    <div class="cp-sw">${PICKER_SWATCHES.map((c) => `<button style="--c:${c}" data-c="${c}" title="${c}"></button>`).join("")}</div>
    <div class="cp-contrast"></div>
    <div class="cp-foot"><button class="btn sm" data-x>Cancel</button><button class="btn primary sm" data-ok>Use</button></div>`;
  (anchor.closest("dialog") || document.body).appendChild(el);
  const sv = el.querySelector(".cp-sv"), svK = sv.firstElementChild;
  const hue = el.querySelector(".cp-hue"), hueK = hue.firstElementChild;
  const prev = el.querySelector(".cp-prev"), hex = el.querySelector(".inp"), cr = el.querySelector(".cp-contrast");
  const cur = () => rgbToHex(...hsvToRgb(h, s, v));
  function paint(skipHex) {
    sv.style.setProperty("--h", h);
    svK.style.left = s * 100 + "%"; svK.style.top = (1 - v) * 100 + "%";
    hueK.style.left = (h / 360) * 100 + "%";
    const c = cur();
    prev.style.setProperty("--c", c);
    if (!skipHex) hex.value = c.toUpperCase();
    const rgb = hexToRgb(c);
    const onWhite = contrastRatio(rgb, [255, 255, 255]), onDark = contrastRatio(rgb, [27, 31, 36]);
    const rate = (n) => `<b class="${n < 3 ? "bad" : ""}">${n.toFixed(1)}:1</b>`;
    cr.innerHTML = `<span>On light ${rate(onWhite)}</span><span>On dark ${rate(onDark)}</span>${Math.min(onWhite, onDark) < 3 ? '<span class="bad">Adjusted for text</span>' : ""}`;
  }
  function drag(area, fn) {
    area.addEventListener("pointerdown", (e) => {
      area.setPointerCapture(e.pointerId);
      const move = (ev) => { const r = area.getBoundingClientRect(); fn(Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height))); paint(); };
      move(e);
      area.onpointermove = move;
      area.onpointerup = () => { area.onpointermove = null; };
    });
  }
  drag(sv, (x, y) => { s = x; v = 1 - y; });
  drag(hue, (x) => { h = x * 359.9; });
  hex.addEventListener("input", () => {
    if (/^#?[0-9a-f]{6}$/i.test(hex.value.trim())) { [h, s, v] = rgbToHsv(...hexToRgb(hex.value.trim())); paint(true); }
  });
  el.addEventListener("click", (e) => {
    const sw = e.target.closest("[data-c]");
    if (sw) { [h, s, v] = rgbToHsv(...hexToRgb(sw.dataset.c)); paint(); }
    if (e.target.closest("[data-x]")) close();
    if (e.target.closest("[data-ok]")) { onPick(cur()); close(); }
  });
  const r = anchor.getBoundingClientRect(), H = el.offsetHeight, W = el.offsetWidth;
  if (r.bottom + 8 + H <= innerHeight) { el.style.top = r.bottom + 8 + "px"; el.style.left = Math.max(8, Math.min(r.left, innerWidth - W - 8)) + "px"; }
  else if (r.top - 8 - H >= 0) { el.style.top = r.top - 8 - H + "px"; el.style.left = Math.max(8, Math.min(r.left, innerWidth - W - 8)) + "px"; }
  else {
    el.style.top = Math.max(8, Math.min(r.top + r.height / 2 - H / 2, innerHeight - H - 8)) + "px";
    el.style.left = (r.left - W - 8 >= 8 ? r.left - W - 8 : Math.min(r.right + 8, innerWidth - W - 8)) + "px";
  }
  const outside = (e) => { if (!el.contains(e.target) && e.target !== anchor) close(); };
  const esc = (e) => { if (e.key === "Escape") close(); };
  function close() { el.remove(); document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", esc); }
  setTimeout(() => { document.addEventListener("pointerdown", outside, true); document.addEventListener("keydown", esc); });
  paint();
}

/* ---------- Quick actions (used by the Send menu and by pots) ---------- */
const PEOPLE = ["Priya Nair", "John Ahern", "Sam O'Neill", "Aisha Khan"];
const FIELD_OPTIONS = {
  "Status": ["Waiting for customer", "In QA", "In progress", "Ready", "Resolved", "Backlog"],
  "Assignee": ["Ask each time", "Me", "Unassigned", ...PEOPLE],
  "Approvers": ["Same person as assignee", "Ask each time", "Me", ...PEOPLE],
  "Priority": ["Highest", "High", "Medium", "Low"],
  "Resolution": ["Done", "Duplicate", "Won't do", "Cannot reproduce"],
  "Add label": null,
  "Reply type": ["Reply to customer", "Internal note"],
};
const FIELD_HINTS = {
  "Approvers": "Skipped where the field doesn't exist",
};
const PRESETS = [
  { id: "wait", name: "Send and wait for customer", changes: [["Status", "Waiting for customer"]], where: ["send"] },
  { id: "qa", name: "Send and pass to QA", changes: [["Assignee", "Ask each time"], ["Approvers", "Same person as assignee"], ["Status", "In QA"]], where: ["send", "pots"] },
  { id: "resolve", name: "Send and resolve", changes: [["Status", "Resolved"], ["Resolution", "Done"]], where: ["send"] },
  { id: "tier2", name: "Escalate to tier 2", changes: [["Reply type", "Internal note"], ["Priority", "High"], ["Assignee", "Priya Nair"], ["Add label", "tier-2"]], where: ["send", "pots"] },
];
const describePreset = (p) => p.changes.map(([f, v]) => f === "Add label" ? `Label + ${v}` : `${f}: ${v}`).join(" · ");

function actRow(field, value) {
  const fields = Object.keys(FIELD_OPTIONS).map((f) => `<option${f === field ? " selected" : ""}>${f}</option>`).join("");
  const opts = FIELD_OPTIONS[field];
  const ctl = opts
    ? `<select class="sel">${opts.map((o) => `<option${o === value ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>`
    : `<input class="inp" value="${esc(value || "")}" placeholder="label-name">`;
  return `<div class="chg"><select class="sel" data-field>${fields}</select>${ctl}
    <button class="btn ghost icon" title="Remove" data-rm>${icon("x")}</button>
    ${FIELD_HINTS[field] ? `<span class="hint">${FIELD_HINTS[field]}</span>` : ""}</div>`;
}

function openPresetModal(preset, onSave) {
  const p = preset || { name: "", changes: [["Status", "Waiting for customer"]], where: ["send"] };
  let d = document.getElementById("preset-dlg");
  if (!d) { d = document.createElement("dialog"); d.id = "preset-dlg"; document.body.appendChild(d); }
  d.innerHTML = `
    <div class="dlg-h"><h2>${preset ? "Edit preset" : "New preset"}</h2></div>
    <div class="dlg-b">
      <div class="field"><label for="pn">Name</label><input id="pn" class="inp" value="${esc(p.name)}" placeholder="Send and pass to QA"></div>
      <div class="field">
        <div class="group-h"><span>Changes</span></div>
        <div class="act-list">${p.changes.map(([f, v]) => actRow(f, v)).join("")}
          <button class="add-link" data-add>${icon("plus")}Add change</button></div>
      </div>
      <div class="field"><div class="group-h"><span>Show in</span></div>
        <div class="where-boxes">
          <label><input type="checkbox" class="cb"${p.where.includes("send") ? " checked" : ""}> Send menu</label>
          <label><input type="checkbox" class="cb"${p.where.includes("pots") ? " checked" : ""}> Pots</label>
        </div>
      </div>
      <div class="field"><label for="psp">Spaces</label>
        <select id="psp" class="sel"><option>All Spaces</option><option>Halden Logistics</option><option>Brightwell Foods</option></select></div>
    </div>
    <div class="dlg-f">
      ${preset ? '<button class="btn ghost" style="color:var(--danger)" data-del>Delete</button>' : ""}
      <p></p>
      <button class="btn" data-cancel>Cancel</button>
      <button class="btn primary" data-save>Save preset</button>
    </div>`;
  d.onclick = (e) => {
    if (e.target.closest("[data-add]")) e.target.closest("[data-add]").insertAdjacentHTML("beforebegin", actRow("Priority", "High"));
    if (e.target.closest("[data-rm]")) e.target.closest(".chg").remove();
    if (e.target.closest("[data-cancel]") || e.target.closest("[data-del]")) d.close();
    if (e.target.closest("[data-save]")) {
      const name = d.querySelector("#pn").value.trim() || "Untitled preset";
      d.close();
      toast(`Saved “${esc(name)}”`);
      if (onSave) onSave(name);
    }
  };
  d.onchange = (e) => {
    const f = e.target.closest("[data-field]");
    if (f) f.closest(".chg").outerHTML = actRow(f.value, (FIELD_OPTIONS[f.value] || [""])[0]);
  };
  d.showModal();
}
