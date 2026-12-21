"use strict";

/* Finance tracker. Everything is kept on this device in localStorage; nothing is sent anywhere. */

const STORE_KEY = "finance-tracker.v1";
const HINT_KEY = "finance-tracker.install-hint";
const EXPENSE_CATS = ["Food", "Groceries", "Rent", "Transport", "Bills", "Shopping", "Health", "Fun", "Education", "Travel", "EMI", "Other"];
const INCOME_CATS = ["Daily income", "Salary", "Business", "Freelance", "Interest", "Gift", "Refund", "Other"];
const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AED", "SGD", "CAD", "AUD", "JPY"];
const VIEWS = ["home", "days", "entries", "insights"];

const $ = (id) => document.getElementById(id);

// Small DOM builder: every value goes in as text, never as markup.
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const k in attrs || {}) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "style") e.style.cssText = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) {
    if (c == null || c === false) continue;
    e.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return e;
}

/* ---------- dates and money ---------- */
const pad = (n) => String(n).padStart(2, "0");
function isoDate(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
function today() { return isoDate(new Date()); }
function yesterday() { const d = new Date(); d.setDate(d.getDate() - 1); return isoDate(d); }
function toDate(date) { const [y, m, d] = date.split("-").map(Number); return new Date(y, m - 1, d); }
function shiftDay(date, by) { const d = toDate(date); d.setDate(d.getDate() + by); return isoDate(d); }
function shiftMonth(m, by) {
  const [y, mo] = m.split("-").map(Number);
  const d = new Date(y, mo - 1 + by, 1);
  return d.getFullYear() + "-" + pad(d.getMonth() + 1);
}
function daysIn(m) { const [y, mo] = m.split("-").map(Number); return new Date(y, mo, 0).getDate(); }
// How many days of this month have happened so far.
function daysElapsed(m) {
  const cur = today().slice(0, 7);
  return m === cur ? new Date().getDate() : m < cur ? daysIn(m) : 0;
}
function monthName(m, short) {
  const [y, mo] = m.split("-").map(Number);
  return new Date(y, mo - 1, 1).toLocaleDateString(undefined, short ? { month: "short" } : { month: "long", year: "numeric" });
}
function shortDate(date) { return toDate(date).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" }); }
function longDate(date) { return toDate(date).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" }); }
function weekday(date) { return toDate(date).toLocaleDateString(undefined, { weekday: "short" }); }
function dayLabel(date) {
  if (date === today()) return "Today";
  if (date === yesterday()) return "Yesterday";
  return shortDate(date);
}
// Amounts are whole paise/cents everywhere, so sums never pick up rounding errors.
function money(p, opts) {
  const cur = S.settings.currency;
  const whole = p % 100 === 0;
  let out;
  try {
    out = new Intl.NumberFormat(cur === "INR" ? "en-IN" : undefined, {
      style: "currency", currency: cur,
      minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2,
    }).format(Math.abs(p) / 100);
  } catch (e) {
    out = cur + " " + (Math.abs(p) / 100).toFixed(whole ? 0 : 2);
  }
  if (p < 0) return "−" + out;
  return (opts && opts.plus && p > 0 ? "+" : "") + out;
}
function wholeUnits(p) { return Math.round(p / 100) * 100; }
function currencySymbol() {
  try {
    const parts = new Intl.NumberFormat(S.settings.currency === "INR" ? "en-IN" : undefined, { style: "currency", currency: S.settings.currency }).formatToParts(0);
    const part = parts.find((x) => x.type === "currency");
    return part ? part.value : S.settings.currency;
  } catch (e) { return S.settings.currency; }
}
function parseAmount(text) {
  const v = parseFloat(String(text).replace(/[^\d.]/g, ""));
  if (!isFinite(v) || v <= 0 || v >= 1e10) return 0;
  return Math.round(v * 100);
}
function newId() {
  try { if (crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

/* ---------- state and storage ---------- */
const S = {
  txs: [],
  settings: { currency: "INR", budget: 0, last: { income: "", expense: "" } },
  canSave: true,
  problem: "",
  month: today().slice(0, 7),
  view: "home",
  filter: "all",
  q: "",
  dayMetric: "income", // what the Days chart shows
};
let D = null;             // the entry being added or edited
let dayOpen = null;       // the date shown in the day sheet
let openSheetId = null;   // which sheet is on screen, if any
let installEvent = null;  // Android / desktop install prompt, when the browser offers one

function cleanTx(d) {
  if (!d || (d.type !== "income" && d.type !== "expense")) return null;
  const p = Math.round(Number(d.p));
  if (!isFinite(p) || p <= 0) return null;
  if (typeof d.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d.date)) return null;
  return {
    id: String(d.id || newId()), type: d.type, p, date: d.date,
    category: String(d.category || "Other").trim().slice(0, 40) || "Other",
    note: String(d.note || "").trim().slice(0, 120),
    createdAt: Number(d.createdAt) || 0,
  };
}
function cleanSettings(d) {
  const last = d && d.last && typeof d.last === "object" ? d.last : {};
  return {
    currency: d && CURRENCIES.includes(d.currency) ? d.currency : "INR",
    budget: Math.max(0, Math.round(Number(d && d.budget)) || 0),
    last: {
      income: typeof last.income === "string" ? last.income.slice(0, 40) : "",
      expense: typeof last.expense === "string" ? last.expense.slice(0, 40) : "",
    },
  };
}
function load() {
  let raw = null;
  try {
    raw = localStorage.getItem(STORE_KEY);
    localStorage.setItem(STORE_KEY + ".check", "1");
    localStorage.removeItem(STORE_KEY + ".check");
  } catch (e) {
    S.canSave = false;
    S.problem = "This browser is blocking storage, so entries can't be saved. Turn off Private Browsing and open the app again.";
    return;
  }
  if (!raw) return;
  try {
    const d = JSON.parse(raw);
    S.txs = (Array.isArray(d.txs) ? d.txs : []).map(cleanTx).filter(Boolean);
    S.settings = cleanSettings(d.settings);
  } catch (e) {
    // Keep the unreadable data aside so a later save can't overwrite it.
    try { localStorage.setItem(STORE_KEY + ".unreadable-" + Date.now(), raw); } catch (e2) {}
    S.problem = "Your saved entries couldn't be read. Restore them from a backup file in Settings.";
  }
}
function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ v: 1, txs: S.txs, settings: S.settings }));
    return true;
  } catch (e) { return false; }
}
// Apply a change only if it could be written to storage.
function commit(nextTxs, nextSettings) {
  const prev = { txs: S.txs, settings: S.settings };
  S.txs = nextTxs || S.txs;
  S.settings = nextSettings || S.settings;
  if (persist()) return true;
  S.txs = prev.txs; S.settings = prev.settings;
  return false;
}
const SAVE_FAILED = "Couldn't save. The storage for this app is full or blocked.";

function sortTx(a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : b.createdAt - a.createdAt; }
function inMonth(m) { return S.txs.filter((t) => t.date.slice(0, 7) === m); }
function onDay(date) { return S.txs.filter((t) => t.date === date).sort(sortTx); }
function totals(list) {
  let inc = 0, exp = 0;
  for (const t of list) { if (t.type === "income") inc += t.p; else exp += t.p; }
  return { inc, exp };
}
function byCategory(list) {
  const map = new Map();
  for (const t of list) if (t.type === "expense") map.set(t.category, (map.get(t.category) || 0) + t.p);
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
}
// Earned and spent for every day of a month. days[1] is the 1st; days[0] is unused.
function dayTotals(m) {
  const n = daysIn(m);
  const days = [];
  for (let d = 0; d <= n; d++) days.push({ inc: 0, exp: 0 });
  for (const t of S.txs) {
    if (t.date.slice(0, 7) !== m) continue;
    const day = days[Number(t.date.slice(8, 10))];
    if (!day) continue;
    if (t.type === "income") day.inc += t.p; else day.exp += t.p;
  }
  return { n, days };
}
function lastCat(type) {
  return S.settings.last[type] || (type === "income" ? INCOME_CATS[0] : EXPENSE_CATS[0]);
}

/* ---------- install ---------- */
const isStandalone = (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isAndroid = /Android/.test(navigator.userAgent);
function hintHidden() { try { return localStorage.getItem(HINT_KEY) === "hidden"; } catch (e) { return false; } }

function installCard() {
  if (isStandalone || hintHidden()) return null;
  let text, action = null;
  if (isIOS) {
    text = "In Safari, tap the Share button, then “Add to Home Screen”. Do this before you add entries: the Home Screen app keeps its own separate data.";
  } else if (installEvent) {
    text = "Install it to get an app icon, a full screen and offline use.";
    action = h("button", { type: "button", class: "btn primary", onclick: async () => {
      const ev = installEvent; installEvent = null;
      try { ev.prompt(); await ev.userChoice; } catch (e) {}
      render();
    } }, "Install");
  } else if (isAndroid) {
    text = "In Chrome, tap the ⋮ menu, then “Add to Home screen” or “Install app”. You get an app icon, a full screen and offline use.";
  } else {
    text = "Use your browser's “Install” or “Add to Home Screen” option to get an app icon, a full screen and offline use.";
  }
  return h("section", { class: "card install" },
    h("div", { class: "card-head" }, h("h2", null, "Put this app on your Home Screen")),
    h("p", null, text),
    h("div", { class: "actions" }, action,
      h("button", { type: "button", class: "btn", onclick: () => { try { localStorage.setItem(HINT_KEY, "hidden"); } catch (e) {} render(); } }, "Hide this")));
}

/* ---------- rendering ---------- */
function stat(label, value, tone) {
  return h("div", { class: "stat" }, h("span", { class: "k" }, label), h("span", { class: "v" + (tone ? " " + tone : "") }, value));
}

function txRow(t) {
  const isIn = t.type === "income";
  return h("button", {
    type: "button", class: "row",
    "aria-label": "Edit " + t.category + " " + money(t.p),
    onclick: () => openEntry({ tx: t, fromDay: openSheetId === "day-scrim" ? dayOpen : null }),
  },
    h("span", { class: "tag " + (isIn ? "in" : "out"), "aria-hidden": "true" }, t.category.slice(0, 2)),
    h("span", { class: "what" },
      h("span", { class: "cat" }, t.category),
      t.note ? h("span", { class: "note" }, t.note) : null),
    h("span", { class: "amt " + (isIn ? "in" : "out") }, (isIn ? "+" : "−") + money(t.p)));
}

function catBars(cats, exp) {
  const max = cats[0][1];
  return h("div", { class: "bars" }, cats.map(([name, p]) =>
    h("div", { class: "bar-row" },
      h("div", { class: "top-line" }, h("b", null, name), h("span", null, money(p) + " · " + Math.round((p / exp) * 100) + "%")),
      h("div", { class: "track" }, h("i", { style: "width:" + ((p / max) * 100).toFixed(1) + "%" })))));
}

// One bar per day of the month. Tap a bar to open that day.
function dayChart(m, metric) {
  const { n, days } = dayTotals(m);
  const key = metric === "expense" ? "exp" : "inc";
  const verb = metric === "expense" ? "spent" : "earned";
  const max = Math.max(0, ...days.map((d) => d[key]));
  // One very large day (a salary, the rent) would flatten every other bar. Then the chart is
  // scaled to the second largest day, and the large one is drawn cut off and named below.
  const sorted = days.map((d) => d[key]).filter((v) => v > 0).sort((a, b) => b - a);
  const cut = sorted.length >= 3 && sorted[0] > sorted[1] * 3;
  const scale = cut ? sorted[1] * 1.25 : max;
  const t = today();
  const bars = [], axis = [];
  let cutDay = 0;
  for (let d = 1; d <= n; d++) {
    const date = m + "-" + pad(d);
    const v = days[d][key];
    const isCut = cut && v === max;
    if (isCut) cutDay = d;
    bars.push(h("button", {
      type: "button", class: date === t ? "today" : null,
      "aria-label": shortDate(date) + ": " + verb + " " + money(v),
      onclick: () => openDay(date),
    }, v ? h("i", { class: isCut ? "cut" : null, style: "height:" + (isCut ? 100 : Math.max(3, (v / scale) * 100)).toFixed(1) + "%" }) : null));
    axis.push(h("span", null, d === 1 || d % 5 === 0 ? String(d) : ""));
  }
  let note;
  if (!max) note = "Nothing " + verb + " in " + monthName(m) + " yet.";
  else if (cut) note = "The bar for " + cutDay + " " + monthName(m, true) + " is cut short: " + money(max) + ". Next tallest: " + money(sorted[1]) + ". Tap a bar to open that day.";
  else note = "Tallest bar: " + money(max) + ". Tap a bar to open that day.";
  return h("div", { class: "daychart-wrap" },
    h("div", { class: "daychart" + (metric === "expense" ? " spent" : "") }, bars),
    h("div", { class: "dayaxis", "aria-hidden": "true" }, axis),
    h("p", { class: "hint" }, note));
}

function renderHero(inc, exp) {
  const left = inc - exp;
  const budget = S.settings.budget;
  const base = budget > 0 ? budget : inc;
  const ratio = base > 0 ? Math.min(exp / base, 1) : (exp > 0 ? 1 : 0);
  const over = base > 0 ? exp > base : exp > 0;
  let foot;
  if (budget > 0) foot = exp > budget ? money(exp - budget) + " over your " + money(budget) + " limit" : money(budget - exp) + " left of your " + money(budget) + " limit";
  else if (inc > 0) foot = "You spent " + Math.round((exp / inc) * 100) + "% of what you earned";
  else if (exp > 0) foot = "No income recorded this month";
  else foot = "Nothing recorded this month yet";

  $("hero").replaceChildren(
    h("div", { class: "eyebrow" }, left < 0 ? "Overspent this month" : "Left this month"),
    h("div", { class: "big" + (left < 0 ? " neg" : "") }, money(left)),
    h("div", { class: "pair" },
      h("div", null, h("span", { class: "k" }, "Earned"), h("span", { class: "v in" }, money(inc))),
      h("div", null, h("span", { class: "k" }, "Spent"), h("span", { class: "v out" }, money(exp)))),
    h("div", { class: "meter", role: "img", "aria-label": foot }, h("i", { class: over ? "over" : "", style: "width:" + (ratio * 100).toFixed(1) + "%" })),
    h("div", { class: "foot" }, foot));
}

function todayCard() {
  const t = today();
  if (S.month !== t.slice(0, 7)) return null;
  const { inc, exp } = totals(onDay(t));
  return h("section", { class: "card" },
    h("div", { class: "card-head" },
      h("h2", null, "Today, " + shortDate(t)),
      h("button", { type: "button", class: "link", onclick: () => openDay(t) }, "Open today")),
    h("div", { class: "stats" }, stat("Earned today", money(inc), "in"), stat("Spent today", money(exp), "out")),
    inc || exp ? null : h("p", { class: "empty" }, "Nothing recorded today yet. Tap “+ Earned” when money comes in and “+ Spent” when you pay for something."));
}

function renderHome() {
  const list = inMonth(S.month).sort(sortTx);
  const { inc, exp } = totals(list);
  renderHero(inc, exp);
  const kids = [installCard(), todayCard()];

  kids.push(h("section", { class: "card" },
    h("div", { class: "card-head" },
      h("h2", null, "Income day by day"),
      h("button", { type: "button", class: "link", onclick: () => go("days") }, "All " + daysIn(S.month) + " days")),
    dayChart(S.month, "income")));

  const recent = h("section", { class: "card" },
    h("div", { class: "card-head" },
      h("h2", null, "Latest entries"),
      list.length > 5 ? h("button", { type: "button", class: "link", onclick: () => go("entries") }, "See all " + list.length) : null));
  if (!list.length) recent.append(h("p", { class: "empty" }, "No entries in " + monthName(S.month) + "."));
  else recent.append(h("div", { class: "rows" }, list.slice(0, 5).map(txRow)));
  kids.push(recent);

  const cats = byCategory(list);
  if (cats.length) {
    kids.push(h("section", { class: "card" },
      h("div", { class: "card-head" },
        h("h2", null, "Where it went"),
        h("button", { type: "button", class: "link", onclick: () => go("insights") }, "Insights")),
      catBars(cats.slice(0, 4), exp)));
  }
  $("view-home").replaceChildren(h("div", { class: "stack-16" }, kids));
}

// Every day of the month, one row each, with what was earned and spent that day.
function renderDays() {
  const m = S.month, metric = S.dayMetric;
  const { n, days } = dayTotals(m);
  const key = metric === "expense" ? "exp" : "inc";
  const earned = metric !== "expense";
  const elapsed = daysElapsed(m);
  let total = 0, best = 0, withAny = 0;
  for (let d = 1; d <= n; d++) {
    total += days[d][key];
    if (days[d][key] > 0) withAny++;
    if (days[d][key] > days[best][key]) best = d;
  }
  const chip = (label, value) => h("button", {
    type: "button", class: "chip", "aria-pressed": String(metric === value),
    onclick: () => { S.dayMetric = value; renderDays(); },
  }, label);

  const summary = h("section", { class: "card" },
    h("div", { class: "card-head" }, h("h2", null, "Day by day")),
    h("div", { class: "chips" }, chip("Earned", "income"), chip("Spent", "expense")),
    h("div", { class: "stats" },
      stat(earned ? "Earned this month" : "Spent this month", money(total), earned ? "in" : "out"),
      stat("Average per day", elapsed ? money(wholeUnits(total / elapsed)) : "No days yet"),
      stat((earned ? "Best day" : "Highest day") + (best ? ", " + best + " " + monthName(m, true) : ""), best ? money(days[best][key]) : "None yet"),
      stat(earned ? "Days with income" : "Days with spending", withAny + " of " + (elapsed || n))),
    dayChart(m, metric));

  const t = today();
  const rows = [h("div", { class: "dayhead" }, h("span", null, "Day"), h("span", null, "Earned"), h("span", null, "Spent"), h("span"))];
  for (let d = 1; d <= n; d++) {
    const date = m + "-" + pad(d);
    const { inc, exp } = days[d];
    const cls = "dayrow" + (date === t ? " today" : "") + (date > t ? " future" : "");
    rows.push(h("button", {
      type: "button", class: cls, "data-date": date,
      "aria-label": longDate(date) + ": earned " + money(inc) + ", spent " + money(exp),
      onclick: () => openDay(date),
    },
      h("span", { class: "d" }, h("span", { class: "n" }, d), h("span", { class: "w" }, date === t ? "Today" : weekday(date))),
      h("span", { class: "e" + (inc ? "" : " none") }, inc ? "+" + money(inc) : "–"),
      h("span", { class: "s" + (exp ? "" : " none") }, exp ? "−" + money(exp) : "–"),
      h("span", { class: "go", "aria-hidden": "true" }, "›")));
  }
  const list = h("section", { class: "card" },
    h("div", { class: "card-head" }, h("h2", null, "All " + n + " days"), h("span", { class: "hint" }, "Tap a day to add or change")),
    h("div", { class: "rows" }, rows));

  $("view-days").replaceChildren(h("div", { class: "stack-16" }, summary, list));
}

function renderEntries() {
  const q = S.q.trim().toLowerCase();
  const list = inMonth(S.month)
    .filter((t) => S.filter === "all" || t.type === S.filter)
    .filter((t) => !q || t.category.toLowerCase().includes(q) || t.note.toLowerCase().includes(q))
    .sort(sortTx);
  const box = $("entry-list");
  if (!list.length) {
    box.replaceChildren(h("p", { class: "empty" }, q || S.filter !== "all" ? "No entries match." : "No entries in " + monthName(S.month) + "."));
    return;
  }
  const out = [];
  let cur = null, group = [];
  const flush = () => {
    if (!group.length) return;
    const { inc, exp } = totals(group);
    out.push(h("div", { class: "day" }, h("span", null, dayLabel(cur)), h("span", null, money(inc - exp, { plus: true }))));
    out.push(...group.map(txRow));
  };
  for (const t of list) {
    if (t.date !== cur) { flush(); cur = t.date; group = []; }
    group.push(t);
  }
  flush();
  box.replaceChildren(...out);
}

function renderInsights() {
  const list = inMonth(S.month);
  const { inc, exp } = totals(list);
  const kids = [];

  const days = daysElapsed(S.month) || daysIn(S.month);
  const biggest = list.filter((t) => t.type === "expense").sort((a, b) => b.p - a.p)[0];
  const all = totals(S.txs);
  kids.push(h("section", { class: "card" },
    h("div", { class: "card-head" }, h("h2", null, monthName(S.month) + " in numbers")),
    h("div", { class: "stats" },
      stat("Saved", inc > 0 ? Math.round(((inc - exp) / inc) * 100) + "% of income" : "No income yet"),
      stat("Earned per day", money(wholeUnits(inc / days))),
      stat("Spent per day", money(wholeUnits(exp / days))),
      stat("Biggest expense", biggest ? money(biggest.p) + " " + biggest.category : "None"),
      stat("Balance, all time", money(all.inc - all.exp)))));

  const months = [];
  for (let i = 5; i >= 0; i--) months.push(shiftMonth(S.month, -i));
  const data = months.map((m) => ({ m, ...totals(inMonth(m)) }));
  const max = Math.max(0, ...data.map((d) => Math.max(d.inc, d.exp)));
  kids.push(h("section", { class: "card" },
    h("div", { class: "card-head" }, h("h2", null, "Last six months"), max ? h("span", { class: "hint" }, "Tallest bar: " + money(max)) : null),
    h("div", { class: "trend" }, data.map((d) =>
      h("button", {
        type: "button", "aria-pressed": String(d.m === S.month),
        "aria-label": monthName(d.m) + ": earned " + money(d.inc) + ", spent " + money(d.exp),
        onclick: () => { S.month = d.m; render(); },
      },
        h("span", { class: "cols" },
          d.inc ? h("i", { class: "in", style: "height:" + ((d.inc / max) * 100).toFixed(1) + "%" }) : null,
          d.exp ? h("i", { class: "out", style: "height:" + ((d.exp / max) * 100).toFixed(1) + "%" }) : null),
        h("span", { class: "m" }, monthName(d.m, true))))),
    h("div", { class: "legend" }, h("span", { class: "in" }, "Earned"), h("span", { class: "out" }, "Spent"))));

  const cats = byCategory(list);
  kids.push(h("section", { class: "card" },
    h("div", { class: "card-head" }, h("h2", null, "Spending by category")),
    cats.length ? catBars(cats, exp) : h("p", { class: "empty" }, "No spending recorded in " + monthName(S.month) + ".")));

  $("view-insights").replaceChildren(h("div", { class: "stack-16" }, kids));
}

function render() {
  $("month-label").textContent = monthName(S.month);
  $("problem").hidden = !S.problem;
  $("problem").textContent = S.problem;
  $("add-income").disabled = !S.canSave;
  $("add-expense").disabled = !S.canSave;
  $("hero").hidden = S.view !== "home";
  for (const v of VIEWS) $("view-" + v).hidden = v !== S.view;
  document.querySelectorAll(".bottom nav button").forEach((b) => {
    if (b.dataset.view === S.view) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  if (S.view === "home") renderHome();
  else if (S.view === "days") renderDays();
  else if (S.view === "entries") renderEntries();
  else renderInsights();
  drawDay();
}

/* ---------- moving around ----------
   The phone's Back button (and the back swipe) closes an open sheet first, then returns to
   Home, then leaves the app, the way an installed app behaves. */
function hashView() { const v = location.hash.slice(1); return VIEWS.includes(v) ? v : "home"; }

function go(view) {
  view = VIEWS.includes(view) ? view : "home";
  const prev = S.view;
  if (view !== prev) {
    S.view = view;
    const cur = history.state || {};
    try {
      if (view === "home" && cur.deep) history.back();                      // Home is the page underneath
      else if (prev === "home") history.pushState({ v: view, deep: true }, "", "#" + view);
      else history.replaceState({ v: view, deep: !!cur.deep }, "", "#" + view);
    } catch (e) {}
  }
  render();
  window.scrollTo(0, 0);
  if (view === "days") showToday();
}
function showToday() {
  const row = document.querySelector(".dayrow.today");
  if (row) row.scrollIntoView({ block: "center" });
}

addEventListener("popstate", (e) => {
  const st = e.state || {};
  if (openSheetId && st.sheet !== openSheetId) hideSheet(true);
  const v = VIEWS.includes(st.v) ? st.v : hashView();
  if (v !== S.view) { S.view = v; render(); window.scrollTo(0, 0); }
});

let toastTimer = 0;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}
function buzz() { try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) {} }

/* ---------- sheets ---------- */
// Going from one sheet straight to another reuses the same Back step.
function showSheet(id) {
  clearTimeout(toastTimer); $("toast").hidden = true;
  const had = openSheetId;
  if (had && had !== id) $(had).hidden = true;
  $(id).hidden = false;
  openSheetId = id;
  document.documentElement.classList.add("locked");
  const st = { v: S.view, sheet: id };
  try { if (had) history.replaceState(st, ""); else history.pushState(st, ""); } catch (e) {}
}
function hideSheet(fromBack) {
  if (!openSheetId) return;
  $(openSheetId).hidden = true;
  openSheetId = null; D = null; dayOpen = null;
  document.documentElement.classList.remove("locked");
  if (!fromBack) { try { if (history.state && history.state.sheet) history.back(); } catch (e) {} }
}

// Keep the sheet inside the visible area when the on-screen keyboard opens.
if (window.visualViewport) {
  const vv = window.visualViewport;
  const fit = () => {
    document.documentElement.style.setProperty("--vvh", vv.height + "px");
    document.documentElement.style.setProperty("--vvt", vv.offsetTop + "px");
  };
  vv.addEventListener("resize", fit);
  vv.addEventListener("scroll", fit);
  fit();
}

/* ---------- entry sheet ---------- */
function drawCats() {
  const cats = D.type === "income" ? INCOME_CATS : EXPENSE_CATS;
  const list = cats.includes(D.category) ? cats : [D.category, ...cats];
  $("cat-chips").replaceChildren(...list.map((c) =>
    h("button", { type: "button", class: "chip", "aria-pressed": String(c === D.category), onclick: () => { D.category = c; drawCats(); } }, c)));
}
function drawType() {
  $("type-expense").setAttribute("aria-pressed", String(D.type === "expense"));
  $("type-income").setAttribute("aria-pressed", String(D.type === "income"));
}
function drawDateChips() {
  const v = $("f-date").value;
  const chip = (label, date) => h("button", {
    type: "button", class: "chip", "aria-pressed": String(v === date),
    onclick: () => { $("f-date").value = date; drawDateChips(); },
  }, label);
  $("date-chips").replaceChildren(chip("Today", today()), chip("Yesterday", yesterday()));
}
function setType(type) {
  if (D.type === type) return;
  D.type = type;
  D.category = lastCat(type);
  drawType(); drawCats();
}
// o.tx: edit this entry. Otherwise a new entry of o.type on o.date.
// o.fromDay: the day sheet to return to afterwards.
function openEntry(o) {
  o = o || {};
  if (!S.canSave) return;
  const t = o.tx || null;
  const type = t ? t.type : (o.type === "income" ? "income" : "expense");
  D = { id: t ? t.id : null, type, category: t ? t.category : lastCat(type), createdAt: t ? t.createdAt : 0, fromDay: o.fromDay || null };
  $("entry-title").textContent = t ? "Edit entry" : "New entry";
  $("cur-symbol").textContent = currencySymbol();
  $("f-amount").value = t ? String(t.p / 100) : "";
  $("f-note").value = t ? t.note : "";
  $("f-date").value = t ? t.date : (o.date || (S.month === today().slice(0, 7) ? today() : S.month + "-01"));
  $("entry-err").textContent = "";
  const del = $("entry-delete");
  del.hidden = !t; del.textContent = "Delete"; del.dataset.armed = "";
  drawType(); drawCats(); drawDateChips();
  showSheet("entry-scrim");
  // Focus in the same tap, or the phone's keyboard won't open.
  if (!t) $("f-amount").focus();
}
// Closes the entry sheet. If it was opened from a day, go back to that day.
function closeEntry(date) {
  const back = D && D.fromDay;
  if (back) openDay(date || back);
  else hideSheet();
  D = null;
}

$("type-expense").addEventListener("click", () => setType("expense"));
$("type-income").addEventListener("click", () => setType("income"));
$("f-date").addEventListener("input", drawDateChips);
$("f-date").addEventListener("change", drawDateChips);
$("entry-close").addEventListener("click", () => closeEntry());
$("entry-scrim").addEventListener("click", (e) => { if (e.target === $("entry-scrim")) closeEntry(); });

$("entry-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!D) return;
  const err = $("entry-err");
  const p = parseAmount($("f-amount").value);
  if (!p) { err.textContent = "Enter an amount greater than 0."; $("f-amount").focus(); return; }
  const date = $("f-date").value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { err.textContent = "Pick a day."; return; }
  const editing = !!D.id;
  const tx = {
    id: D.id || newId(), type: D.type, p, date, category: D.category,
    note: $("f-note").value.trim().slice(0, 120),
    createdAt: D.createdAt || Date.now(),
  };
  const next = editing ? S.txs.map((t) => (t.id === tx.id ? tx : t)) : [...S.txs, tx];
  // Remember the category, so tomorrow's entry is amount, then Save.
  const settings = { ...S.settings, last: { ...S.settings.last, [tx.type]: tx.category } };
  if (!commit(next, settings)) { err.textContent = SAVE_FAILED; return; }
  S.month = date.slice(0, 7);
  closeEntry(date);
  render();
  buzz();
  if (editing) toast("Entry updated");
  else toast((tx.type === "income" ? "Saved: earned " : "Saved: spent ") + money(p));
});

$("entry-delete").addEventListener("click", () => {
  const del = $("entry-delete");
  if (!D || !D.id) return;
  if (!del.dataset.armed) { del.dataset.armed = "1"; del.textContent = "Tap again to delete"; return; }
  if (!commit(S.txs.filter((t) => t.id !== D.id))) { $("entry-err").textContent = SAVE_FAILED; return; }
  closeEntry();
  render();
  toast("Entry deleted");
});

$("add-income").addEventListener("click", () => openEntry({ type: "income" }));
$("add-expense").addEventListener("click", () => openEntry({ type: "expense" }));

/* ---------- day sheet ---------- */
function drawDay() {
  if (!dayOpen) return;
  const list = onDay(dayOpen);
  const { inc, exp } = totals(list);
  $("day-title").textContent = dayOpen === today() ? "Today, " + shortDate(dayOpen) : longDate(dayOpen);
  $("day-totals").replaceChildren(stat("Earned", money(inc), "in"), stat("Spent", money(exp), "out"));
  $("day-list").replaceChildren(...(list.length ? list.map(txRow) : [h("p", { class: "empty" }, "Nothing recorded for this day.")]));
}
function openDay(date) {
  dayOpen = date;
  if (date.slice(0, 7) !== S.month) { S.month = date.slice(0, 7); render(); }
  drawDay();
  showSheet("day-scrim");
}
$("day-close").addEventListener("click", () => hideSheet());
$("day-scrim").addEventListener("click", (e) => { if (e.target === $("day-scrim")) hideSheet(); });
$("day-prev").addEventListener("click", () => openDay(shiftDay(dayOpen, -1)));
$("day-next").addEventListener("click", () => openDay(shiftDay(dayOpen, 1)));
$("day-add-income").addEventListener("click", () => openEntry({ type: "income", date: dayOpen, fromDay: dayOpen }));
$("day-add-expense").addEventListener("click", () => openEntry({ type: "expense", date: dayOpen, fromDay: dayOpen }));

/* ---------- settings sheet ---------- */
function drawBackupCount() {
  const n = S.txs.length;
  $("backup-count").textContent = n === 1 ? "1 entry on this phone." : n + " entries on this phone.";
}
function openSettings() {
  const sel = $("s-currency");
  sel.replaceChildren(...CURRENCIES.map((c) => h("option", { value: c }, c)));
  sel.value = S.settings.currency;
  $("s-budget").value = S.settings.budget ? String(S.settings.budget / 100) : "";
  $("settings-err").textContent = "";
  $("backup-result").textContent = "";
  drawBackupCount();
  showSheet("settings-scrim");
}
$("open-settings").addEventListener("click", openSettings);
$("settings-close").addEventListener("click", () => hideSheet());
$("settings-scrim").addEventListener("click", (e) => { if (e.target === $("settings-scrim")) hideSheet(); });

$("settings-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const err = $("settings-err");
  const raw = $("s-budget").value.trim();
  const budget = raw ? parseAmount(raw) : 0;
  if (raw && !budget) { err.textContent = "Enter the limit as a number, or leave it empty."; return; }
  const currency = CURRENCIES.includes($("s-currency").value) ? $("s-currency").value : "INR";
  if (!S.canSave || !commit(null, { ...S.settings, currency, budget })) { err.textContent = SAVE_FAILED; return; }
  hideSheet(); render(); toast("Settings saved");
});

/* ---------- backup and restore (CSV) ---------- */
function toCsv() {
  const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
  const lines = ["Date,Type,Category,Amount,Note,ID"];
  for (const t of [...S.txs].sort(sortTx)) {
    lines.push([t.date, t.type === "income" ? "Earned" : "Spent", q(t.category), (t.p / 100).toFixed(2), q(t.note), q(t.id)].join(","));
  }
  return "﻿" + lines.join("\r\n") + "\r\n";
}

function parseCsv(text) {
  text = text.replace(/^﻿/, "");
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = ""; rows.push(row); row = [];
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

function parseDate(s) {
  s = String(s).trim();
  let y, m, d;
  let hit = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (hit) { y = +hit[1]; m = +hit[2]; d = +hit[3]; }
  else {
    hit = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/.exec(s); // day first, as spreadsheets in India write it
    if (!hit) return null;
    d = +hit[1]; m = +hit[2]; y = +hit[3];
  }
  if (m < 1 || m > 12 || d < 1 || d > new Date(y, m, 0).getDate()) return null;
  return y + "-" + pad(m) + "-" + pad(d);
}

// Adds the entries in a CSV to what is already here. Never removes or overwrites anything.
function importCsv(text) {
  const rows = parseCsv(text);
  if (!rows.length) return { added: 0, dupes: 0, bad: 0, next: S.txs };
  let cols = { date: 0, type: 1, category: 2, amount: 3, note: 4, id: 5 };
  const first = rows[0].map((x) => x.trim().toLowerCase());
  if (first.includes("date") && first.includes("amount")) {
    cols = {};
    for (const k of ["date", "type", "category", "amount", "note", "id"]) cols[k] = first.indexOf(k);
    rows.shift();
  }
  const cell = (r, k) => (cols[k] >= 0 && r[cols[k]] != null ? String(r[cols[k]]).trim() : "");
  const sig = (t) => [t.date, t.type, t.category, t.p, t.note].join("|");
  const haveIds = new Set(S.txs.map((t) => t.id));
  const haveSigs = new Set(S.txs.map(sig));
  const base = Date.now();
  const add = [];
  let dupes = 0, bad = 0;
  rows.forEach((r, i) => {
    const date = parseDate(cell(r, "date"));
    const kind = cell(r, "type").toLowerCase();
    const type = /^(earned|income|credit|in)$/.test(kind) ? "income" : /^(spent|expense|debit|out)$/.test(kind) ? "expense" : null;
    const p = parseAmount(cell(r, "amount"));
    if (!date || !type || !p) { bad++; return; }
    const id = cell(r, "id");
    const tx = cleanTx({ id: id || newId(), type, p, date, category: cell(r, "category"), note: cell(r, "note"), createdAt: base - i });
    if (id ? haveIds.has(id) : haveSigs.has(sig(tx))) { dupes++; return; }
    haveIds.add(tx.id);
    add.push(tx);
  });
  return { added: add.length, dupes, bad, next: [...S.txs, ...add] };
}

$("backup-save").addEventListener("click", async () => {
  const out = $("backup-result");
  if (!S.txs.length) { out.textContent = "There are no entries to back up yet."; return; }
  const name = "finance-tracker-backup-" + today() + ".csv";
  const file = new File([toCsv()], name, { type: "text/csv" });
  // On a phone this opens the share sheet, where "Save to Files" keeps the backup.
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); out.textContent = "Backup of " + S.txs.length + " entries handed over."; return; }
    catch (e) { if (e && e.name === "AbortError") { out.textContent = "Backup cancelled."; return; } }
  }
  const url = URL.createObjectURL(file);
  const a = h("a", { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  out.textContent = "Backup of " + S.txs.length + " entries saved as " + name + ".";
});

$("backup-restore").addEventListener("click", () => $("backup-file").click());
$("backup-file").addEventListener("change", async (e) => {
  const out = $("backup-result");
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file) return;
  let res;
  try { res = importCsv(await file.text()); }
  catch (ex) { out.textContent = "That file couldn't be read. Choose a backup file saved by this app."; return; }
  if (!res.added && !res.dupes) { out.textContent = "No entries were found in that file. Choose a backup file saved by this app."; return; }
  if (res.added && !commit(res.next)) { out.textContent = SAVE_FAILED; return; }
  const parts = [res.added === 1 ? "Added 1 entry." : "Added " + res.added + " entries."];
  if (res.dupes) parts.push(res.dupes + " already here.");
  if (res.bad) parts.push(res.bad + (res.bad === 1 ? " row" : " rows") + " couldn't be read.");
  out.textContent = parts.join(" ");
  drawBackupCount();
  render();
});

/* ---------- controls ---------- */
$("prev-month").addEventListener("click", () => { S.month = shiftMonth(S.month, -1); render(); });
$("next-month").addEventListener("click", () => { S.month = shiftMonth(S.month, 1); render(); });
document.querySelectorAll(".bottom nav button").forEach((b) => b.addEventListener("click", () => go(b.dataset.view)));
$("filters").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-f]");
  if (!b) return;
  S.filter = b.dataset.f;
  document.querySelectorAll("#filters button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  renderEntries();
});
$("search").addEventListener("input", (e) => { S.q = e.target.value; renderEntries(); });
addEventListener("keydown", (e) => { if (e.key === "Escape" && openSheetId) { if (openSheetId === "entry-scrim") closeEntry(); else hideSheet(); } });
// Another tab or window of the app changed the data.
addEventListener("storage", (e) => { if (e.key === STORE_KEY) { load(); render(); } });
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvent = e; if (S.view === "home") render(); });
// The app was left open overnight: "today" has moved on.
let shownDay = today();
document.addEventListener("visibilitychange", () => {
  if (document.hidden || shownDay === today()) return;
  const wasCurrent = S.month === shownDay.slice(0, 7);
  shownDay = today();
  if (wasCurrent && !openSheetId) S.month = shownDay.slice(0, 7);
  render();
});

/* ---------- start ---------- */
load();
S.view = hashView();
// A long press on the app icon (Android) offers "Add money earned" and "Add money spent".
const startAdd = new URLSearchParams(location.search).get("add");
try {
  history.replaceState({ v: S.view, deep: !!(history.state && history.state.deep) }, "",
    location.pathname + (S.view === "home" ? "" : "#" + S.view));
} catch (e) {}
render();
if (S.view === "days") showToday();
if (startAdd === "income" || startAdd === "expense") openEntry({ type: startAdd });

// Ask the browser not to clear this app's data when the device runs low on space.
try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) {}

// Offline support. When a new version has been downloaded, switch to it if nothing is in progress.
if ("serviceWorker" in navigator) {
  const hadWorker = !!navigator.serviceWorker.controller;
  let switched = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadWorker || switched) return;
    switched = true;
    if (!openSheetId && !S.q) location.reload();
  });
  addEventListener("load", () => { navigator.serviceWorker.register("sw.js").catch(() => {}); });
}
