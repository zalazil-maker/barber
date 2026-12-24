const BARBERS = ["Momo", "Amine", "Fateh"]; // Barbers shown in the app (input UI, Caisse, Check-In)
// Barbers customers can book on the website. Fateh is in the app only.
const SITE_BARBERS = ["Momo", "Amine"];
// Sami was fired and replaced by Momo. Historical rows before this date still
// belong to Sami and should be shown as such in past-week Stats / Analytics.
const MOMO_START = new Date(2026, 6, 2).getTime(); // July 2, 2026
// Fateh appears in Stats / Analytics / PDFs from this date, never in older ranges.
const FATEH_START = new Date(2026, 10, 21).getTime(); // November 21, 2026

function barbersForRange(startMs, endMs) {
  const list = [];
  if (startMs < MOMO_START) list.push("Sami");
  if (endMs > MOMO_START) list.push("Momo");
  list.push("Amine");
  if (endMs > FATEH_START) list.push("Fateh");
  return list;
}
function barberColorClass(name) {
  if (name === "Fateh") return "fateh";
  return name === "Amine" ? "amine" : "sami";
}
// Set by the setup: the Cloudflare worker address that safely talks to Neon.
const WORKER_URL = "https://barbershop.ezalazil.workers.dev";
const EVENTS_KEY = "barbershop_events_v1";
const PENDING_KEY = "barbershop_pending_v1";
// Must be declared before `state`, which calls loadAdminKey() while
// initialising — a const declared later is still in the temporal dead zone,
// and the ReferenceError would be swallowed by that function's try/catch.
const ADMIN_KEY_STORE = "barbershop_admin_key_v1";
const CAMPAIGN_DRAFT_KEY = "barbershop_campaign_draft_v1";

// Starting text for the email campaign in the RDV tab. Edited on screen, and
// the edited version is kept on the device until it is sent.
const CAMPAIGN_DEFAULT = {
  subject: "Nouveau chez Luxury Barber : un soin visage offert à chaque rendez-vous",
  message: [
    "Bonne nouvelle : désormais, chaque rendez-vous chez Luxury Barber s'accompagne d'un soin visage offert.",
    "",
    "En plus de votre coupe ou de votre barbe, repartez avec une peau nette et reposée — sans supplément.",
    "",
    "Réservez votre prochain passage en ligne : https://luxurybarber80.fr",
    "",
    "À très bientôt,",
    "L'équipe Luxury Barber",
    "11 rue Duméril, 80000 Amiens",
  ].join("\n"),
};

function loadCampaignDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(CAMPAIGN_DRAFT_KEY) || "null");
    if (d && typeof d.subject === "string" && typeof d.message === "string") return d;
  } catch (e) {}
  return { ...CAMPAIGN_DEFAULT, testTo: "" };
}
function saveCampaignDraft() {
  const c = state.campaign;
  try {
    localStorage.setItem(
      CAMPAIGN_DRAFT_KEY,
      JSON.stringify({ subject: c.subject, message: c.message, testTo: c.testTo })
    );
  } catch (e) {}
}

const state = {
  view: "home",
  tab: "register",
  selectedBarber: null,
  amount: "",
  weekOffset: 0,
  selectedDayOffset: null, // null = whole week; 0..6 = single day within current week
  editingId: null,
  coupon: false,
  rdv: false,
  entryDate: null, // YYYY-MM-DD; null = today
  analytics: { period: "week", scope: "all", offset: 0 },
  caisse: { barber: null, dayOffset: 0, mode: "esp" },
  rdvTab: {
    dayOffset: 0, // 0 = today
    key: loadAdminKey(),
    bookings: [],
    blocked: [],
    loading: false,
    error: "",
    loadedFor: null,
    push: "unknown", // unknown | on | off | denied | unsupported
    pushBusy: false,
    prices: null, // Planity price list, loaded when the editor opens
    pricesOpen: false,
    pricesBusy: false,
    addOpen: false, // "+ Ajouter un RDV" form (clients who book by phone)
    addBusy: false,
    addError: "",
    paidEdit: null, // booking id whose "Payé en ligne" buttons are reopened
    editId: null, // booking id whose prestation / price is being changed
    editDraft: {},
    editBusy: false,
    editError: "",
  },
  // Set when Encaisser is tapped in the RDV tab: the booking being paid.
  rdvPay: null, // { barber, price, prepaid, name } or null
  campaign: {
    ...loadCampaignDraft(),
    preview: null, // counts from the worker for the current text
    busy: false,
    progress: "",
    error: "",
  },
  sync: "idle", // idle | syncing | offline
  events: loadCache(),
  pending: loadPending(),
  data: { entries: [], checkins: [], expenses: [], deleted: [], acomptes: [], products: [], retraits: [], drawerCounts: [] },
  drawerForm: null, // null | "retrait" | "count" — the open input on the cash-drawer card
};

// The admin code is typed once per device and kept locally, so it never has to
// live in this file (which is served publicly alongside the website).
function loadAdminKey() {
  try {
    return localStorage.getItem(ADMIN_KEY_STORE) || "";
  } catch (e) {
    return "";
  }
}
function saveAdminKey(k) {
  try {
    localStorage.setItem(ADMIN_KEY_STORE, k);
  } catch (e) {}
  shareAdminKeyWithSW(k);
}

// A service worker cannot read localStorage, but it needs the admin code to
// fetch the booking details when a push arrives. The Cache API is readable
// from both sides, so the key is mirrored there.
function shareAdminKeyWithSW(k) {
  if (!("caches" in self) || !k) return;
  caches
    .open("lb-cfg")
    .then((c) => c.put("/__lb/admin-key", new Response(k)))
    .catch(() => {});
}

// Booking details come from the public website, so they must never be dropped
// into innerHTML unescaped.
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

const SERVICE_LABELS = {
  cheveux: "Cheveux",
  barbe: "Barbe",
  both: "Cheveux + Barbe",
  enfant: "Enfant",
};

function loadCache() {
  try {
    const raw = localStorage.getItem(EVENTS_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return [];
}
function saveCache() {
  localStorage.setItem(EVENTS_KEY, JSON.stringify(state.events));
}
function loadPending() {
  try {
    const raw = localStorage.getItem(PENDING_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return [];
}
function savePending() {
  localStorage.setItem(PENDING_KEY, JSON.stringify(state.pending));
}

function rebuildData() {
  const d = { entries: [], checkins: [], expenses: [], deleted: [], acomptes: [], products: [], retraits: [], drawerCounts: [] };
  for (const e of state.events) {
    const time = Number(e.ts);
    if (e.deleted_at) {
      d.deleted.push({
        id: e.id,
        type: e.type,
        barber: e.barber,
        amount: e.amount,
        method: e.method,
        coupon: !!e.coupon,
        rdv: !!e.rdv,
        time,
        createdAt: e.created_at || null,
        deletedAt: e.deleted_at,
      });
      continue;
    }
    if (e.type === "entry")
      d.entries.push({
        id: e.id,
        barber: e.barber,
        amount: e.amount,
        method: e.method,
        coupon: !!e.coupon,
        rdv: !!e.rdv,
        prepaid: Number(e.prepaid) > 0 ? Number(e.prepaid) : 0,
        time,
        createdAt: e.created_at || null,
      });
    else if (e.type === "expense")
      d.expenses.push({ id: e.id, amount: e.amount, time, createdAt: e.created_at || null });
    else if (e.type === "checkin")
      d.checkins.push({ id: e.id, barber: e.barber, time, createdAt: e.created_at || null });
    else if (e.type === "acompte")
      d.acomptes.push({ id: e.id, barber: e.barber, amount: e.amount, time, createdAt: e.created_at || null });
    else if (e.type === "product")
      d.products.push({ id: e.id, barber: e.barber, amount: e.amount, method: e.method || null, time, createdAt: e.created_at || null });
    // Cash the owner takes out of the drawer, and actual counts of the drawer.
    // Neither is shop income or an expense, so Stats, Analytics and the PDFs ignore them.
    else if (e.type === "retrait")
      d.retraits.push({ id: e.id, amount: Number(e.amount) || 0, time });
    else if (e.type === "drawer_count")
      d.drawerCounts.push({ id: e.id, amount: Number(e.amount) || 0, time });
  }
  state.data = d;
}

// A sale can be partly prepaid online (a Planity deposit): `amount` stays the
// full price, so the client counts once and the barber's share is unchanged,
// `prepaid` is the online part and the rest was paid with `method`.
function paidPart(e, m) {
  const pre = Math.min(Number(e.prepaid) || 0, Number(e.amount) || 0);
  if (m === "LIGNE") return e.method === "LIGNE" ? e.amount : pre;
  return e.method === m ? e.amount - pre : 0;
}

// The database keeps sale amounts in whole euros: an amount with cents
// (an 11.50 € acompte) is refused, and that one sale would then block every
// sale after it in the queue. Round before anything is queued.
function wholeAmount(obj) {
  if (obj && obj.amount != null && obj.amount !== "" && Number.isFinite(Number(obj.amount))) {
    obj.amount = Math.round(Number(obj.amount));
  }
  return obj;
}

function localInsert(row) {
  wholeAmount(row);
  state.events.push(row);
  saveCache();
  state.pending.push({ op: "insert", row });
  savePending();
  rebuildData();
}
function localUpdate(id, patch) {
  wholeAmount(patch);
  const ev = state.events.find((e) => e.id === id);
  if (ev) Object.assign(ev, patch);
  saveCache();
  state.pending.push({ op: "update", id, patch });
  savePending();
  rebuildData();
}
function localDelete(id) {
  const ev = state.events.find((e) => e.id === id);
  if (ev) ev.deleted_at = new Date().toISOString();
  saveCache();
  state.pending.push({ op: "delete", id });
  savePending();
  rebuildData();
}

async function postWorker(payload) {
  const res = await fetch(WORKER_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error("worker " + res.status);
  return res.json();
}

async function flushPending() {
  while (state.pending.length) {
    const job = state.pending[0];
    // Sales queued by an older version may still carry cents: round them.
    wholeAmount(job.row);
    wholeAmount(job.patch);
    try {
      if (job.op === "insert") {
        await postWorker({ op: "insert", row: job.row });
      } else if (job.op === "update") {
        await postWorker({ op: "update", id: job.id, patch: job.patch });
      } else if (job.op === "delete") {
        await postWorker({ op: "delete", id: job.id });
      }
      state.pending.shift();
      savePending();
    } catch (err) {
      return false;
    }
  }
  return true;
}

async function fetchAll() {
  const res = await fetch(WORKER_URL, { method: "GET" });
  if (!res.ok) {
    // If the worker forwarded a Neon quota-exceeded error, surface it clearly
    // so the operator knows to upgrade / wait for reset instead of hunting a bug.
    let body = "";
    try { body = await res.text(); } catch (e) {}
    const quota = /compute time quota|exceeded the compute|402/i.test(body);
    const err = new Error("fetch " + res.status);
    err.quota = quota;
    throw err;
  }
  const rows = await res.json();
  state.events = rows.map((r) => ({
    id: r.id,
    type: r.type,
    barber: r.barber,
    amount: r.amount == null ? null : Number(r.amount),
    method: r.method,
    ts: Number(r.ts),
    deleted_at: r.deleted_at || null,
    coupon: r.coupon === true || r.coupon === "t" || r.coupon === "true",
    rdv: r.rdv === true || r.rdv === "t" || r.rdv === "true",
    prepaid: r.prepaid == null ? null : Number(r.prepaid),
    created_at: r.created_at || null,
  }));
  // Changes made while this download was in flight are still queued; lay them
  // over the server copy so the screen doesn't show the old value meanwhile.
  for (const job of state.pending) {
    const ev = state.events.find((e) => e.id === (job.op === "insert" ? job.row.id : job.id));
    if (job.op === "insert" && !ev) state.events.push({ ...job.row });
    else if (job.op === "update" && ev) Object.assign(ev, job.patch);
    else if (job.op === "delete" && ev) ev.deleted_at = ev.deleted_at || new Date().toISOString();
  }
  saveCache();
  rebuildData();
}

let syncing = false;
async function syncNow() {
  if (syncing) return;
  syncing = true;
  setSync("syncing");
  try {
    const flushed = await flushPending();
    if (flushed === false) {
      setSync("offline");
      return;
    }
    await fetchAll();
    setSync("idle");
    if (!isMidEntry()) render();
  } catch (err) {
    setSync(err && err.quota ? "quota" : "offline");
  } finally {
    syncing = false;
    // A save made during this sync was skipped by its own syncNow (one runs at
    // a time); send it now instead of waiting for the next refresh.
    if (state.pending.length && state.sync === "idle") setTimeout(syncNow, 0);
  }
}

// Background syncs re-draw the screen; never do that while someone is typing
// in a text field, or the keyboard closes and the cursor jumps.
const TYPING_FIELDS = ["camp-subject", "camp-message", "camp-test-to", "rdv-key-input", "drawer-amount"];

function isMidEntry() {
  const ae = typeof document !== "undefined" ? document.activeElement : null;
  if (ae && TYPING_FIELDS.includes(ae.id)) return true;
  // The "Ajouter un RDV" form is open: background syncs must not redraw it.
  if (state.tab === "rdv" && (state.rdvTab.addOpen || state.rdvTab.editId)) return true;
  return (
    state.tab === "register" &&
    ["amount", "payment", "expense-amount", "product-amount", "product-payment", "acompte-amount"].includes(state.view)
  );
}

function setSync(s) {
  state.sync = s;
  const badge = document.getElementById("sync-badge");
  if (badge) {
    badge.className = "sync-badge " + s;
    badge.textContent =
      s === "syncing"
        ? "Syncing…"
        : s === "quota"
        ? "DB quota reached"
        : s === "offline"
        ? "Offline – will retry"
        : "Synced";
  }
}

function startOfWeek(date) {
  const d = new Date(date);
  const day = d.getDay();
  const diff = (day === 0 ? -6 : 1) - day;
  d.setDate(d.getDate() + diff);
  d.setHours(0, 0, 0, 0);
  return d;
}
function endOfWeek(date) {
  const d = startOfWeek(date);
  d.setDate(d.getDate() + 7);
  return d;
}
function formatDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, { day: "2-digit", month: "short" });
}
function formatTime(ts) {
  return new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}
function formatDay(ts) {
  return new Date(ts).toLocaleDateString(undefined, {
    weekday: "short",
    day: "2-digit",
    month: "short",
  });
}
function getCurrentWeekRange() {
  const now = new Date();
  now.setDate(now.getDate() + state.weekOffset * 7);
  return { start: startOfWeek(now).getTime(), end: endOfWeek(now).getTime() };
}
function getCurrentMonthRange() {
  // Anchor to the month that contains the currently-viewed week's start.
  const { start } = getCurrentWeekRange();
  const d = new Date(start);
  const s = new Date(d.getFullYear(), d.getMonth(), 1);
  const e = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  return {
    start: s.getTime(),
    end: e.getTime(),
    label: s.toLocaleDateString(undefined, { month: "long", year: "numeric" }),
    monthStart: s,
  };
}
function getWeekLabel() {
  const { start, end } = getCurrentWeekRange();
  const endDisplay = new Date(end - 1);
  if (state.weekOffset === 0) return `This week (${formatDate(start)} - ${formatDate(endDisplay)})`;
  if (state.weekOffset === -1) return `Last week (${formatDate(start)} - ${formatDate(endDisplay)})`;
  return `${formatDate(start)} - ${formatDate(endDisplay)}`;
}
function todayKey(ts = Date.now()) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function isoDaysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function tsFromEntryDate() {
  // If no entryDate, use right now. Otherwise use the chosen calendar day
  // with the current time of day, so the entry sits sensibly inside that day.
  if (!state.entryDate || state.entryDate === todayISO()) return Date.now();
  const [y, m, d] = state.entryDate.split("-").map(Number);
  const now = new Date();
  return new Date(y, m - 1, d, now.getHours(), now.getMinutes(), now.getSeconds()).getTime();
}

function isBackdated(time, createdAt) {
  if (!createdAt) return false;
  const c = new Date(createdAt);
  return todayKey(c.getTime()) !== todayKey(time);
}
function checkinToday(barber) {
  return state.data.checkins.find(
    (c) => c.barber === barber && todayKey(c.time) === todayKey()
  );
}

function showToast(message) {
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 1800);
}

function newId() {
  return Date.now() + "-" + Math.random().toString(36).slice(2, 7);
}

function buildWeeklyReport() {
  const { start, end } = getCurrentWeekRange();
  const entries = state.data.entries.filter((e) => e.time >= start && e.time < end);
  const expenses = state.data.expenses.filter((e) => e.time >= start && e.time < end);
  const acomptes = state.data.acomptes.filter((e) => e.time >= start && e.time < end);
  const products = state.data.products.filter((e) => e.time >= start && e.time < end);

  const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);
  const cash = (arr) => arr.filter((e) => e.method === "ESP");
  const card = (arr) => arr.filter((e) => e.method === "CB");
  const online = (arr) => arr.filter((e) => e.method === "LIGNE");

  const haircutGross = sum(entries, (e) => e.amount);
  const productsTotal = sum(products, (e) => e.amount);
  const totals = {
    customers: entries.length,
    haircutGross,
    productsTotal,
    productsCount: products.length,
    gross: haircutGross + productsTotal,
    cash: sum(entries, (e) => paidPart(e, "ESP")),
    card: sum(entries, (e) => paidPart(e, "CB")),
    online: sum(entries, (e) => paidPart(e, "LIGNE")),
    expensesTotal: sum(expenses, (e) => e.amount),
    acomptesTotal: sum(acomptes, (e) => e.amount),
  };

  const days = [];
  for (let i = 0; i < 7; i++) {
    const dStart = start + i * 86400000;
    const dEnd = dStart + 86400000;
    const dE = entries.filter((e) => e.time >= dStart && e.time < dEnd);
    const dP = products.filter((e) => e.time >= dStart && e.time < dEnd);
    const dPTotal = sum(dP, (e) => e.amount);
    days.push({
      date: new Date(dStart),
      customers: dE.length,
      cash: sum(dE, (e) => paidPart(e, "ESP")),
      card: sum(dE, (e) => paidPart(e, "CB")),
      products: dPTotal,
      total: sum(dE, (e) => e.amount) + dPTotal,
    });
  }

  const SPLIT = 0.5; // 50% barber / 50% house on haircuts; products are 100% house
  const reportBarbers = barbersForRange(start, end);
  const barbers = {};
  for (const b of reportBarbers) {
    const bE = entries.filter((e) => e.barber === b);
    const bA = acomptes.filter((e) => e.barber === b);
    const bP = products.filter((e) => e.barber === b);
    const haircutGrossB = sum(bE, (e) => e.amount);
    const productsB = sum(bP, (e) => e.amount);
    const acompteTotal = sum(bA, (e) => e.amount);
    const shareGross = haircutGrossB * SPLIT; // products excluded from barber's share
    barbers[b] = {
      customers: bE.length,
      haircutGross: haircutGrossB,
      products: productsB,
      productCount: bP.length,
      cash: sum(bE, (e) => paidPart(e, "ESP")),
      card: sum(bE, (e) => paidPart(e, "CB")),
      online: sum(bE, (e) => paidPart(e, "LIGNE")),
      coupons: bE.filter((e) => e.coupon).length,
      rdvs: bE.filter((e) => e.rdv).length,
      acomptes: acompteTotal,
      shareGross,
      shareNet: shareGross - acompteTotal,
    };
  }

  // House: 50% of haircuts + 100% of products, minus expenses
  const houseHaircutShare = totals.haircutGross * (1 - SPLIT);
  const houseProducts = totals.productsTotal;
  const houseGross = houseHaircutShare + houseProducts;
  const houseNet = houseGross - totals.expensesTotal;

  return {
    startD: new Date(start),
    endD: new Date(end - 1),
    totals,
    days,
    barbers,
    barberNames: reportBarbers,
    houseHaircutShare,
    houseProducts,
    houseGross,
    houseNet,
    split: SPLIT,
  };
}

function buildMonthlyReport() {
  const range = getCurrentMonthRange();
  const { start, end } = range;
  const entries = state.data.entries.filter((e) => e.time >= start && e.time < end);
  const expenses = state.data.expenses.filter((e) => e.time >= start && e.time < end);
  const acomptes = state.data.acomptes.filter((e) => e.time >= start && e.time < end);
  const products = state.data.products.filter((e) => e.time >= start && e.time < end);

  const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);
  const cash = (arr) => arr.filter((e) => e.method === "ESP");
  const card = (arr) => arr.filter((e) => e.method === "CB");
  const online = (arr) => arr.filter((e) => e.method === "LIGNE");

  const haircutGross = sum(entries, (e) => e.amount);
  const productsTotal = sum(products, (e) => e.amount);
  const totals = {
    customers: entries.length,
    haircutGross,
    productsTotal,
    productsCount: products.length,
    gross: haircutGross + productsTotal,
    cash: sum(entries, (e) => paidPart(e, "ESP")),
    card: sum(entries, (e) => paidPart(e, "CB")),
    online: sum(entries, (e) => paidPart(e, "LIGNE")),
    expensesTotal: sum(expenses, (e) => e.amount),
    acomptesTotal: sum(acomptes, (e) => e.amount),
  };

  // Per-week rollup: iterate calendar weeks (Mon–Sun) touching this month,
  // clipping each window to the month range so partial weeks report only
  // the days that actually belong to this month.
  const weeks = [];
  let cursor = startOfWeek(new Date(start)).getTime();
  while (cursor < end) {
    const wEnd = cursor + 7 * 86400000;
    const winStart = Math.max(cursor, start);
    const winEnd = Math.min(wEnd, end);
    const wE = entries.filter((e) => e.time >= winStart && e.time < winEnd);
    const wP = products.filter((e) => e.time >= winStart && e.time < winEnd);
    const wCash = sum(wE, (e) => paidPart(e, "ESP"));
    const wCard = sum(wE, (e) => paidPart(e, "CB"));
    const wProd = sum(wP, (e) => e.amount);
    weeks.push({
      startD: new Date(winStart),
      endD: new Date(winEnd - 1),
      customers: wE.length,
      cash: wCash,
      card: wCard,
      products: wProd,
      online: sum(wE, (e) => paidPart(e, "LIGNE")),
      total: sum(wE, (e) => e.amount) + wProd,
    });
    cursor = wEnd;
  }

  const SPLIT = 0.5;
  const monthBarbers = barbersForRange(start, end);
  const barbers = {};
  for (const b of monthBarbers) {
    const bE = entries.filter((e) => e.barber === b);
    const bA = acomptes.filter((e) => e.barber === b);
    const bP = products.filter((e) => e.barber === b);
    const haircutGrossB = sum(bE, (e) => e.amount);
    const productsB = sum(bP, (e) => e.amount);
    const acompteTotal = sum(bA, (e) => e.amount);
    const shareGross = haircutGrossB * SPLIT;
    barbers[b] = {
      customers: bE.length,
      haircutGross: haircutGrossB,
      products: productsB,
      productCount: bP.length,
      cash: sum(bE, (e) => paidPart(e, "ESP")),
      card: sum(bE, (e) => paidPart(e, "CB")),
      online: sum(bE, (e) => paidPart(e, "LIGNE")),
      coupons: bE.filter((e) => e.coupon).length,
      rdvs: bE.filter((e) => e.rdv).length,
      acomptes: acompteTotal,
      shareGross,
      shareNet: shareGross - acompteTotal,
    };
  }

  const houseHaircutShare = totals.haircutGross * (1 - SPLIT);
  const houseProducts = totals.productsTotal;
  const houseGross = houseHaircutShare + houseProducts;
  const houseNet = houseGross - totals.expensesTotal;

  return {
    startD: new Date(start),
    endD: new Date(end - 1),
    monthLabel: range.label,
    totals,
    weeks,
    barbers,
    barberNames: monthBarbers,
    houseHaircutShare,
    houseProducts,
    houseGross,
    houseNet,
    split: SPLIT,
  };
}

function generateMonthlyPDF() {
  if (!window.jspdf || !window.jspdf.jsPDF) {
    showToast("PDF library not loaded — connect to internet and refresh");
    return;
  }
  const r = buildMonthlyReport();
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const W = 210;
  const M = 15;
  const money = (n) => `${(Math.round(n * 100) / 100).toFixed(2)} €`;
  let y = M + 5;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(20);
  doc.text("LX Barbershop — Monthly Report", M, y);
  y += 8;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(12);
  doc.text(r.monthLabel, M, y);
  y += 6;
  doc.setFontSize(10);
  doc.setTextColor(120);
  doc.text(
    `${r.startD.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" })}  →  ${r.endD.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" })}`,
    M,
    y
  );
  doc.setTextColor(0);
  y += 10;

  // SUMMARY
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text("Summary", M, y);
  y += 7;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(11);
  const sumRows = [
    ["Total customers (haircuts)", `${r.totals.customers}`],
    ["Haircut revenue", money(r.totals.haircutGross)],
    ["    Cash (ESP)", money(r.totals.cash)],
    ["    Card (CB)", money(r.totals.card)],
    ...(r.totals.online ? [["    Paid online (Planity / website)", money(r.totals.online)]] : []),
    ["Products sold", `${r.totals.productsCount}  (${money(r.totals.productsTotal)})`],
    ["Gross revenue (haircuts + products)", money(r.totals.gross)],
    ["Acomptes (advances to barbers)", `- ${money(r.totals.acomptesTotal)}`],
    ["Expenses (Dépenses)", `- ${money(r.totals.expensesTotal)}`],
    ["Net revenue", money(r.totals.gross - r.totals.expensesTotal)],
  ];
  for (const [k, v] of sumRows) {
    doc.text(k, M, y);
    doc.text(v, W - M, y, { align: "right" });
    y += 6;
  }
  y += 4;

  // PER WEEK
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text("Per week", M, y);
  y += 7;
  doc.setFontSize(10);
  const cols = { wk: M, cust: M + 60, cash: M + 92, card: M + 125, prod: M + 155, total: M + 175 };
  doc.text("Week", cols.wk, y);
  doc.text("Cust.", cols.cust, y);
  doc.text("Cash", cols.cash, y);
  doc.text("Card", cols.card, y);
  doc.text("Prod.", cols.prod, y);
  doc.text("Total", cols.total, y);
  y += 1.5;
  doc.line(M, y, W - M, y);
  y += 4.5;
  doc.setFont("helvetica", "normal");
  for (const w of r.weeks) {
    const label = `${w.startD.toLocaleDateString(undefined, { day: "2-digit", month: "short" })} – ${w.endD.toLocaleDateString(undefined, { day: "2-digit", month: "short" })}`;
    doc.text(label, cols.wk, y);
    doc.text(`${w.customers}`, cols.cust, y);
    doc.text(money(w.cash), cols.cash, y);
    doc.text(money(w.card), cols.card, y);
    doc.text(money(w.products), cols.prod, y);
    doc.text(money(w.total), cols.total, y);
    y += 6;
  }
  y += 4;

  if (y > 220) { doc.addPage(); y = M; }

  // PER BARBER
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text("Per barber", M, y);
  y += 7;
  doc.setFontSize(11);
  for (const b of r.barberNames) {
    const s = r.barbers[b];
    doc.setFont("helvetica", "bold");
    doc.text(b, M, y);
    y += 6;
    doc.setFont("helvetica", "normal");
    const rows = [
      ["Customers", `${s.customers}`],
      ["Haircut revenue (their share base)", money(s.haircutGross)],
      ["    Cash", money(s.cash)],
      ["    Card", money(s.card)],
      ...(s.online ? [["    Paid online", money(s.online)]] : []),
      ["Products sold (100% to house)", `${s.productCount}  (${money(s.products)})`],
      ["Coupons (−20%) used", `${s.coupons}`],
      ["RDV (−10%) used", `${s.rdvs}`],
      ["Acomptes taken during the month", `- ${money(s.acomptes)}`],
    ];
    for (const [k, v] of rows) {
      doc.text(k, M + 5, y);
      doc.text(v, W - M, y, { align: "right" });
      y += 5.5;
    }
    y += 3;
    if (y > 250) { doc.addPage(); y = M; }
  }

  if (y > 220) { doc.addPage(); y = M; }

  // MONTH SPLIT
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text(
    `Month payout — ${Math.round(r.split * 100)}% / ${Math.round((1 - r.split) * 100)}% on haircuts, products 100% house`,
    M,
    y
  );
  y += 7;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(11);
  for (const b of r.barberNames) {
    const s = r.barbers[b];
    doc.text(`${b} share (${Math.round(r.split * 100)}% of ${money(s.haircutGross)} haircuts):`, M, y);
    doc.text(money(s.shareGross), W - M, y, { align: "right" });
    y += 5.5;
    doc.text(`    Less acomptes already taken:`, M, y);
    doc.text(`- ${money(s.acomptes)}`, W - M, y, { align: "right" });
    y += 5.5;
    doc.setFont("helvetica", "bold");
    doc.text(`    End-of-month payout to ${b}:`, M, y);
    doc.text(money(s.shareNet), W - M, y, { align: "right" });
    doc.setFont("helvetica", "normal");
    y += 7;
  }
  doc.line(M, y, W - M, y);
  y += 6;
  doc.setFont("helvetica", "bold");
  doc.text("House income:", M, y);
  y += 6;
  doc.setFont("helvetica", "normal");
  doc.text(`    ${Math.round((1 - r.split) * 100)}% of haircuts:`, M, y);
  doc.text(money(r.houseHaircutShare), W - M, y, { align: "right" });
  y += 5.5;
  doc.text("    Products (100% to house):", M, y);
  doc.text(money(r.houseProducts), W - M, y, { align: "right" });
  y += 5.5;
  doc.text("    House gross subtotal:", M, y);
  doc.text(money(r.houseGross), W - M, y, { align: "right" });
  y += 6;
  doc.text("Expenses (house absorbs):", M, y);
  doc.text(`- ${money(r.totals.expensesTotal)}`, W - M, y, { align: "right" });
  y += 6;
  doc.setFont("helvetica", "bold");
  doc.text("House net (yours):", M, y);
  doc.text(money(r.houseNet), W - M, y, { align: "right" });
  y += 12;

  doc.setFontSize(9);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(120);
  doc.text(
    `Generated ${new Date().toLocaleString()} · LX Barbershop App`,
    M,
    287
  );

  const fname = `Barbershop-Month-${r.startD.toISOString().slice(0, 7)}.pdf`;
  doc.save(fname);
  showToast("PDF saved: " + fname);
}

function generateWeeklyPDF() {
  if (!window.jspdf || !window.jspdf.jsPDF) {
    showToast("PDF library not loaded — connect to internet and refresh");
    return;
  }
  const r = buildWeeklyReport();
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const W = 210;
  const M = 15;
  const money = (n) => `${(Math.round(n * 100) / 100).toFixed(2)} €`;
  let y = M + 5;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(20);
  doc.text("Barbershop — Weekly Report", M, y);
  y += 8;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(11);
  const range = `${r.startD.toLocaleDateString(undefined, {
    day: "2-digit", month: "short", year: "numeric",
  })}  —  ${r.endD.toLocaleDateString(undefined, {
    day: "2-digit", month: "short", year: "numeric",
  })}`;
  doc.text(range, M, y);
  y += 10;

  // SUMMARY
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text("Summary", M, y);
  y += 7;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(11);
  const sumRows = [
    ["Total customers (haircuts)", `${r.totals.customers}`],
    ["Haircut revenue", money(r.totals.haircutGross)],
    ["    Cash (ESP)", money(r.totals.cash)],
    ["    Card (CB)", money(r.totals.card)],
    ...(r.totals.online ? [["    Paid online (Planity / website)", money(r.totals.online)]] : []),
    ["Products sold", `${r.totals.productsCount}  (${money(r.totals.productsTotal)})`],
    ["Gross revenue (haircuts + products)", money(r.totals.gross)],
    ["Expenses (Dépenses)", `- ${money(r.totals.expensesTotal)}`],
    ["Net revenue", money(r.totals.gross - r.totals.expensesTotal)],
  ];
  for (const [k, v] of sumRows) {
    doc.text(k, M, y);
    doc.text(v, W - M, y, { align: "right" });
    y += 6;
  }
  y += 4;

  // PER DAY
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text("Per day", M, y);
  y += 7;
  doc.setFontSize(10);
  const cols = { day: M, cust: M + 60, cash: M + 95, card: M + 130, total: M + 165 };
  doc.text("Day", cols.day, y);
  doc.text("Customers", cols.cust, y);
  doc.text("Cash", cols.cash, y);
  doc.text("Card", cols.card, y);
  doc.text("Total", cols.total, y);
  y += 1.5;
  doc.line(M, y, W - M, y);
  y += 4.5;
  doc.setFont("helvetica", "normal");
  for (const d of r.days) {
    const lbl = d.date.toLocaleDateString(undefined, {
      weekday: "short", day: "2-digit", month: "short",
    });
    doc.text(lbl, cols.day, y);
    doc.text(`${d.customers}`, cols.cust, y);
    doc.text(money(d.cash), cols.cash, y);
    doc.text(money(d.card), cols.card, y);
    doc.text(money(d.total), cols.total, y);
    y += 6;
  }
  y += 4;

  if (y > 230) { doc.addPage(); y = M; }

  // PER BARBER
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text("Per barber", M, y);
  y += 7;
  doc.setFontSize(11);
  for (const b of r.barberNames) {
    const s = r.barbers[b];
    doc.setFont("helvetica", "bold");
    doc.text(b, M, y);
    y += 6;
    doc.setFont("helvetica", "normal");
    const rows = [
      ["Customers", `${s.customers}`],
      ["Haircut revenue (their share base)", money(s.haircutGross)],
      ["    Cash", money(s.cash)],
      ["    Card", money(s.card)],
      ...(s.online ? [["    Paid online", money(s.online)]] : []),
      ["Products sold (100% to house)", `${s.productCount}  (${money(s.products)})`],
      ["Coupons (−20%) used", `${s.coupons}`],
      ["RDV (−10%) used", `${s.rdvs}`],
      ["Acomptes (advances) taken", `- ${money(s.acomptes)}`],
    ];
    for (const [k, v] of rows) {
      doc.text(k, M + 5, y);
      doc.text(v, W - M, y, { align: "right" });
      y += 5.5;
    }
    y += 3;
  }

  if (y > 230) { doc.addPage(); y = M; }

  // SPLIT
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text(
    `Split: ${Math.round(r.split * 100)}% / ${Math.round((1 - r.split) * 100)}% on haircuts, products 100% house`,
    M,
    y
  );
  y += 7;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(11);
  for (const b of r.barberNames) {
    const s = r.barbers[b];
    doc.text(`${b} share (${Math.round(r.split * 100)}% of ${money(s.haircutGross)} haircuts):`, M, y);
    doc.text(money(s.shareGross), W - M, y, { align: "right" });
    y += 5.5;
    doc.text(`    Less Acomptes taken:`, M, y);
    doc.text(`- ${money(s.acomptes)}`, W - M, y, { align: "right" });
    y += 5.5;
    doc.setFont("helvetica", "bold");
    doc.text(`    End-of-week payout to ${b}:`, M, y);
    doc.text(money(s.shareNet), W - M, y, { align: "right" });
    doc.setFont("helvetica", "normal");
    y += 7;
  }
  doc.line(M, y, W - M, y);
  y += 6;
  doc.setFont("helvetica", "bold");
  doc.text("House income:", M, y);
  y += 6;
  doc.setFont("helvetica", "normal");
  doc.text(`    ${Math.round((1 - r.split) * 100)}% of haircuts:`, M, y);
  doc.text(money(r.houseHaircutShare), W - M, y, { align: "right" });
  y += 5.5;
  doc.text("    Products (100% to house):", M, y);
  doc.text(money(r.houseProducts), W - M, y, { align: "right" });
  y += 5.5;
  doc.text("    House gross subtotal:", M, y);
  doc.text(money(r.houseGross), W - M, y, { align: "right" });
  y += 6;
  doc.text("Expenses (house absorbs):", M, y);
  doc.text(`- ${money(r.totals.expensesTotal)}`, W - M, y, { align: "right" });
  y += 6;
  doc.setFont("helvetica", "bold");
  doc.text("House net (yours):", M, y);
  doc.text(money(r.houseNet), W - M, y, { align: "right" });
  y += 12;

  doc.setFontSize(9);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(120);
  doc.text(
    `Generated ${new Date().toLocaleString()} · Barbershop App`,
    M,
    287
  );

  const fname = `Barbershop-Week-${r.startD.toISOString().slice(0, 10)}.pdf`;
  doc.save(fname);
  showToast("PDF saved: " + fname);
}

// Bottom navigation: [tab id, label, icon]. Icons are simple stroked SVGs.
const TABS = [
  ["register", "Register", "scissors"],
  ["rdv", "RDV", "calendar"],
  ["caisse", "Caisse", "wallet"],
  ["stats", "Stats", "bars"],
  ["analytics", "Analytics", "trend"],
];
const TAB_ICONS = {
  scissors: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="3"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  wallet: '<rect x="2" y="6" width="20" height="13" rx="3"/><circle cx="12" cy="12.5" r="2.5"/><path d="M6 12.5h.01M18 12.5h.01"/>',
  bars: '<path d="M18 20V10M12 20V4M6 20v-6"/>',
  trend: '<path d="m22 7-8.5 8.5-5-5L2 17"/><path d="M16 7h6v6"/>',
};
function tabIcon(name) {
  return `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TAB_ICONS[name]}</svg>`;
}

function render() {
  const root = document.getElementById("app");
  let html = `<header>
    <h1><span class="logo-mark">LX</span><span class="brand">Barbershop</span></h1>
    <button id="sync-badge" class="sync-badge ${state.sync}" data-action="sync">${
    state.sync === "syncing"
      ? "Syncing…"
      : state.sync === "quota"
      ? "DB quota reached"
      : state.sync === "offline"
      ? "Offline – will retry"
      : "Synced"
  }</button>
  </header>`;

  html += `<nav class="tabs">${TABS.map(
    ([id, label, icon]) =>
      `<button class="tab ${state.tab === id ? "active" : ""}" data-tab="${id}">${tabIcon(icon)}<span>${label}</span></button>`
  ).join("")}</nav>`;

  if (state.tab === "register") html += renderRegister();
  else if (state.tab === "rdv") html += renderRDV();
  else if (state.tab === "caisse") html += renderCaisse();
  else if (state.tab === "stats") html += renderStats();
  else if (state.tab === "analytics") html += renderAnalytics();

  root.innerHTML = html;
  attachHandlers();
}

function barberButtons(action) {
  return `<div class="barbers">${BARBERS.map(
    (b) => `<button class="barber-box ${barberColorClass(b)}" data-action="${action}" data-barber="${b}">${b}</button>`
  ).join("")}</div>`;
}

function renderRegister() {
  if (state.view === "home") {
    return `<div class="screen">
      <h2>Who served the customer?</h2>
      ${barberButtons("select-barber")}
      <div class="secondary-actions">
        <button class="depense-btn" data-action="start-expense">Dépense</button>
        <button class="acompte-btn" data-action="start-acompte">Acompte</button>
        <button class="product-btn" data-action="start-product">Product</button>
      </div>
    </div>`;
  }

  if (state.view === "rdv-who" && state.rdvPay) {
    const r = state.rdvPay;
    return `<div class="screen">
      <button class="back-btn" data-action="rdv-who-back">&larr; RDV</button>
      <div class="who-ask">
        <div class="who-q">Qui a coiffé <b>${esc(r.name || "ce client")}</b> ?</div>
        <div class="who-sub">Réservé avec ${esc(r.barber)}${r.price !== "" ? ` · ${Number(r.price).toFixed(2)}€` : ""} — touchez le barbier qui l'a vraiment fait${
          Number(r.prepaid) > 0 && (r.price === "" || Math.round(Number(r.price)) - Number(r.prepaid) < 1) ? " (déjà tout payé en ligne : c'est enregistré tout de suite)" : ""
        }</div>
      </div>
      <div class="barbers">${BARBERS.map(
        (b) => `<button class="barber-box ${barberColorClass(b)}${b === r.barber ? " booked" : ""}" data-action="rdv-who" data-barber="${b}">${b}${b === r.barber ? `<span class="label">réservé</span>` : ""}</button>`
      ).join("")}</div>
    </div>`;
  }

  if (state.view === "product-barber") {
    return `<div class="screen">
      <button class="back-btn" data-action="back-home">&larr; Back</button>
      <h2>Product sold — by who?</h2>
      ${barberButtons("select-product-barber")}
    </div>`;
  }

  if (state.view === "product-amount") {
    const display = state.amount ? state.amount : "0";
    const empty = state.amount ? "" : "empty";
    const editing = state.editingId ? " (editing)" : "";
    const curDate = state.entryDate || todayISO();
    const backDated = curDate !== todayISO();
    return `<div class="screen">
      <button class="back-btn" data-action="back-home">&larr; ${state.editingId ? "Cancel" : "Back"}</button>
      <h2>${state.selectedBarber} — Product amount?${editing}</h2>
      ${state.editingId ? "" : `<div class="date-row ${backDated ? "backdated" : ""}">
        <label for="entry-date-input">Date</label>
        <input id="entry-date-input" class="date-input" type="date" value="${curDate}" max="${todayISO()}" min="${isoDaysAgo(60)}">
      </div>`}
      <div class="amount-display ${empty}">${display}<span class="currency">€</span></div>
      <div class="keypad">
        ${[1,2,3,4,5,6,7,8,9].map(n => `<button class="key" data-action="key" data-key="${n}">${n}</button>`).join("")}
        <button class="key del" data-action="key" data-key="del">⌫</button>
        <button class="key" data-action="key" data-key="0">0</button>
        <button class="key ok" data-action="confirm-product">OK</button>
      </div>
    </div>`;
  }

  if (state.view === "product-payment") {
    const editing = state.editingId ? " (editing)" : "";
    return `<div class="screen">
      <button class="back-btn" data-action="back-product-amount">&larr; Back</button>
      <h2>${state.selectedBarber} — Product ${parseInt(state.amount, 10)}€ — Payment?${editing}</h2>
      <div class="payment">
        <button class="pay-box esp" data-action="pay-product" data-method="ESP">
          ESP<span class="label">Cash</span>
        </button>
        <button class="pay-box cb" data-action="pay-product" data-method="CB">
          CB<span class="label">Card</span>
        </button>
      </div>
    </div>`;
  }

  if (state.view === "acompte-barber") {
    return `<div class="screen">
      <button class="back-btn" data-action="back-home">&larr; Back</button>
      <h2>Acompte — Who's taking it?</h2>
      ${barberButtons("select-acompte-barber")}
    </div>`;
  }

  if (state.view === "acompte-amount") {
    const display = state.amount ? state.amount : "0";
    const empty = state.amount ? "" : "empty";
    const editing = state.editingId ? " (editing)" : "";
    const curDate = state.entryDate || todayISO();
    const backDated = curDate !== todayISO();
    return `<div class="screen">
      <button class="back-btn" data-action="back-home">&larr; ${state.editingId ? "Cancel" : "Back"}</button>
      <h2>${state.selectedBarber} — Acompte amount?${editing}</h2>
      ${state.editingId ? "" : `<div class="date-row ${backDated ? "backdated" : ""}">
        <label for="entry-date-input">Date</label>
        <input id="entry-date-input" class="date-input" type="date" value="${curDate}" max="${todayISO()}" min="${isoDaysAgo(60)}">
      </div>`}
      <div class="amount-display ${empty}">${display}<span class="currency">€</span></div>
      <div class="keypad">
        ${[1,2,3,4,5,6,7,8,9].map(n => `<button class="key" data-action="key" data-key="${n}">${n}</button>`).join("")}
        <button class="key del" data-action="key" data-key="del">⌫</button>
        <button class="key" data-action="key" data-key="0">0</button>
        <button class="key ok" data-action="confirm-acompte">OK</button>
      </div>
    </div>`;
  }

  if (state.view === "expense-amount") {
    const display = state.amount ? state.amount : "0";
    const empty = state.amount ? "" : "empty";
    const editing = state.editingId ? " (editing)" : "";
    const curDate = state.entryDate || todayISO();
    const backDated = curDate !== todayISO();
    return `<div class="screen">
      <button class="back-btn" data-action="back-home">&larr; ${state.editingId ? "Cancel" : "Back"}</button>
      <h2>Dépense — Amount?${editing}</h2>
      ${state.editingId ? "" : `<div class="date-row ${backDated ? "backdated" : ""}">
        <label for="entry-date-input">Date</label>
        <input id="entry-date-input" class="date-input" type="date" value="${curDate}" max="${todayISO()}" min="${isoDaysAgo(60)}">
      </div>`}
      <div class="amount-display ${empty}">${display}<span class="currency">€</span></div>
      <div class="keypad">
        ${[1,2,3,4,5,6,7,8,9].map(n => `<button class="key" data-action="key" data-key="${n}">${n}</button>`).join("")}
        <button class="key del" data-action="key" data-key="del">⌫</button>
        <button class="key" data-action="key" data-key="0">0</button>
        <button class="key ok" data-action="confirm-expense">OK</button>
      </div>
    </div>`;
  }

  if (state.view === "amount") {
    const empty = state.amount ? "" : "empty";
    const editing = state.editingId ? " (editing)" : "";
    const isEdit = !!state.editingId;
    const raw = parseInt(state.amount || "0", 10);
    const mult = state.coupon ? 0.8 : state.rdv ? 0.9 : 1;
    const hasDiscount = state.coupon || state.rdv;
    const finalAmt = !isEdit && hasDiscount ? Math.round(raw * mult) : raw;
    const amountInner =
      !isEdit && hasDiscount && raw > 0
        ? `<span class="struck">${raw}</span> ${finalAmt}<span class="currency">€</span>`
        : `${state.amount ? state.amount : "0"}<span class="currency">€</span>`;
    const curDate = state.entryDate || todayISO();
    const backDated = curDate !== todayISO();
    return `<div class="screen">
      <button class="back-btn" data-action="back-home">&larr; ${state.editingId ? "Cancel" : "Back"}</button>
      <h2>${state.selectedBarber} — Amount?${editing}</h2>
      ${isEdit ? "" : `<div class="date-row ${backDated ? "backdated" : ""}">
        <label for="entry-date-input">Date</label>
        <input id="entry-date-input" class="date-input" type="date" value="${curDate}" max="${todayISO()}" min="${isoDaysAgo(60)}">
      </div>`}
      <div class="amount-display ${empty}">${amountInner}</div>
      <div class="discount-row">
        <button class="coupon-btn ${state.coupon ? "on" : ""}" data-action="toggle-coupon">
          ${state.coupon ? "✓ Coupon −20%" : "Coupon −20%"}
        </button>
        <button class="rdv-btn ${state.rdv ? "on" : ""}" data-action="toggle-rdv">
          ${state.rdv ? "✓ RDV −10%" : "RDV −10%"}
        </button>
      </div>
      <div class="keypad">
        ${[1,2,3,4,5,6,7,8,9].map(n => `<button class="key" data-action="key" data-key="${n}">${n}</button>`).join("")}
        <button class="key del" data-action="key" data-key="del">⌫</button>
        <button class="key" data-action="key" data-key="0">0</button>
        <button class="key ok" data-action="confirm-amount">OK</button>
      </div>
    </div>`;
  }

  if (state.view === "payment") {
    const editing = state.editingId ? " (editing)" : "";
    const isEdit = !!state.editingId;
    const raw = parseInt(state.amount || "0", 10);
    const mult = state.coupon ? 0.8 : state.rdv ? 0.9 : 1;
    const hasDiscount = state.coupon || state.rdv;
    const finalAmt = !isEdit && hasDiscount ? Math.round(raw * mult) : raw;
    const couponNote = state.coupon ? ` (coupon −20%)` : state.rdv ? ` (RDV −10%)` : "";
    const pre = !isEdit && state.rdvPay ? Number(state.rdvPay.prepaid) || 0 : 0;
    const prepaidNote = !pre
      ? ""
      : finalAmt - pre < 1 // register amounts are whole euros (35,99 → 36)
        ? `<div class="prepaid-note full">✅ Déjà tout payé en ligne (${pre.toFixed(2)}€) · touchez <b>EN LIGNE</b></div>`
        : `<div class="prepaid-note">Prix ${finalAmt}€ · <b>${euros(pre)} déjà payés en ligne</b> (comptés automatiquement)</div>`;
    // Part-paid online: the counter only takes what's left, never EN LIGNE.
    const partial = pre > 0 && finalAmt - pre >= 1;
    return `<div class="screen">
      <button class="back-btn" data-action="back-amount">&larr; Back</button>
      <h2>${partial
        ? `${state.selectedBarber} — reste ${euros(finalAmt - pre)} à payer`
        : `${state.selectedBarber} — ${finalAmt}€${couponNote} — Payment?${editing}`}</h2>
      ${prepaidNote}
      <div class="payment">
        <button class="pay-box esp" data-action="pay" data-method="ESP">
          ESP<span class="label">Cash</span>
        </button>
        <button class="pay-box cb" data-action="pay" data-method="CB">
          CB<span class="label">Card</span>
        </button>
        ${partial ? "" : `<button class="pay-box ligne" data-action="pay" data-method="LIGNE">
          EN LIGNE<span class="label">Already paid on Planity / website</span>
        </button>`}
      </div>
    </div>`;
  }
  return "";
}

// ── RDV (online bookings) ──────────────────────────────────────────────────
// No-show fee charged on the card saved at booking: half the price.
function noShowFee(b) {
  return Math.round(Number(b.price) * 100 * 0.5) / 100;
}
// True once the appointment time has passed (the "Absent" button only shows then).
function rdvStarted(b) {
  const [y, m, d] = String(b.slot_date).slice(0, 10).split("-").map(Number);
  const start = new Date(y, m - 1, d, 0, Number(b.slot_min) || 0).getTime();
  return Date.now() >= start;
}
function rdvDateISO() {
  const d = new Date();
  d.setDate(d.getDate() + state.rdvTab.dayOffset);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function rdvDayLabel() {
  const off = state.rdvTab.dayOffset;
  if (off === 0) return "Today";
  if (off === 1) return "Tomorrow";
  if (off === -1) return "Yesterday";
  const d = new Date();
  d.setDate(d.getDate() + off);
  return d.toLocaleDateString(undefined, { weekday: "short", day: "2-digit", month: "short" });
}

function slotHHMM(min) {
  return String(Math.floor(min / 60)).padStart(2, "0") + ":" + String(min % 60).padStart(2, "0");
}

async function loadRDV(force) {
  const date = rdvDateISO();
  const t = state.rdvTab;
  if (!t.key) return;
  if (!force && t.loadedFor === date) return;
  t.loading = true;
  t.error = "";
  render();
  try {
    const res = await fetch(
      `${WORKER_URL}/api/bookings?from=${date}&to=${date}&key=${encodeURIComponent(t.key)}`
    );
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || "Erreur " + res.status);
    t.bookings = j.bookings || [];
    t.blocked = j.blocked || [];
    t.loadedFor = date;
  } catch (err) {
    t.error = String(err.message || err);
    t.bookings = [];
    t.blocked = [];
    t.loadedFor = null;
  } finally {
    t.loading = false;
    render();
  }
}

// ── Push notifications ─────────────────────────────────────────────────────
function pushSupported() {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

async function refreshPushState() {
  const t = state.rdvTab;
  if (!pushSupported()) {
    t.push = "unsupported";
    return;
  }
  if (Notification.permission === "denied") {
    t.push = "denied";
    return;
  }
  try {
    // serviceWorker.ready never settles when registration failed, so cap it
    // rather than leaving the row stuck on "Un instant…".
    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000)),
    ]);
    const sub = await reg.pushManager.getSubscription();
    t.push = sub ? "on" : "off";
  } catch (e) {
    t.push = "off";
  }
}

async function enablePush() {
  const t = state.rdvTab;
  t.pushBusy = true;
  t.error = "";
  render();
  try {
    if (!pushSupported()) throw new Error("Ce navigateur ne gère pas les notifications.");

    const info = await (await fetch(`${WORKER_URL}/api/push/key`)).json();
    if (!info.enabled || !info.publicKey) {
      throw new Error("Les notifications ne sont pas encore configurées sur le serveur.");
    }

    const perm = await Notification.requestPermission();
    if (perm !== "granted") {
      throw new Error(
        "Notifications refusées. Autorisez-les dans les réglages du téléphone, puis réessayez."
      );
    }

    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64urlToUint8(info.publicKey),
      });
    }

    // The service worker needs the code to look up who booked.
    shareAdminKeyWithSW(t.key);

    const res = await fetch(`${WORKER_URL}/api/push/subscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key: t.key,
        subscription: sub.toJSON(),
        label: navigator.platform || "appareil",
      }),
    });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || "Inscription impossible.");

    t.push = "on";
    showToast("Notifications activées");
  } catch (err) {
    t.error = String(err.message || err);
    await refreshPushState();
  } finally {
    t.pushBusy = false;
    render();
  }
}

async function disablePush() {
  const t = state.rdvTab;
  t.pushBusy = true;
  render();
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await fetch(`${WORKER_URL}/api/push/unsubscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: t.key, endpoint: sub.endpoint }),
      }).catch(() => {});
      await sub.unsubscribe();
    }
    t.push = "off";
    showToast("Notifications désactivées");
  } catch (err) {
    t.error = String(err.message || err);
  } finally {
    t.pushBusy = false;
    render();
  }
}

function b64urlToUint8(s) {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const b64 = (s + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

// ── Planity price list (Planity emails carry no price) ─────────────────────
async function planityPricesCall(prices) {
  const res = await fetch(`${WORKER_URL}/api/admin/planity-prices`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(prices ? { key: state.rdvTab.key, prices } : { key: state.rdvTab.key }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(j.error || "Erreur " + res.status);
  return j.prices || [];
}

// Copies what is typed in the editor back into state before a re-render.
function readPlanityPriceInputs() {
  const t = state.rdvTab;
  if (!t.prices) return;
  t.prices = t.prices.map((p, i) => ({
    name: (document.getElementById(`pp-name-${i}`) || {}).value ?? p.name,
    price: (document.getElementById(`pp-price-${i}`) || {}).value ?? p.price,
    duration: (document.getElementById(`pp-dur-${i}`) || {}).value ?? p.duration,
  }));
}

function renderPlanityPrices() {
  const t = state.rdvTab;
  if (!t.pricesOpen) {
    return `<button class="rdv-btn wide" data-action="pp-open">💶 Prix Planity</button>`;
  }
  let html = `<div class="rdv-section-title">Prix Planity</div>
    <p class="rdv-hint">Planity n'envoie pas le prix dans ses emails : l'app le retrouve ici grâce au nom de la prestation (majuscules, accents et emojis ignorés).</p>`;
  if (t.pricesBusy && !t.prices) return html + `<div class="rdv-empty">Chargement…</div>`;
  html += `<div class="pp-list">`;
  (t.prices || []).forEach((p, i) => {
    const price = p.price == null ? "" : String(p.price);
    const dur = p.duration == null ? "" : String(p.duration);
    html += `<div class="pp-row">
      <input id="pp-name-${i}" class="pp-name" type="text" maxlength="120" placeholder="Nom exact sur Planity" value="${esc(p.name)}">
      <input id="pp-price-${i}" class="pp-price" type="text" inputmode="decimal" placeholder="€" value="${esc(price)}">
      <input id="pp-dur-${i}" class="pp-dur" type="text" inputmode="numeric" placeholder="min" value="${esc(dur)}">
      <button class="rdv-btn" data-action="pp-del" data-i="${i}" aria-label="Supprimer">✕</button>
    </div>`;
  });
  html += `</div>
    <div class="rdv-blockrow">
      <button class="rdv-btn" data-action="pp-add">+ Ajouter</button>
      <button class="rdv-btn primary" data-action="pp-save" ${t.pricesBusy ? "disabled" : ""}>${t.pricesBusy ? "…" : "Enregistrer"}</button>
      <button class="rdv-btn" data-action="pp-close">Fermer</button>
    </div>`;
  return html;
}

// The online part of a booking is recorded in Stats as soon as Acompte /
// Tout payé is tapped: one sale with id "pp:<booking id>:<n>", EN LIGNE, for
// the booked barber. Encaisser then completes that same sale (who did it,
// full price, what was paid in the shop), so a client is never counted twice.
function prepaidEvent(bookingId) {
  const pfx = "pp:" + bookingId + ":";
  return state.events.find((e) => !e.deleted_at && String(e.id).startsWith(pfx));
}
function syncPrepaidEvent(b, v) {
  if (!b || b.cashed_at) return;
  const ev = prepaidEvent(b.id);
  if (!(v > 0)) {
    if (ev) localDelete(ev.id);
    return;
  }
  const price = Number(b.price);
  const amount = price > 0 && Math.round(price) - v < 1 ? Math.round(price) : Math.round(v);
  if (ev) {
    localUpdate(ev.id, { amount, method: "LIGNE", prepaid: null });
    return;
  }
  if (!BARBERS.includes(b.barber)) return; // unknown barber: recorded at Encaisser
  localInsert({
    id: "pp:" + b.id + ":" + Date.now().toString(36),
    type: "entry",
    barber: b.barber,
    amount,
    method: "LIGNE",
    ts: rdvStartMs(b),
    coupon: false,
    rdv: false,
  });
}
function rdvStartMs(b) {
  const [y, m, d] = String(b.slot_date).slice(0, 10).split("-").map(Number);
  return new Date(y, m - 1, d, 0, Number(b.slot_min) || 0).getTime();
}

// A sale made from an RDV card carries the booking id ("rdv:<id>:<n>"),
// so an encaissement tapped by mistake can be undone from the card.
function rdvSaleId(bookingId) {
  return "rdv:" + bookingId + ":" + Date.now().toString(36);
}
function rdvSaleEvent(bookingId) {
  const pfx = "rdv:" + bookingId + ":";
  return state.events.find((e) => !e.deleted_at && String(e.id).startsWith(pfx));
}

// "12€" or "11.50€": whole euros without decimals.
function euros(n) {
  const v = Math.round(Number(n) * 100) / 100;
  return (Number.isInteger(v) ? String(v) : v.toFixed(2)) + "€";
}

// Payment chips for a sale. Part-paid online shows both parts:
// "11€ ESP" + "11€ LIGNE", so the shop part is never read as the total.
function payChips(e) {
  const pre = Math.min(Number(e.prepaid) || 0, Number(e.amount) || 0);
  if (!pre || e.method === "LIGNE") return `<span class="pay ${e.method}">${e.method}</span>`;
  return `<span class="pay ${e.method}">${euros(e.amount - pre)} ${e.method}</span>` +
    `<span class="pay LIGNE">${euros(pre)} LIGNE</span>`;
}

// Tells the worker this booking was paid at the counter. If it fails (no
// network), the sale is still saved; the card just keeps its Encaisser button.
function markCashed(id) {
  if (!id) return;
  const t = state.rdvTab;
  const b = (t.bookings || []).find((x) => x.id === id);
  if (b) b.cashed_at = new Date().toISOString();
  rdvAdmin({ op: "cashed", id }).catch(() => { if (b) b.cashed_at = null; });
}

async function rdvAdmin(payload) {
  const res = await fetch(`${WORKER_URL}/api/admin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, key: state.rdvTab.key }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(j.error || "Erreur " + res.status);
  return j;
}

function renderPushRow() {
  const t = state.rdvTab;
  let inner;

  if (t.pushBusy) {
    inner = `<span class="rdv-push-state">Un instant…</span>`;
  } else if (t.push === "unsupported") {
    inner = `<span class="rdv-push-state">Ajoutez l'app à l'écran d'accueil pour recevoir les notifications.</span>`;
  } else if (t.push === "denied") {
    inner = `<span class="rdv-push-state">Notifications bloquées — autorisez-les dans les réglages du téléphone.</span>`;
  } else if (t.push === "on") {
    inner = `<span class="rdv-push-state on">✓ Activées sur ce téléphone</span>
      <button class="rdv-btn" data-action="rdv-push-test">Tester</button>
      <button class="rdv-btn" data-action="rdv-push-off">Désactiver</button>`;
  } else {
    inner = `<span class="rdv-push-state">Soyez prévenu dès qu'un client réserve.</span>
      <button class="rdv-btn primary" data-action="rdv-push-on">Activer</button>`;
  }

  return `<div class="rdv-section-title">Notifications</div>
    <div class="rdv-pushrow">${inner}</div>`;
}

// ── Email campaign ─────────────────────────────────────────────────────────
// Sends one email to every customer who booked online, through the Worker.
// The Worker excludes unsubscribed addresses, adds the unsubscribe link and
// remembers who already got this exact text, so pressing Envoyer again after
// an interruption only reaches the ones still missing.
function campaignSendLabel(p) {
  return p && p.remaining > 0
    ? `Envoyer à ${p.remaining} client${p.remaining > 1 ? "s" : ""}`
    : "Envoyer";
}

function campaignInfo(p) {
  if (!p) return "";
  const parts = [`${p.remaining} à contacter`];
  if (p.sent) parts.push(`${p.sent} déjà envoyé${p.sent > 1 ? "s" : ""}`);
  if (p.optedout) parts.push(`${p.optedout} désinscrit${p.optedout > 1 ? "s" : ""} exclu${p.optedout > 1 ? "s" : ""}`);
  let s = parts.join(" · ");
  if (!p.enabled) s += " — l'envoi d'emails n'est pas configuré sur le Worker.";
  return s;
}

function renderCampaign() {
  const c = state.campaign;
  const p = c.preview;
  const canSend = !c.busy && p && p.enabled && p.remaining > 0;
  return `<div class="rdv-section-title">Campagne email</div>
    <div class="camp-box">
      <p class="rdv-hint camp-hint">Envoyé une seule fois à chaque client ayant réservé en ligne.
        Les désinscrits sont exclus et chaque email contient un lien de désinscription.
        « Bonjour {prénom}, » est ajouté automatiquement.</p>
      <input id="camp-subject" class="rdv-key-input camp-field" maxlength="150"
        placeholder="Objet de l'email" value="${esc(c.subject)}">
      <textarea id="camp-message" class="rdv-key-input camp-field camp-text" maxlength="5000"
        rows="10" placeholder="Message">${esc(c.message)}</textarea>
      <div class="camp-row">
        <input id="camp-test-to" class="rdv-key-input" type="email" inputmode="email"
          placeholder="Votre email, pour un test" value="${esc(c.testTo || "")}">
        <button class="rdv-btn" data-action="camp-test" ${c.busy ? "disabled" : ""}>Test</button>
      </div>
      <div class="camp-row">
        <button class="rdv-btn" data-action="camp-preview" ${c.busy ? "disabled" : ""}>Vérifier</button>
        <button class="rdv-btn primary" id="camp-send-btn" data-action="camp-send"
          ${canSend ? "" : "disabled"}>${campaignSendLabel(p)}</button>
      </div>
      <div class="camp-info" id="camp-info">${esc(campaignInfo(p))}</div>
      ${c.progress ? `<div class="camp-progress">${esc(c.progress)}</div>` : ""}
      ${c.error ? `<div class="rdv-error">${esc(c.error)}</div>` : ""}
    </div>`;
}

// Text fields update state directly, without re-drawing the screen, so the
// keyboard stays open. Any edit makes a different campaign, so the counts
// shown for the old text are cleared until Vérifier is pressed again.
function attachCampaignInputs() {
  const bind = (id, field) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("input", () => {
      const c = state.campaign;
      c[field] = el.value;
      saveCampaignDraft();
      if (field === "testTo" || !c.preview) return;
      c.preview = null;
      const btn = document.getElementById("camp-send-btn");
      if (btn) {
        btn.disabled = true;
        btn.textContent = campaignSendLabel(null);
      }
      const info = document.getElementById("camp-info");
      if (info) info.textContent = "Texte modifié — appuyez sur Vérifier.";
    });
  };
  bind("camp-subject", "subject");
  bind("camp-message", "message");
  bind("camp-test-to", "testTo");
}

async function campaignApi(op, extra = {}) {
  const c = state.campaign;
  const res = await fetch(`${WORKER_URL}/api/admin/campaign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      op,
      key: state.rdvTab.key,
      subject: c.subject,
      message: c.message,
      ...extra,
    }),
  });
  let j = {};
  try {
    j = await res.json();
  } catch (e) {}
  if (!res.ok) throw new Error(j.error || "Erreur " + res.status);
  return j;
}

async function campaignPreview() {
  const c = state.campaign;
  c.busy = true;
  c.error = "";
  c.progress = "";
  render();
  try {
    c.preview = await campaignApi("preview");
  } catch (err) {
    c.error = String(err.message || err);
  } finally {
    c.busy = false;
    render();
  }
}

async function campaignTest() {
  const c = state.campaign;
  const to = String(c.testTo || "").trim();
  if (!to) {
    showToast("Indiquez votre email pour le test");
    return;
  }
  c.busy = true;
  c.error = "";
  render();
  try {
    await campaignApi("test", { to });
    showToast("Email de test envoyé à " + to);
  } catch (err) {
    c.error = String(err.message || err);
  } finally {
    c.busy = false;
    render();
  }
}

async function campaignSend() {
  const c = state.campaign;
  const p = c.preview;
  if (!p || !p.remaining) return;
  const ok = confirm(
    `Envoyer « ${c.subject} » à ${p.remaining} client${p.remaining > 1 ? "s" : ""} ?\n\n` +
      `Un email envoyé ne peut pas être rappelé.`
  );
  if (!ok) return;

  c.busy = true;
  c.error = "";
  const target = p.remaining;
  let done = 0;
  c.progress = `Envoi en cours… 0 / ${target}`;
  render();
  try {
    // The Worker sends one batch per call; keep calling until nobody is left.
    for (let guard = 0; guard < 200; guard++) {
      const j = await campaignApi("send");
      done += j.sentNow || 0;
      c.preview = j;
      c.progress = `Envoi en cours… ${done} / ${target}`;
      render();
      if (!j.sentNow || j.remaining === 0) break;
    }
    c.progress = `✓ Campagne envoyée à ${done} client${done > 1 ? "s" : ""}.`;
  } catch (err) {
    c.error = String(err.message || err);
    c.progress = done ? `${done} envoyé${done > 1 ? "s" : ""} avant l'interruption.` : "";
  } finally {
    c.busy = false;
    render();
  }
}

// "+ Ajouter un RDV": clients who book by phone or message. The booking
// blocks the time on the website like a Planity one.
function renderAddRdv() {
  const t = state.rdvTab;
  if (!t.addOpen) {
    return `<button class="rdv-btn wide add-rdv" data-action="ext-open">+ Ajouter un RDV (téléphone, message…)</button>`;
  }
  const list = t.prices || [];
  const dr = t.addDraft || {};
  const val = (k) => esc(dr[k] == null ? "" : dr[k]);
  const sel = (k, v) => (String(dr[k]) === String(v) ? " selected" : "");
  return `<div class="rdv-add">
    <div class="rdv-section-title">Nouveau RDV · ${esc(rdvDayLabel())} ${esc(rdvDateISO())}</div>
    <div class="rdv-add-grid">
      <label>Barbier<select id="ext-barber">${SITE_BARBERS.map((b) => `<option${sel("barber", b)}>${esc(b)}</option>`).join("")}</select></label>
      <label>Heure<input id="ext-time" type="time" step="300" value="${dr.time == null ? "10:00" : val("time")}"></label>
      <label class="span2">Prestation<select id="ext-service">
        ${list.map((p, i) => `<option value="${i}"${sel("service", i)}>${esc(p.name)}${p.price != null && p.price !== "" ? ` · ${Number(p.price).toFixed(2)}€` : ""}</option>`).join("")}
        <option value="other"${sel("service", "other")}>Autre…</option>
      </select></label>
      <label>Prix € <small>(vide = prix de la liste)</small><input id="ext-price" inputmode="decimal" placeholder="auto" value="${val("price")}"></label>
      <label>Durée min <small>(vide = auto)</small><input id="ext-duration" inputmode="numeric" placeholder="auto" value="${val("duration")}"></label>
      <label>Nom du client<input id="ext-name" autocomplete="off" value="${val("name")}"></label>
      <label>Téléphone<input id="ext-phone" inputmode="tel" autocomplete="off" value="${val("phone")}"></label>
    </div>
    ${t.addError ? `<div class="rdv-error">${esc(t.addError)}</div>` : ""}
    <div class="rdv-add-actions">
      <button class="rdv-btn" data-action="ext-close">Fermer</button>
      <button class="rdv-btn primary" data-action="ext-save" ${t.addBusy ? "disabled" : ""}>${t.addBusy ? "…" : "Ajouter et bloquer le créneau"}</button>
    </div>
  </div>`;
}

// Change the prestation and/or the price of a Planity or direct booking
// (the client changed his mind at the shop).
function renderEditRdv(b) {
  const t = state.rdvTab;
  const list = t.prices || [];
  const dr = t.editDraft || {};
  const svc = dr.service == null ? "keep" : String(dr.service);
  const price = dr.price != null ? dr.price : b.price != null && b.price !== "" ? Number(b.price).toFixed(2) : "";
  return `<div class="rdv-edit">
    <div class="rdv-add-grid">
      <label class="span2">Prestation<select id="edit-service">
        <option value="keep"${svc === "keep" ? " selected" : ""}>Garder : ${esc(SERVICE_LABELS[b.service] || b.service)}</option>
        ${list.map((p, i) => `<option value="${i}"${svc === String(i) ? " selected" : ""}>${esc(p.name)}${p.price != null && p.price !== "" ? ` · ${Number(p.price).toFixed(2)}€` : ""}</option>`).join("")}
      </select></label>
      <label class="span2">Prix €<input id="edit-price" inputmode="decimal" value="${esc(price)}"></label>
    </div>
    ${t.editError ? `<div class="rdv-error">${esc(t.editError)}</div>` : ""}
    <div class="rdv-add-actions">
      <button class="rdv-btn" data-action="ext-edit-close">Fermer</button>
      <button class="rdv-btn primary" data-action="ext-edit-save" data-id="${esc(b.id)}" ${t.editBusy ? "disabled" : ""}>${t.editBusy ? "…" : "Enregistrer"}</button>
    </div>
  </div>`;
}

function readAddRdv() {
  const t = state.rdvTab;
  const v = (id) => (document.getElementById(id) || {}).value || "";
  const svc = v("ext-service");
  const item = svc === "other" ? null : (t.prices || [])[Number(svc)];
  const [hh, mm] = v("ext-time").split(":").map(Number);
  const priceIn = v("ext-price").trim();
  const durIn = v("ext-duration").trim();
  return {
    barber: v("ext-barber"),
    date: rdvDateISO(),
    start: hh * 60 + mm,
    service: item ? item.name : "RDV",
    price: priceIn !== "" ? priceIn : item && item.price != null ? item.price : "",
    duration: durIn !== "" ? Number(durIn) : item && item.duration ? Number(item.duration) : 30,
    name: v("ext-name").trim(),
    phone: v("ext-phone").trim(),
  };
}

function renderRDV() {
  const t = state.rdvTab;

  if (!t.key) {
    return `<div class="screen">
      <h2>Rendez-vous en ligne</h2>
      <p class="rdv-hint">Entrez le code administrateur une seule fois sur cet appareil.</p>
      <div class="rdv-keyrow">
        <input id="rdv-key-input" class="rdv-key-input" type="password" placeholder="Code administrateur" autocomplete="off">
        <button class="rdv-btn primary" data-action="rdv-save-key">OK</button>
      </div>
      ${t.error ? `<div class="rdv-error">${esc(t.error)}</div>` : ""}
    </div>`;
  }

  const date = rdvDateISO();
  let html = `<div class="screen">
    <div class="rdv-header">
      <button class="rdv-nav" data-action="rdv-prev">&larr;</button>
      <div class="rdv-day">
        <div class="rdv-day-label">${rdvDayLabel()}</div>
        <div class="rdv-day-date">${date}</div>
      </div>
      <button class="rdv-nav" data-action="rdv-next">&rarr;</button>
    </div>`;

  if (t.error) html += `<div class="rdv-error">${esc(t.error)}</div>`;
  html += renderAddRdv();
  if (t.loading) html += `<div class="rdv-empty">Chargement…</div>`;

  const active = t.bookings.filter((b) => b.status === "confirmed");
  const cancelled = t.bookings.filter((b) => b.status !== "confirmed");

  if (!t.loading) {
    if (!active.length) {
      html += `<div class="rdv-empty">Aucun rendez-vous ce jour-là.</div>`;
    } else {
      const total = active.reduce((s, b) => s + Number(b.price || 0), 0);
      const planityCount = active.filter((b) => b.source === "planity").length;
      const directCount = active.filter((b) => b.source === "direct").length;
      const parts = [planityCount && `${planityCount} Planity`, directCount && `${directCount} direct`].filter(Boolean);
      html += `<div class="rdv-summary">${active.length} RDV${parts.length ? ` (dont ${parts.join(", ")})` : ""} · ${total.toFixed(2)}€ attendus</div>`;
      html += `<div class="rdv-list">`;
      for (const b of active) {
        const cls = barberColorClass(b.barber);
        const isPlanity = b.source === "planity";
        const isDirect = b.source === "direct";
        const isExt = isPlanity || isDirect;
        const hasPrice = b.price != null && b.price !== "";
        const pre = Number(b.prepaid) || 0;
        const full = pre > 0 && hasPrice && pre >= Number(b.price) - 0.005;
        html += `<div class="rdv-card${isPlanity ? " planity" : ""}${isDirect ? " direct" : ""}">
          <div class="rdv-time">${slotHHMM(Number(b.slot_min))}${isExt && b.end_min != null ? `<span class="rdv-end">${slotHHMM(Number(b.end_min))}</span>` : ""}</div>
          <div class="rdv-body">
            <div class="rdv-line1">
              <span class="rdv-barber ${cls}">${esc(b.barber)}</span>
              ${isPlanity ? `<span class="rdv-src-planity">Planity</span>` : ""}
              ${isDirect ? `<span class="rdv-src-direct">Direct</span>` : ""}
              <span class="rdv-service">${esc(SERVICE_LABELS[b.service] || b.service)}</span>
              ${isExt && pre > 0
                ? `<button class="rdv-price paid-set" data-action="ext-paid-edit" data-id="${esc(b.id)}">${
                    full
                      ? `<s>${Number(b.price).toFixed(2)}€</s><span class="rdv-left ok">Payé en ligne ✓</span>`
                      : hasPrice
                        ? `<s>${Number(b.price).toFixed(2)}€</s><span class="rdv-left">reste ${Math.max(0, Number(b.price) - pre).toFixed(2)}€</span>`
                        : `<span class="rdv-left">${pre.toFixed(2)}€ payés en ligne</span>`
                  }<span class="rdv-paid-change">${t.paidEdit === b.id ? "fermer" : "changer le paiement en ligne"}</span></button>`
                : `<span class="rdv-price">${hasPrice ? Number(b.price).toFixed(2) + "€" : "prix ?"}</span>`}
            </div>
            <div class="rdv-line2">
              <span class="rdv-name">${esc(b.name)}</span>
              ${b.phone ? `<a class="rdv-phone" href="tel:${esc(String(b.phone).replace(/\s/g, ""))}">${esc(b.phone)}</a>` : ""}
            </div>

            ${b.note ? `<div class="rdv-note">${esc(b.note)}</div>` : ""}
            ${b.payment_status === "card" || b.payment_status === "charge_failed"
              ? `<div class="rdv-card-saved">💳 Carte enregistrée · ${noShowFee(b).toFixed(2)}€ si absence${b.payment_status === "charge_failed" ? " · ⚠️ débit refusé" : ""}${b.rescheduled_at ? " · déplacé par le client" : ""}</div>`
              : ""}
          </div>
          <div class="rdv-actions">
            ${b.cashed_at
              ? `<button class="rdv-cashed" data-action="rdv-uncash" data-id="${esc(b.id)}" title="Annuler l'encaissement">✓ Encaissé${b.cashed_at ? " " + formatTime(new Date(b.cashed_at).getTime()) : ""}<span>annuler</span></button>`
              : `<button class="rdv-btn primary" data-action="rdv-encaisser" data-id="${esc(b.id)}"
              data-barber="${esc(b.barber)}" data-price="${hasPrice ? esc(b.price) : ""}"
              data-prepaid="${pre || ""}" data-name="${esc(b.name)}">Encaisser</button>`}
            ${!isPlanity && (b.payment_status === "card" || b.payment_status === "charge_failed") && rdvStarted(b)
              ? `<button class="rdv-btn danger" data-action="rdv-noshow" data-id="${esc(b.id)}" data-fee="${noShowFee(b).toFixed(2)}" data-name="${esc(b.name)}">Absent</button>`
              : ""}
            ${isExt && !b.cashed_at && t.editId !== b.id ? `<button class="rdv-btn" data-action="ext-edit-open" data-id="${esc(b.id)}">Modifier</button>` : ""}
            ${isPlanity ? "" : `<button class="rdv-btn danger" data-action="${isDirect ? "ext-cancel" : "rdv-cancel"}" data-id="${esc(b.id)}">Annuler</button>`}
          </div>
            ${isExt && t.editId === b.id ? renderEditRdv(b) : ""}
            ${isExt && (!pre || t.paidEdit === b.id) ? `<div class="rdv-paid">
              <span class="rdv-paid-label">Payé en ligne :</span>
              <button class="rdv-chip ${!pre ? "on" : ""}" data-action="ext-paid" data-id="${esc(b.id)}" data-v="0">Rien</button>
              <button class="rdv-chip ${pre && !full ? "on" : ""}" data-action="ext-paid" data-id="${esc(b.id)}" data-v="ask" data-price="${hasPrice ? esc(b.price) : ""}">${pre && !full ? `Acompte ${pre.toFixed(2)}€` : "Acompte"}</button>
              <button class="rdv-chip ${full ? "on" : ""}" data-action="ext-paid" data-id="${esc(b.id)}" data-v="full" data-price="${hasPrice ? esc(b.price) : ""}">Tout payé</button>
            </div>` : ""}
        </div>`;
      }
      html += `</div>`;
    }

    if (t.blocked.length) {
      html += `<div class="rdv-section-title">Indisponibilités</div><div class="rdv-list">`;
      for (const bl of t.blocked) {
        html += `<div class="rdv-card blocked">
          <div class="rdv-time">${bl.slot_min == null ? "Jour" : slotHHMM(Number(bl.slot_min))}</div>
          <div class="rdv-body">
            <div class="rdv-line1"><span class="rdv-barber ${barberColorClass(bl.barber)}">${esc(bl.barber)}</span>
            <span class="rdv-service">${esc(bl.reason || "Indisponible")}</span></div>
          </div>
          <div class="rdv-actions">
            <button class="rdv-btn" data-action="rdv-unblock" data-id="${esc(bl.id)}">Rouvrir</button>
          </div>
        </div>`;
      }
      html += `</div>`;
    }

    if (cancelled.length) {
      html += `<div class="rdv-section-title">Annulés / absents</div><div class="rdv-list">`;
      for (const b of cancelled) {
        html += `<div class="rdv-card cancelled">
          <div class="rdv-time">${slotHHMM(Number(b.slot_min))}</div>
          <div class="rdv-body">
            <div class="rdv-line1"><span class="rdv-barber ${barberColorClass(b.barber)}">${esc(b.barber)}</span>
            ${b.source === "planity" ? `<span class="rdv-src-planity">Planity</span>` : ""}
            ${b.source === "direct" ? `<span class="rdv-src-direct">Direct</span>` : ""}
            <span class="rdv-service">${esc(SERVICE_LABELS[b.service] || b.service)}</span></div>
            <div class="rdv-line2"><span class="rdv-name">${esc(b.name)}</span></div>
            ${b.status === "noshow" ? `<div class="rdv-card-saved">Absent · ${noShowFee(b).toFixed(2)}€ débités sur sa carte</div>` : ""}
          </div>
        </div>`;
      }
      html += `</div>`;
    }

    html += `<div class="rdv-section-title">Fermer la journée</div>
      <div class="rdv-blockrow">`;
    for (const b of SITE_BARBERS) {
      html += `<button class="rdv-btn" data-action="rdv-block-day" data-barber="${esc(b)}">${esc(b)} en repos</button>`;
    }
    html += `<button class="rdv-btn" data-action="rdv-block-day" data-barber="ALL">Salon fermé</button>`;
    html += `</div>`;

    html += renderPushRow();
    html += renderPlanityPrices();
    html += renderCampaign();
    html += `<button class="rdv-btn wide" data-action="rdv-refresh">Rafraîchir</button>`;
  }

  return html + `</div>`;
}

function renderCheckin() {
  let html = `<div class="screen"><h2>Check in when you arrive</h2>`;
  for (const b of BARBERS) {
    const ci = checkinToday(b);
    if (ci) {
      html += `<div class="checkin-status checked-in">
        <div class="name">${b}</div>
        <div class="time">Checked in at ${formatTime(ci.time)}</div>
      </div>`;
    } else {
      html += `<div class="checkin-status not-checked-in">
        <div class="name">${b}</div>
        <div class="time">Not checked in today</div>
        <button class="btn-secondary" style="margin-top:10px" data-action="checkin" data-barber="${b}">Check In</button>
      </div>`;
    }
  }

  const recent = [...state.data.checkins].sort((a, b) => b.time - a.time).slice(0, 10);
  if (recent.length) {
    html += `<div class="history" style="margin-top:16px"><h3>Recent check-ins</h3>`;
    for (const c of recent) {
      html += `<div class="entry">
        <div><span class="who">${c.barber}</span> <span class="meta">${formatDay(c.time)}</span></div>
        <div class="amt">${formatTime(c.time)}</div>
      </div>`;
    }
    html += `</div>`;
  }

  html += `</div>`;
  return html;
}

// ---- Caisse (daily cash-drawer reconciliation) ----
const DENOMS = [50, 20, 10, 5];

function caisseDayISO(offset) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}
function caisseDayMs(offset) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function caisseBillsKey(b, iso) { return `caisse_bills_${b}_${iso}`; }
function caisseTickedKey(b, iso) { return `caisse_ticked_${b}_${iso}`; }
function caisseLoadBills(b, iso) {
  try { const r = localStorage.getItem(caisseBillsKey(b, iso)); if (r) return JSON.parse(r); } catch (e) {}
  const o = {}; for (const d of DENOMS) o[d] = 0; return o;
}
function caisseSaveBills(b, iso, bills) { localStorage.setItem(caisseBillsKey(b, iso), JSON.stringify(bills)); }
function caisseLoadTicked(b, iso) {
  try { const r = localStorage.getItem(caisseTickedKey(b, iso)); if (r) return JSON.parse(r); } catch (e) {}
  return [];
}
function caisseSaveTicked(b, iso, ids) { localStorage.setItem(caisseTickedKey(b, iso), JSON.stringify(ids)); }

// Everything a barber took on a day that has a payment method: haircuts, plus
// products sold since the product screen asks cash or card (older products
// have no method and are left out).
function caisseDayItems(barber, dayMs, dayEnd) {
  const inDay = (e) => e.time >= dayMs && e.time < dayEnd && e.barber === barber;
  return [
    ...state.data.entries.filter(inDay).flatMap((e) => {
      const pre = e.method === "LIGNE" ? 0 : Math.min(e.prepaid || 0, e.amount);
      if (!pre) return [e];
      return [
        { ...e, amount: Math.round((e.amount - pre) * 100) / 100 },
        { ...e, id: e.id + ":prepaid", method: "LIGNE", amount: pre, prepaidPart: true },
      ];
    }),
    ...state.data.products.filter((p) => inDay(p) && p.method).map((p) => ({ ...p, isProduct: true })),
  ];
}

function renderCaisse() {
  const { barber, dayOffset, mode } = state.caisse;
  const iso = caisseDayISO(dayOffset);
  const dayMs = caisseDayMs(dayOffset);
  const dayEnd = dayMs + 86400000;
  const dayLabel = new Date(dayMs).toLocaleDateString(undefined, {
    weekday: "long", day: "2-digit", month: "short",
  });
  const dayHeading = dayOffset === 0 ? "Today" : dayOffset === -1 ? "Yesterday" : dayLabel;

  let html = `<div class="screen">
    <div class="week-nav">
      <button data-action="caisse-day-prev">&larr; Prev</button>
      <div class="week-label">${dayHeading}${dayOffset === 0 ? ` — ${dayLabel}` : ""}</div>
      <button data-action="caisse-day-next" ${dayOffset >= 0 ? "disabled style='opacity:0.4'" : ""}>Next &rarr;</button>
    </div>
    <div class="pills">`;
  for (const b of BARBERS) {
    html += `<button class="pill ${barber === b ? "active" : ""}" data-action="caisse-barber" data-value="${b}">${b}</button>`;
  }
  html += `</div>`;

  if (!barber) {
    html += `<div class="insight-card"><p>Pick a barber to open their caisse for this day.</p></div></div>`;
    return html;
  }

  const dayEntries = caisseDayItems(barber, dayMs, dayEnd);
  const espEntries = dayEntries.filter((e) => e.method === "ESP");
  const cbEntries = dayEntries.filter((e) => e.method === "CB");
  const espTotal = espEntries.reduce((s, e) => s + e.amount, 0);
  const cbTotal = cbEntries.reduce((s, e) => s + e.amount, 0);
  const onlineEntries = dayEntries.filter((e) => e.method === "LIGNE");
  const onlineTotal = onlineEntries.reduce((s, e) => s + e.amount, 0);

  // Compute already-counted totals so the header can show reconciliation progress live
  const billsNow = caisseLoadBills(barber, iso);
  const countedNow = DENOMS.reduce((s, d) => s + (billsNow[d] || 0) * d, 0);
  const tickedSetNow = new Set(caisseLoadTicked(barber, iso));
  const tickedNow = cbEntries.filter((e) => tickedSetNow.has(e.id)).reduce((s, e) => s + e.amount, 0);
  const dayTotal = espTotal + cbTotal;
  const reconciledNow = countedNow + tickedNow;
  const dayMatched = countedNow === espTotal && tickedNow === cbTotal && dayTotal > 0;

  const espStatusHtml = (c) =>
    c === espTotal && espTotal > 0
      ? `<span class="mini-status match">✓ ${c}€</span>`
      : c > espTotal
      ? `<span class="mini-status over">+${c - espTotal}€ over (${c}€)</span>`
      : c < espTotal
      ? `<span class="mini-status under">${c}€ / ${espTotal}€</span>`
      : `<span class="mini-status">${c}€ / ${espTotal}€</span>`;
  const cbStatusHtml = (t) =>
    t === cbTotal && cbTotal > 0
      ? `<span class="mini-status match">✓ ${t}€</span>`
      : `<span class="mini-status ${t > 0 ? "under" : ""}">${t}€ / ${cbTotal}€</span>`;

  html += `<div class="stat-card" style="margin-bottom:12px">
    <h3>${barber} — ${dayHeading}</h3>
    <div class="row"><span class="label">Cash (ESP) · ${espEntries.length}</span><span class="value" id="hdr-esp">${espStatusHtml(countedNow)}</span></div>
    <div class="row"><span class="label">Card (CB) · ${cbEntries.length}</span><span class="value" id="hdr-cb">${cbStatusHtml(tickedNow)}</span></div>
    ${onlineEntries.length ? `<div class="row"><span class="label">Paid online · ${onlineEntries.length}</span><span class="value"><span class="mini-status">${onlineTotal}€ · not in drawer or terminal</span></span></div>` : ""}
    <div class="row total"><span class="label">Day total (haircuts + products)</span><span class="value">${dayTotal}€</span></div>
    <div class="row"><span class="label">Reconciled so far</span><span class="value" id="hdr-recon">${reconciledNow}€ / ${dayTotal}€</span></div>
    <div class="caisse-diff ${dayMatched ? "match" : ""}" id="hdr-day-status" style="margin-top:10px">
      ${dayTotal === 0 ? "No haircuts recorded on this day yet." : dayMatched ? "✓ Day fully reconciled — caisse matches Stats." : "Keep going — cash + card should add up to the day total."}
    </div>
  </div>`;

  html += `<div class="pills">
    <button class="pill ${mode === "esp" ? "active" : ""}" data-action="caisse-mode" data-value="esp">Cash (ESP)</button>
    <button class="pill ${mode === "cb" ? "active" : ""}" data-action="caisse-mode" data-value="cb">Card (CB)</button>
  </div>`;

  if (mode === "esp") {
    const bills = caisseLoadBills(barber, iso);
    const counted = DENOMS.reduce((s, d) => s + (bills[d] || 0) * d, 0);
    const diff = counted - espTotal;
    html += `<div class="stat-card">
      <h3>Count your bills</h3>
      <div class="bills-grid">`;
    for (const d of DENOMS) {
      html += `<div class="bill-row">
        <div class="bill-denom">${d}€</div>
        <div class="bill-x">×</div>
        <input class="bill-input" type="number" inputmode="numeric" min="0" data-denom="${d}" value="${bills[d] || 0}">
        <div class="bill-eq">=</div>
        <div class="bill-sub" data-denom-sub="${d}">${(bills[d] || 0) * d}€</div>
      </div>`;
    }
    html += `</div>
      <div class="row total"><span class="label">Counted</span><span class="value" id="caisse-counted">${counted}€</span></div>
      <div class="row"><span class="label">Expected (ESP)</span><span class="value">${espTotal}€</span></div>
      <div id="caisse-diff" class="caisse-diff ${diff === 0 && espTotal > 0 ? "match" : diff > 0 ? "over" : diff < 0 ? "under" : ""}">
        ${caisseDiffText(diff, espTotal)}
      </div>
    </div>`;
  } else {
    const tickedList = caisseLoadTicked(barber, iso);
    const ticked = new Set(tickedList);
    const tickedTotal = cbEntries.filter((e) => ticked.has(e.id)).reduce((s, e) => s + e.amount, 0);
    const untickedCount = cbEntries.filter((e) => !ticked.has(e.id)).length;
    html += `<div class="stat-card">
      <h3>Tick each CB ticket you have</h3>
      <div class="cb-list">`;
    if (cbEntries.length === 0) {
      html += `<div style="text-align:center;color:#94a3b8;padding:12px">No CB transactions on this day.</div>`;
    } else {
      const sorted = [...cbEntries].sort((a, b) => a.time - b.time);
      for (const e of sorted) {
        const isTick = ticked.has(e.id);
        html += `<label class="cb-item ${isTick ? "ticked" : ""}">
          <input type="checkbox" class="cb-tick" data-id="${e.id}" ${isTick ? "checked" : ""}>
          <span class="cb-time">${formatTime(e.time)}</span>
          <span class="cb-amt">${e.amount}€</span>
          ${e.isProduct ? `<span class="coupon-tag">Produit</span>` : ""}
          ${e.coupon ? `<span class="coupon-tag">−20%</span>` : ""}
          ${e.rdv ? `<span class="rdv-tag">RDV −10%</span>` : ""}
        </label>`;
      }
    }
    html += `</div>
      <div class="row total"><span class="label">Ticked</span><span class="value" id="caisse-counted">${tickedTotal}€ / ${cbTotal}€</span></div>
      <div id="caisse-diff" class="caisse-diff ${tickedTotal === cbTotal && cbTotal > 0 ? "match" : untickedCount > 0 ? "under" : ""}">
        ${cbEntries.length === 0 ? "" : tickedTotal === cbTotal ? "✓ All CB tickets matched" : `${untickedCount} ticket${untickedCount === 1 ? "" : "s"} still unticked`}
      </div>
    </div>`;
  }

  html += `</div>`;
  return html;
}

function caisseDiffText(diff, expected) {
  if (expected === 0 && diff === 0) return "Nothing to reconcile yet.";
  if (diff === 0) return "✓ Matches expected cash";
  if (diff > 0) return `⚠ +${diff}€ extra — either an unrecorded haircut or an over-count.`;
  return `⚠ ${diff}€ missing — recount, or a haircut may be misclassified as CB.`;
}

function attachCaisseInputs() {
  const barber = state.caisse.barber;
  if (!barber) return;
  const iso = caisseDayISO(state.caisse.dayOffset);
  const dayMs = caisseDayMs(state.caisse.dayOffset);
  const dayEnd = dayMs + 86400000;

  document.querySelectorAll(".bill-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const d = parseInt(inp.dataset.denom, 10);
      const count = Math.max(0, parseInt(inp.value || "0", 10) || 0);
      const bills = caisseLoadBills(barber, iso);
      bills[d] = count;
      caisseSaveBills(barber, iso, bills);
      const subEl = document.querySelector(`[data-denom-sub="${d}"]`);
      if (subEl) subEl.textContent = `${count * d}€`;
      caisseUpdateTotals("esp", barber, iso, dayMs, dayEnd);
    });
  });
  document.querySelectorAll(".cb-tick").forEach((cb) => {
    cb.addEventListener("change", () => {
      const id = cb.dataset.id;
      let ticked = caisseLoadTicked(barber, iso);
      if (cb.checked) ticked = Array.from(new Set([...ticked, id]));
      else ticked = ticked.filter((x) => x !== id);
      caisseSaveTicked(barber, iso, ticked);
      cb.closest(".cb-item").classList.toggle("ticked", cb.checked);
      caisseUpdateTotals("cb", barber, iso, dayMs, dayEnd);
    });
  });
}

function caisseUpdateTotals(mode, barber, iso, dayMs, dayEnd) {
  const dayEntries = caisseDayItems(barber, dayMs, dayEnd);
  const espTotal = dayEntries.filter((e) => e.method === "ESP").reduce((s, e) => s + e.amount, 0);
  const cbEntries = dayEntries.filter((e) => e.method === "CB");
  const cbTotal = cbEntries.reduce((s, e) => s + e.amount, 0);
  const dayTotal = espTotal + cbTotal;
  const bills = caisseLoadBills(barber, iso);
  const counted = DENOMS.reduce((s, d) => s + (bills[d] || 0) * d, 0);
  const ticked = new Set(caisseLoadTicked(barber, iso));
  const tickedTotal = cbEntries.filter((e) => ticked.has(e.id)).reduce((s, e) => s + e.amount, 0);
  const reconciled = counted + tickedTotal;
  const dayMatched = counted === espTotal && tickedTotal === cbTotal && dayTotal > 0;

  const hdrEsp = document.getElementById("hdr-esp");
  const hdrCb = document.getElementById("hdr-cb");
  const hdrRecon = document.getElementById("hdr-recon");
  const hdrStatus = document.getElementById("hdr-day-status");
  if (hdrEsp) {
    hdrEsp.innerHTML =
      counted === espTotal && espTotal > 0
        ? `<span class="mini-status match">✓ ${counted}€</span>`
        : counted > espTotal
        ? `<span class="mini-status over">+${counted - espTotal}€ over (${counted}€)</span>`
        : counted < espTotal
        ? `<span class="mini-status under">${counted}€ / ${espTotal}€</span>`
        : `<span class="mini-status">${counted}€ / ${espTotal}€</span>`;
  }
  if (hdrCb) {
    hdrCb.innerHTML =
      tickedTotal === cbTotal && cbTotal > 0
        ? `<span class="mini-status match">✓ ${tickedTotal}€</span>`
        : `<span class="mini-status ${tickedTotal > 0 ? "under" : ""}">${tickedTotal}€ / ${cbTotal}€</span>`;
  }
  if (hdrRecon) hdrRecon.textContent = `${reconciled}€ / ${dayTotal}€`;
  if (hdrStatus) {
    hdrStatus.className = "caisse-diff " + (dayMatched ? "match" : "");
    hdrStatus.textContent =
      dayTotal === 0
        ? "No haircuts recorded on this day yet."
        : dayMatched
        ? "✓ Day fully reconciled — caisse matches Stats."
        : "Keep going — cash + card should add up to the day total.";
  }

  const countedEl = document.getElementById("caisse-counted");
  const diffEl = document.getElementById("caisse-diff");
  if (mode === "esp") {
    const diff = counted - espTotal;
    if (countedEl) countedEl.textContent = `${counted}€`;
    if (diffEl) {
      diffEl.className = "caisse-diff " + (diff === 0 && espTotal > 0 ? "match" : diff > 0 ? "over" : diff < 0 ? "under" : "");
      diffEl.textContent = caisseDiffText(diff, espTotal);
    }
  } else {
    const untickedCount = cbEntries.filter((e) => !ticked.has(e.id)).length;
    if (countedEl) countedEl.textContent = `${tickedTotal}€ / ${cbTotal}€`;
    if (diffEl) {
      diffEl.className = "caisse-diff " + (tickedTotal === cbTotal && cbTotal > 0 ? "match" : untickedCount > 0 ? "under" : "");
      diffEl.textContent =
        cbEntries.length === 0 ? "" :
        tickedTotal === cbTotal ? "✓ All CB tickets matched" :
        `${untickedCount} ticket${untickedCount === 1 ? "" : "s"} still unticked`;
    }
  }
}

function renderStats() {
  const week = getCurrentWeekRange();
  // Optional single-day filter within the current week
  const dayOff = state.selectedDayOffset;
  const start = dayOff == null ? week.start : week.start + dayOff * 86400000;
  const end = dayOff == null ? week.end : start + 86400000;
  const isDayView = dayOff != null;
  const weekEntries = state.data.entries.filter((e) => e.time >= start && e.time < end);
  const weekExpenses = state.data.expenses.filter((e) => e.time >= start && e.time < end);
  const expensesTotal = weekExpenses.reduce((s, e) => s + e.amount, 0);

  const weekAcomptes = state.data.acomptes.filter((e) => e.time >= start && e.time < end);
  const weekProducts = state.data.products.filter((e) => e.time >= start && e.time < end);

  const displayBarbers = barbersForRange(week.start, week.end);
  const stats = {};
  for (const b of displayBarbers) {
    stats[b] = { count: 0, esp: 0, cb: 0, online: 0, total: 0, coupons: 0, rdvs: 0, acomptes: 0, products: 0 };
  }
  for (const e of weekEntries) {
    if (!stats[e.barber]) continue;
    stats[e.barber].count++;
    stats[e.barber].total += e.amount;
    if (e.coupon) stats[e.barber].coupons++;
    if (e.rdv) stats[e.barber].rdvs++;
    stats[e.barber].esp += paidPart(e, "ESP");
    stats[e.barber].cb += paidPart(e, "CB");
    stats[e.barber].online += paidPart(e, "LIGNE");
  }
  for (const a of weekAcomptes) {
    if (stats[a.barber]) stats[a.barber].acomptes += a.amount;
  }
  // Products are 100% house income — tracked per barber for stats but NOT added
  // to the barber's Total (which represents their haircut share base).
  for (const p of weekProducts) {
    if (stats[p.barber]) stats[p.barber].products += p.amount;
  }

  // Build day pills for the current week (Week + 7 days)
  const dayPillsHtml = (() => {
    let s = `<div class="pills day-pills">`;
    s += `<button class="pill ${dayOff == null ? "active" : ""}" data-action="set-day" data-value="">Week</button>`;
    for (let i = 0; i < 7; i++) {
      const d = new Date(week.start + i * 86400000);
      const short = d.toLocaleDateString(undefined, { weekday: "short" });
      const dnum = d.getDate();
      s += `<button class="pill ${dayOff === i ? "active" : ""}" data-action="set-day" data-value="${i}">${short}<br><span class="day-num">${dnum}</span></button>`;
    }
    s += `</div>`;
    return s;
  })();

  const dayLabel = isDayView
    ? new Date(start).toLocaleDateString(undefined, {
        weekday: "long",
        day: "2-digit",
        month: "short",
      })
    : "";

  let html = `<div class="screen">
    <div class="week-nav">
      <button data-action="week-prev">&larr; Prev</button>
      <div class="week-label">${getWeekLabel()}${isDayView ? ` — ${dayLabel}` : ""}</div>
      <button data-action="week-next" ${state.weekOffset >= 0 ? "disabled style='opacity:0.4'" : ""}>Next &rarr;</button>
    </div>
    ${dayPillsHtml}
    <div class="pdf-btn-row">
      <button class="pdf-btn" data-action="download-pdf">📄 Weekly PDF</button>
      <button class="pdf-btn pdf-btn-alt" data-action="download-monthly-pdf">📅 Monthly PDF</button>
    </div>
    <div class="summary">`;

  for (const b of displayBarbers) {
    const s = stats[b];
    html += `<div class="stat-card">
      <h3>${b}</h3>
      <div class="row"><span class="label">Customers</span><span class="value">${s.count}</span></div>
      <div class="row"><span class="label">Cash (ESP)</span><span class="value">${s.esp}€</span></div>
      <div class="row"><span class="label">Card (CB)</span><span class="value">${s.cb}€</span></div>
      ${s.online ? `<div class="row"><span class="label">Paid online</span><span class="value online-val">${s.online}€</span></div>` : ""}
      <div class="row"><span class="label">Coupons (−20%)</span><span class="value">${s.coupons}</span></div>
      <div class="row"><span class="label">RDV (−10%)</span><span class="value rdv-val">${s.rdvs}</span></div>
      <div class="row total"><span class="label">Haircut total</span><span class="value">${s.total}€</span></div>
      <div class="row"><span class="label">Products (house)</span><span class="value product-val">+${s.products}€</span></div>
      <div class="row"><span class="label">Acomptes</span><span class="value acompte-val">-${s.acomptes}€</span></div>
    </div>`;
  }
  html += `</div>`;

  html += `<div class="stat-card" style="margin-bottom:12px">
    <h3>Dépenses</h3>
    <div class="row"><span class="label">Count</span><span class="value">${weekExpenses.length}</span></div>
    <div class="row total"><span class="label">Total</span><span class="value">-${expensesTotal}€</span></div>
  </div>`;

  const merged = [
    ...weekEntries.map((e) => ({ ...e, kind: "entry" })),
    ...weekExpenses.map((e) => ({ ...e, kind: "expense" })),
    ...weekAcomptes.map((e) => ({ ...e, kind: "acompte" })),
    ...weekProducts.map((e) => ({ ...e, kind: "product" })),
  ].sort((a, b) => b.time - a.time);

  html += `<div class="history"><h3>This week's activity (${merged.length})</h3>`;
  if (merged.length === 0) {
    html += `<div style="text-align:center;color:#64748b;padding:20px">No entries yet</div>`;
  } else {
    for (const e of merged) {
      // Online part of an RDV, recorded when Acompte / Tout payé was tapped:
      // dated at the appointment, so it isn't a backdated entry.
      const isOnline = String(e.id).startsWith("pp:") && e.method === "LIGNE";
      const back = !isOnline && isBackdated(e.time, e.createdAt);
      const backTag = isOnline
        ? `<div class="meta online-paid">💳 payé en ligne · RDV</div>`
        : back
        ? `<div class="meta added-later">added ${formatDay(new Date(e.createdAt).getTime())} ${formatTime(new Date(e.createdAt).getTime())}</div>`
        : "";
      if (e.kind === "expense") {
        html += `<div class="entry expense-entry ${back ? "is-backdated" : ""}">
          <div>
            <span class="who">Dépense</span>
            <span class="meta">${formatDay(e.time)} ${formatTime(e.time)}</span>
            ${backTag}
          </div>
          <div>
            <span class="amt expense-amt">-${e.amount}€</span>
            <button class="edit-btn" data-action="edit-entry" data-kind="expense" data-id="${e.id}" title="Edit">✎</button>
            <button class="del-btn" data-action="delete-entry" data-kind="expense" data-id="${e.id}" title="Delete">×</button>
          </div>
        </div>`;
      } else if (e.kind === "acompte") {
        html += `<div class="entry acompte-entry ${back ? "is-backdated" : ""}">
          <div>
            <span class="who">${e.barber} — Acompte</span>
            <span class="meta">${formatDay(e.time)} ${formatTime(e.time)}</span>
            ${backTag}
          </div>
          <div>
            <span class="amt acompte-amt">-${e.amount}€</span>
            <button class="edit-btn" data-action="edit-entry" data-kind="acompte" data-id="${e.id}" title="Edit">✎</button>
            <button class="del-btn" data-action="delete-entry" data-kind="acompte" data-id="${e.id}" title="Delete">×</button>
          </div>
        </div>`;
      } else if (e.kind === "product") {
        html += `<div class="entry product-entry ${back ? "is-backdated" : ""}">
          <div>
            <span class="who">${e.barber} — Product</span>
            <span class="meta">${formatDay(e.time)} ${formatTime(e.time)}</span>
            ${backTag}
          </div>
          <div>
            <span class="amt product-amt">${e.amount}€</span>
            ${e.method ? `<span class="pay ${e.method}">${e.method}</span>` : ""}
            <button class="edit-btn" data-action="edit-entry" data-kind="product" data-id="${e.id}" title="Edit">✎</button>
            <button class="del-btn" data-action="delete-entry" data-kind="product" data-id="${e.id}" title="Delete">×</button>
          </div>
        </div>`;
      } else {
        html += `<div class="entry ${back ? "is-backdated" : ""}">
          <div>
            <span class="who">${e.barber}</span>
            <span class="meta">${formatDay(e.time)} ${formatTime(e.time)}</span>
            ${backTag}
          </div>
          <div>
            <span class="amt">${e.amount}€</span>
            ${e.coupon ? `<span class="coupon-tag">−20%</span>` : ""}
            ${e.rdv ? `<span class="rdv-tag">RDV −10%</span>` : ""}
            ${payChips(e)}
            <button class="edit-btn" data-action="edit-entry" data-id="${e.id}" title="Edit">✎</button>
            <button class="del-btn" data-action="delete-entry" data-id="${e.id}" title="Delete">×</button>
          </div>
        </div>`;
      }
    }
  }
  html += `</div>`;

  const weekDeleted = state.data.deleted
    .filter((e) => e.time >= start && e.time < end)
    .sort((a, b) => new Date(b.deletedAt) - new Date(a.deletedAt));
  if (weekDeleted.length) {
    html += `<div class="history deleted-history"><h3>Deleted this week (${weekDeleted.length}) — trace only</h3>`;
    for (const e of weekDeleted) {
      const label =
        e.type === "expense"
          ? "Dépense"
          : e.type === "acompte"
          ? `${e.barber} — Acompte`
          : e.type === "product"
          ? `${e.barber} — Product`
          : e.type === "retrait"
          ? "Retrait (caisse)"
          : e.type === "drawer_count"
          ? "Comptage caisse"
          : e.barber || e.type;
      const amt =
        e.type === "expense" || e.type === "acompte" || e.type === "retrait"
          ? `-${e.amount}€`
          : e.amount != null
          ? `${e.amount}€`
          : "";
      const pay =
        e.type === "entry" && e.method
          ? `<span class="pay ${e.method}">${e.method}</span>`
          : "";
      const cpn = e.coupon ? `<span class="coupon-tag">−20%</span>` : e.rdv ? `<span class="rdv-tag">RDV −10%</span>` : "";
      const delTs = new Date(e.deletedAt).getTime();
      html += `<div class="entry deleted-entry">
        <div>
          <span class="who">${label}</span>
          <span class="meta">${formatDay(e.time)} ${formatTime(e.time)}</span>
          <div class="meta removed">removed ${formatDay(delTs)} ${formatTime(delTs)}</div>
        </div>
        <div><span class="amt">${amt}</span> ${cpn} ${pay}</div>
      </div>`;
    }
    html += `</div>`;
  }

  html += `</div>`;
  return html;
}

function getAnalyticsRange() {
  const { period, offset } = state.analytics;
  if (period === "all") {
    return { start: 0, end: Date.now() + 1, label: "All time", days: 1, canNav: false };
  }
  if (period === "week") {
    const now = new Date();
    now.setDate(now.getDate() + offset * 7);
    const start = startOfWeek(now).getTime();
    const end = endOfWeek(now).getTime();
    const endDisp = new Date(end - 1);
    const label =
      offset === 0
        ? `This week (${formatDate(start)} – ${formatDate(endDisp)})`
        : offset === -1
        ? `Last week (${formatDate(start)} – ${formatDate(endDisp)})`
        : `${formatDate(start)} – ${formatDate(endDisp)}`;
    return { start, end, label, days: 7, canNav: true };
  }
  // month
  const now = new Date();
  now.setMonth(now.getMonth() + offset);
  const s = new Date(now.getFullYear(), now.getMonth(), 1);
  const e = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const start = s.getTime();
  const end = e.getTime();
  const days = Math.round((end - start) / 86400000);
  const label =
    offset === 0
      ? `This month (${s.toLocaleDateString(undefined, { month: "long", year: "numeric" })})`
      : s.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  return { start, end, label, days, canNav: true };
}

function buildHistoricalInsights() {
  const all = [...state.data.entries, ...state.data.products];
  if (all.length === 0) return null;

  // --- Week-of-month average ---
  const wmBuckets = new Map(); // "YYYY-MM-WM" -> total
  for (const e of all) {
    const d = new Date(e.time);
    const wm = Math.ceil(d.getDate() / 7); // 1..5
    const key = `${d.getFullYear()}-${d.getMonth()}-${wm}`;
    wmBuckets.set(key, (wmBuckets.get(key) || 0) + e.amount);
  }
  const wmAgg = [0, 0, 0, 0, 0, 0].map(() => ({ total: 0, count: 0 }));
  for (const [k, total] of wmBuckets) {
    const wm = parseInt(k.split("-")[2], 10);
    if (wm >= 1 && wm <= 5) {
      wmAgg[wm].total += total;
      wmAgg[wm].count += 1;
    }
  }
  const wmAvg = wmAgg
    .map((b, wm) => ({ wm, avg: b.count ? b.total / b.count : 0, count: b.count }))
    .filter((x) => x.wm >= 1 && x.count > 0);
  const bestWm = wmAvg.length ? wmAvg.reduce((a, b) => (a.avg > b.avg ? a : b)) : null;

  // --- Weekday averages (per active day of that weekday) ---
  const wdNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const wdTotal = [0, 0, 0, 0, 0, 0, 0];
  const wdActive = wdNames.map(() => new Set());
  for (const e of all) {
    const d = new Date(e.time);
    wdTotal[d.getDay()] += e.amount;
    wdActive[d.getDay()].add(todayKey(e.time));
  }
  const wdAvg = wdTotal
    .map((total, i) => ({
      name: wdNames[i],
      total,
      active: wdActive[i].size,
      avg: wdActive[i].size ? total / wdActive[i].size : 0,
    }))
    .filter((x) => x.active > 0);
  const sortedWd = [...wdAvg].sort((a, b) => b.avg - a.avg);
  const bestDays = sortedWd.slice(0, 2);
  const bestNames = new Set(bestDays.map((d) => d.name));
  const slowDays =
    sortedWd.length > 2
      ? [...sortedWd].sort((a, b) => a.avg - b.avg).filter((d) => !bestNames.has(d.name)).slice(0, 2)
      : [];

  // --- Highest single day on record ---
  const dayMap = new Map();
  for (const e of all) {
    const k = todayKey(e.time);
    dayMap.set(k, (dayMap.get(k) || 0) + e.amount);
  }
  let bestDay = null;
  for (const [k, total] of dayMap) {
    if (!bestDay || total > bestDay.total) bestDay = { date: k, total };
  }

  return { bestWm, wmAvg, bestDays, slowDays, bestDay, totalDaysOnRecord: dayMap.size };
}

function computeBucket(start, end, barberFilter) {
  const sel = (e) => e.time >= start && e.time < end && (barberFilter ? e.barber === barberFilter : true);
  const entries = state.data.entries.filter(sel);
  const acomptes = state.data.acomptes.filter(sel);
  const products = state.data.products.filter(sel);
  const cash = entries.filter((e) => e.method === "ESP");
  const card = entries.filter((e) => e.method === "CB");
  const onlineTotal = entries.reduce((s, e) => s + paidPart(e, "LIGNE"), 0);
  const haircutRevenue = entries.reduce((s, e) => s + e.amount, 0);
  const productsTotal = products.reduce((s, e) => s + e.amount, 0);
  const revenue = haircutRevenue + productsTotal;
  const cashTotal = entries.reduce((s, e) => s + paidPart(e, "ESP"), 0);
  const cardTotal = entries.reduce((s, e) => s + paidPart(e, "CB"), 0);
  const coupons = entries.filter((e) => e.coupon).length;
  const rdvs = entries.filter((e) => e.rdv).length;
  const acompteTotal = acomptes.reduce((s, e) => s + e.amount, 0);
  const dayKeys = new Set(
    [...entries, ...products].map((e) => todayKey(e.time))
  );
  return {
    customers: entries.length,
    revenue,
    haircutRevenue,
    products: productsTotal,
    productCount: products.length,
    cash: cashTotal,
    card: cardTotal,
    online: onlineTotal,
    coupons,
    rdvs,
    acomptes: acompteTotal,
    avgPerCustomer: entries.length ? haircutRevenue / entries.length : 0,
    activeDays: dayKeys.size,
  };
}

function fmtEuro(n) {
  return `${(Math.round(n * 100) / 100).toFixed(2)} €`;
}
function fmtEuroInt(n) {
  return `${Math.round(n)} €`;
}
function fmtPct(now, prev) {
  if (!prev) return now ? "—" : "0%";
  const p = ((now - prev) / prev) * 100;
  const sign = p >= 0 ? "+" : "";
  return `${sign}${p.toFixed(0)}%`;
}

// ── Cash in drawer ─────────────────────────────────────────────────────────
// What should physically be in the drawer at `atMs`. It starts from the most
// recent count before that moment (the counted amount is the truth); with no
// count yet, from an empty drawer on the 1st of the current month. Advances
// and expenses are assumed to be paid from the drawer. Products sold in cash
// count as cash in; older products recorded before the cash/card choice
// existed are reported separately rather than guessed.
function drawerAt(atMs) {
  const counts = state.data.drawerCounts
    .filter((c) => c.time < atMs)
    .sort((a, b) => a.time - b.time);
  const last = counts[counts.length - 1] || null;
  const m = new Date(atMs);
  const monthStart = new Date(m.getFullYear(), m.getMonth(), 1).getTime();
  const from = last ? last.time : monthStart;
  const inWindow = (t) => (last ? t > from : t >= from) && t < atMs;
  const sum = (arr) => arr.filter((x) => inWindow(x.time)).reduce((s, x) => s + (Number(x.amount) || 0), 0);

  const cashIn = sum(state.data.entries.map((e) => ({ time: e.time, amount: paidPart(e, "ESP") })));
  const acomptes = sum(state.data.acomptes);
  const expenses = sum(state.data.expenses);
  const retraits = sum(state.data.retraits);
  const productsCash = sum(state.data.products.filter((p) => p.method === "ESP"));
  const products = sum(state.data.products.filter((p) => !p.method));
  const base = last ? last.amount : 0;
  return {
    last,
    from,
    base,
    cashIn,
    acomptes,
    expenses,
    retraits,
    products,
    productsCash,
    expected: base + cashIn + productsCash - acomptes - expenses - retraits,
  };
}

function fmtWhen(ms) {
  return new Date(ms).toLocaleString(undefined, {
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function renderDrawerCard() {
  const now = Date.now();
  const s = drawerAt(now + 1);
  const startLabel = s.last
    ? `Comptage du ${fmtWhen(s.last.time)}`
    : `1er ${new Date(s.from).toLocaleDateString(undefined, { month: "long" })} (caisse vide)`;

  // Each count compared with what the drawer should have held just before it.
  const history = [...state.data.drawerCounts]
    .sort((a, b) => b.time - a.time)
    .slice(0, 5)
    .map((c) => {
      const exp = drawerAt(c.time).expected;
      const diff = c.amount - exp;
      const cls = Math.abs(diff) < 1 ? "match" : diff > 0 ? "over" : "under";
      return `<div class="drawer-hist">
        <span>${esc(fmtWhen(c.time))}</span>
        <span>compté <b>${fmtEuroInt(c.amount)}</b> · attendu ${fmtEuroInt(exp)}</span>
        <span class="mini-status ${cls}">${diff >= 0 ? "+" : ""}${fmtEuroInt(diff)}</span>
        <button class="del-btn" data-action="drawer-delete" data-id="${esc(c.id)}" title="Supprimer">×</button>
      </div>`;
    })
    .join("");

  const retraits = [...state.data.retraits]
    .filter((r) => r.time > s.from - 1)
    .sort((a, b) => b.time - a.time)
    .map(
      (r) => `<div class="drawer-hist">
        <span>${esc(fmtWhen(r.time))}</span>
        <span>retrait <b>−${fmtEuroInt(r.amount)}</b></span>
        <span></span>
        <button class="del-btn" data-action="drawer-delete" data-id="${esc(r.id)}" title="Supprimer">×</button>
      </div>`
    )
    .join("");

  const form = state.drawerForm;
  const formHtml = form
    ? `<div class="drawer-form">
        <input id="drawer-amount" class="rdv-key-input" type="number" inputmode="numeric"
          min="0" step="1" placeholder="${form === "count" ? "Montant compté (€)" : "Montant retiré (€)"}">
        <button class="rdv-btn primary" data-action="drawer-save">OK</button>
        <button class="rdv-btn" data-action="drawer-cancel">Annuler</button>
      </div>
      <p class="drawer-note">${
        form === "count"
          ? "Comptez tous les billets et pièces de la caisse. Ce montant devient le nouveau point de départ."
          : "Argent sorti de la caisse qui n'est ni un acompte ni une dépense (par exemple ramené à la maison)."
      }</p>`
    : `<div class="drawer-actions">
        <button class="rdv-btn" data-action="drawer-open" data-value="retrait">Retrait</button>
        <button class="rdv-btn primary" data-action="drawer-open" data-value="count">Compter la caisse</button>
      </div>`;

  return `<div class="stat-card drawer-card">
    <div class="hl-row">
      <div class="hl-label">💵 Espèces attendues en caisse</div>
      <div class="hl-value">${fmtEuroInt(s.expected)}</div>
    </div>
    <div class="row"><span class="label">Départ : ${esc(startLabel)}</span><span class="value">${fmtEuroInt(s.base)}</span></div>
    <div class="row"><span class="label">+ Paiements en espèces</span><span class="value">+${fmtEuroInt(s.cashIn)}</span></div>
    ${s.productsCash ? `<div class="row"><span class="label">+ Produits payés en espèces</span><span class="value">+${fmtEuroInt(s.productsCash)}</span></div>` : ""}
    <div class="row"><span class="label">− Acomptes</span><span class="value acompte-val">−${fmtEuroInt(s.acomptes)}</span></div>
    <div class="row"><span class="label">− Dépenses</span><span class="value expense-amt">−${fmtEuroInt(s.expenses)}</span></div>
    <div class="row"><span class="label">− Retraits</span><span class="value">−${fmtEuroInt(s.retraits)}</span></div>
    ${s.products ? `<p class="drawer-note">Produits enregistrés sans mode de paiement (${fmtEuroInt(s.products)}) non inclus : ajoutez-les s'ils ont été payés en espèces.</p>` : ""}
    ${formHtml}
    ${retraits ? `<div class="cmp-section-label">Retraits</div>${retraits}` : ""}
    ${history ? `<div class="cmp-section-label">Comptages</div>${history}` : ""}
  </div>`;
}

function renderAnalytics() {
  const { period, scope, offset } = state.analytics;
  const range = getAnalyticsRange();
  const barberFilter = scope === "all" ? null : scope;
  const expensesAll = state.data.expenses.filter(
    (e) => e.time >= range.start && e.time < range.end
  );
  const expensesTotal = expensesAll.reduce((s, e) => s + e.amount, 0);

  const cur = computeBucket(range.start, range.end, barberFilter);

  // Previous-period bucket
  let prev = null;
  let prevRange = null;
  if (period !== "all") {
    if (period === "week") {
      prevRange = { start: range.start - 7 * 86400000, end: range.start };
    } else {
      const s = new Date(range.start);
      const ps = new Date(s.getFullYear(), s.getMonth() - 1, 1);
      const pe = new Date(s.getFullYear(), s.getMonth(), 1);
      prevRange = { start: ps.getTime(), end: pe.getTime() };
    }
    prev = computeBucket(prevRange.start, prevRange.end, barberFilter);
  }

  // Period progress and projection
  const isCurrentPeriod = offset === 0 && period !== "all";
  const nowMs = Math.min(Date.now(), range.end - 1);
  const elapsedMs = Math.max(0, nowMs - range.start);
  const totalMs = range.end - range.start;
  const elapsedDays = Math.max(
    1,
    Math.min(range.days, Math.ceil(elapsedMs / 86400000))
  );
  const totalDays = range.days;
  const progressPct = period === "all" ? 100 : Math.round((elapsedMs / totalMs) * 100);

  // Like-for-like slice of the previous period (same elapsed length) so the
  // headline trend doesn't compare Day 1 of this week to a full last week.
  let prevPartial = null;
  if (isCurrentPeriod && prev && prevRange) {
    const partialEnd = Math.min(prevRange.end, prevRange.start + elapsedMs);
    prevPartial = computeBucket(prevRange.start, partialEnd, barberFilter);
  }
  const trendCmp = isCurrentPeriod ? prevPartial : prev;

  const canProject =
    isCurrentPeriod && elapsedDays < totalDays && cur.revenue > 0;
  const linearProj = canProject ? (cur.revenue / elapsedDays) * totalDays : null;
  const projVsPrev =
    canProject && prev && prev.revenue
      ? ((linearProj - prev.revenue) / prev.revenue) * 100
      : null;

  // Weekday + hour patterns
  const periodEntries = state.data.entries.filter(
    (e) => e.time >= range.start && e.time < range.end && (!barberFilter || e.barber === barberFilter)
  );
  const periodProducts = state.data.products.filter(
    (e) => e.time >= range.start && e.time < range.end && (!barberFilter || e.barber === barberFilter)
  );
  const wdNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const wdRev = [0, 0, 0, 0, 0, 0, 0];
  const wdCount = [0, 0, 0, 0, 0, 0, 0];
  const wdActiveDays = [new Set(), new Set(), new Set(), new Set(), new Set(), new Set(), new Set()];
  for (const e of periodEntries) {
    const d = new Date(e.time);
    wdRev[d.getDay()] += e.amount;
    wdCount[d.getDay()]++;
    wdActiveDays[d.getDay()].add(todayKey(e.time));
  }
  for (const p of periodProducts) {
    const d = new Date(p.time);
    wdRev[d.getDay()] += p.amount;
  }
  const bestWdIdx = wdRev.indexOf(Math.max(...wdRev));
  const bestWdHasData = wdRev[bestWdIdx] > 0;
  const bestWdActiveCount = Math.max(1, wdActiveDays[bestWdIdx].size);
  const bestWdAvg = wdRev[bestWdIdx] / bestWdActiveCount;

  const hourBuckets = new Array(24).fill(0);
  for (const e of periodEntries) hourBuckets[new Date(e.time).getHours()]++;
  const bestHour = hourBuckets.indexOf(Math.max(...hourBuckets));
  const bestHourHasData = hourBuckets[bestHour] > 0;

  // Cash mix + coupon rate
  const hairBase = cur.haircutRevenue || 1;
  const cashPct = (cur.cash / hairBase) * 100;
  const cardPct = (cur.card / hairBase) * 100;
  const couponRate = cur.customers ? (cur.coupons / cur.customers) * 100 : 0;

  // ----- Render -----
  let html = `<div class="screen">`;

  // Cash in the drawer right now — shop-wide, independent of the period below.
  html += renderDrawerCard();

  // Period pills
  html += `<div class="pills">`;
  for (const [val, lbl] of [["week", "Weekly"], ["month", "Monthly"], ["all", "All time"]]) {
    html += `<button class="pill ${period === val ? "active" : ""}" data-action="set-analytics-period" data-value="${val}">${lbl}</button>`;
  }
  html += `</div>`;

  // Scope pills (dynamic — Sami appears only when viewing his era)
  const scopeBarbers = barbersForRange(range.start, range.end);
  const scopeOptions = [["all", scopeBarbers.length > 2 ? "All barbers" : "Both barbers"]];
  for (const b of scopeBarbers) scopeOptions.push([b, b]);
  // If the user's saved scope isn't in this range (e.g. Momo scope on a pre-July week), fall back to all
  if (scope !== "all" && !scopeBarbers.includes(scope)) state.analytics.scope = "all";
  html += `<div class="pills">`;
  for (const [val, lbl] of scopeOptions) {
    html += `<button class="pill ${state.analytics.scope === val ? "active" : ""}" data-action="set-analytics-scope" data-value="${val}">${lbl}</button>`;
  }
  html += `</div>`;

  // Period nav
  if (range.canNav) {
    html += `<div class="week-nav">
      <button data-action="analytics-prev">&larr; Prev</button>
      <div class="week-label">${range.label}</div>
      <button data-action="analytics-next" ${offset >= 0 ? "disabled style='opacity:0.4'" : ""}>Next &rarr;</button>
    </div>`;
  } else {
    html += `<div class="week-nav"><div class="week-label" style="width:100%;text-align:center">${range.label}</div></div>`;
  }

  // HEADLINE
  const trendClass = (a, b) => (b ? (a >= b ? "up" : "down") : "");
  const trendTxt = (a, b) => (b ? fmtPct(a, b) : "");
  const trendCaption = isCurrentPeriod
    ? `vs same ${elapsedDays} day${elapsedDays === 1 ? "" : "s"} of ${period === "week" ? "last week" : "last month"}`
    : `vs ${period === "week" ? "last week" : "last month"}`;
  html += `<div class="stat-card analytics-headline">
    <div class="hl-row">
      <div class="hl-label">${scope === "all" ? "Total revenue" : `${scope}'s revenue`}</div>
      <div class="hl-value">${fmtEuroInt(cur.revenue)} ${
    trendCmp ? `<span class="trend ${trendClass(cur.revenue, trendCmp.revenue)}">${trendTxt(cur.revenue, trendCmp.revenue)}</span>` : ""
  }</div>
    </div>
    <div class="hl-sub">
      <span>${cur.customers} customers ${trendCmp ? `<span class="trend ${trendClass(cur.customers, trendCmp.customers)}">${trendTxt(cur.customers, trendCmp.customers)}</span>` : ""}</span>
      <span>${fmtEuro(cur.avgPerCustomer)} avg ticket</span>
    </div>
    ${trendCmp ? `<div class="hl-caption">${trendCaption}</div>` : ""}
    ${isCurrentPeriod ? `<div class="progress-bar"><div class="progress-fill" style="width:${progressPct}%"></div></div>
      <div class="hl-sub"><span>Day ${elapsedDays} of ${totalDays}</span><span>${progressPct}% through</span></div>` : ""}
  </div>`;

  // PROJECTION INSIGHT
  if (canProject) {
    const projTxt = `On current pace, ${period === "week" ? "this week" : "this month"} ends at <b>${fmtEuroInt(linearProj)}</b>.`;
    const vsTxt =
      projVsPrev != null
        ? ` That's ${projVsPrev >= 0 ? "+" : ""}${projVsPrev.toFixed(0)}% vs ${
            period === "week" ? "last week" : "last month"
          } (${fmtEuroInt(prev.revenue)}).`
        : "";
    const remainDays = totalDays - elapsedDays;
    const needPerDay = remainDays > 0 ? (linearProj - cur.revenue) / remainDays : 0;
    html += `<div class="insight-card">
      <h3>📈 Projection</h3>
      <p>${projTxt}${vsTxt}</p>
      <p class="insight-sub">Needs roughly <b>${fmtEuroInt(needPerDay)}/day</b> over the remaining ${remainDays} day${remainDays === 1 ? "" : "s"}.</p>
    </div>`;
  } else if (period !== "all" && prev) {
    // Past period — compare totals
    const delta = cur.revenue - prev.revenue;
    const pct = prev.revenue ? (delta / prev.revenue) * 100 : 0;
    html += `<div class="insight-card">
      <h3>📊 Comparison</h3>
      <p>${
        delta >= 0
          ? `Up <b>${fmtEuroInt(delta)}</b> (+${pct.toFixed(0)}%)`
          : `Down <b>${fmtEuroInt(-delta)}</b> (${pct.toFixed(0)}%)`
      } vs ${period === "week" ? "the week before" : "the month before"}.</p>
    </div>`;
  }

  // PATTERNS
  if (bestWdHasData || bestHourHasData) {
    html += `<div class="insight-card">
      <h3>🗓️ Patterns</h3>`;
    if (bestWdHasData) {
      const wdLine =
        period === "week"
          ? `Best day this week: <b>${wdNames[bestWdIdx]}</b> (${fmtEuroInt(wdRev[bestWdIdx])}, ${wdCount[bestWdIdx]} customer${wdCount[bestWdIdx] === 1 ? "" : "s"}).`
          : `Best weekday: <b>${wdNames[bestWdIdx]}</b> — avg <b>${fmtEuroInt(bestWdAvg)}/day</b> across ${bestWdActiveCount} ${wdNames[bestWdIdx]}${bestWdActiveCount === 1 ? "" : "s"}.`;
      html += `<p>${wdLine}</p>`;
    }
    if (bestHourHasData) {
      const cnt = hourBuckets[bestHour];
      html += `<p>Busiest hour: <b>${String(bestHour).padStart(2, "0")}:00</b> — ${cnt} customer${cnt === 1 ? "" : "s"}.</p>`;
    }
    // mini weekday bars
    const wdMax = Math.max(...wdRev, 1);
    const wdOrder = [1, 2, 3, 4, 5, 6, 0]; // Mon..Sun
    html += `<div class="wd-grid">`;
    for (const i of wdOrder) {
      const h = (wdRev[i] / wdMax) * 100;
      html += `<div class="wd-col">
        <div class="wd-bar"><div class="wd-fill" style="height:${Math.max(h, 4)}%"></div></div>
        <div class="wd-name">${wdNames[i].slice(0, 3)}</div>
        <div class="wd-val">${wdRev[i] > 0 ? fmtEuroInt(wdRev[i]) : ""}</div>
      </div>`;
    }
    html += `</div></div>`;
  }

  // ALL-TIME HISTORICAL PATTERNS (uses every event ever logged)
  const hist = buildHistoricalInsights();
  if (hist && hist.totalDaysOnRecord >= 2) {
    const ord = ["", "1st", "2nd", "3rd", "4th", "5th"];
    html += `<div class="insight-card">
      <h3>📅 All-time patterns</h3>`;
    if (hist.bestWm && hist.bestWm.count >= 2) {
      html += `<p>Highest week of the month: <b>${ord[hist.bestWm.wm]} week</b> — avg <b>${fmtEuroInt(hist.bestWm.avg)}/week</b> (across ${hist.bestWm.count} months).</p>`;
    }
    if (hist.bestDays.length) {
      const list = hist.bestDays.map((d) => `<b>${d.name}</b> (${fmtEuroInt(d.avg)})`).join(" and ");
      html += `<p>Strongest days: ${list}.</p>`;
    }
    if (hist.slowDays.length) {
      const list = hist.slowDays.map((d) => `<b>${d.name}</b> (${fmtEuroInt(d.avg)})`).join(" and ");
      html += `<p>Slowest days: ${list}.</p>`;
    }
    if (hist.bestDay) {
      html += `<p>Highest single day on record: <b>${formatDay(hist.bestDay.date)}</b> with <b>${fmtEuroInt(hist.bestDay.total)}</b>.</p>`;
    }
    html += `<p class="insight-sub">Based on ${hist.totalDaysOnRecord} day${hist.totalDaysOnRecord === 1 ? "" : "s"} of logged activity.</p>`;
    html += `</div>`;
  }

  // MONEY MIX
  html += `<div class="insight-card">
    <h3>💶 Money mix</h3>
    ${cur.haircutRevenue > 0 ? `<p><b>${cashPct.toFixed(0)}%</b> in cash, <b>${cardPct.toFixed(0)}%</b> by card on haircuts.</p>
      <div class="mix-bar">
        <div class="mix-fill esp" style="width:${cashPct}%"></div>
        <div class="mix-fill cb" style="width:${cardPct}%"></div>
      </div>` : `<p>No haircuts logged yet.</p>`}
    ${cur.products > 0 ? `<p>Products: <b>${fmtEuroInt(cur.products)}</b> from ${cur.productCount} sale${cur.productCount === 1 ? "" : "s"} (<b>${((cur.products / Math.max(cur.revenue, 1)) * 100).toFixed(0)}%</b> of revenue).</p>` : ""}
    ${cur.customers > 0 ? `<p>Coupons: <b>${cur.coupons}</b>/${cur.customers} customers (<b>${couponRate.toFixed(0)}%</b>) used the -20% discount.</p>` : ""}
    ${cur.rdvs > 0 ? `<p>RDV promo: <b>${cur.rdvs}</b>/${cur.customers} customers (<b>${((cur.rdvs / cur.customers) * 100).toFixed(0)}%</b>) used the -10% RDV discount.</p>` : ""}
    ${scope === "all" ? `<p>Expenses: <b>-${fmtEuroInt(expensesTotal)}</b>. House net (50% haircuts + 100% products − expenses): <b>${fmtEuroInt(cur.haircutRevenue * 0.5 + cur.products - expensesTotal)}</b>.</p>` : `<p>Acomptes already taken: <b>-${fmtEuroInt(cur.acomptes)}</b>. Pending share (50% of haircuts): <b>${fmtEuroInt(cur.haircutRevenue * 0.5 - cur.acomptes)}</b>.</p>`}
  </div>`;

  // Sorties d'argent — per-barber acomptes + total dépenses. Always visible for accounting.
  {
    const acompteBreakdown =
      scope === "all"
        ? scopeBarbers.map((b) => ({
            name: b,
            amount: computeBucket(range.start, range.end, b).acomptes,
          }))
        : [{ name: scope, amount: cur.acomptes }];
    // Guard the sum against float noise even though amounts are integer euros.
    const totalAcomptes = acompteBreakdown.reduce((s, x) => s + (Number(x.amount) || 0), 0);
    const totalDepenses = Number(expensesTotal) || 0;
    const totalSorties = totalAcomptes + totalDepenses;

    html += `<div class="stat-card" style="margin-bottom:12px">
      <h3>💸 Sorties d'argent</h3>
      <div class="cmp-section-label">Acomptes</div>`;
    for (const row of acompteBreakdown) {
      html += `<div class="row">
        <span class="label">${row.name}</span>
        <span class="value acompte-val">-${fmtEuroInt(row.amount)}</span>
      </div>`;
    }
    if (acompteBreakdown.length > 1) {
      html += `<div class="row total">
        <span class="label">Total acomptes</span>
        <span class="value acompte-val">-${fmtEuroInt(totalAcomptes)}</span>
      </div>`;
    }
    html += `
      <div class="cmp-section-label" style="margin-top:10px">Dépenses</div>
      <div class="row">
        <span class="label">Total dépenses</span>
        <span class="value expense-amt">-${fmtEuroInt(totalDepenses)}</span>
      </div>
      <div class="row total" style="margin-top:8px;border-top:1px solid #334155;padding-top:8px">
        <span class="label">Total sorties</span>
        <span class="value">-${fmtEuroInt(totalSorties)}</span>
      </div>
    </div>`;
  }

  // Barber comparison (whoever was active in this range)
  if (scope === "all" && scopeBarbers.length >= 2) {
    const buckets = scopeBarbers.map((b) => ({
      name: b,
      bucket: computeBucket(range.start, range.end, b),
    }));
    const maxRev = Math.max(...buckets.map((x) => x.bucket.revenue), 1);
    const maxCust = Math.max(...buckets.map((x) => x.bucket.customers), 1);
    const title =
      scopeBarbers.length === 2
        ? `${scopeBarbers[0]} vs ${scopeBarbers[1]}`
        : `${scopeBarbers.join(" vs ")}`;

    let cmpHtml = `<div class="stat-card" style="margin-bottom:12px">
      <h3>${title}</h3>
      <div class="cmp-section-label">Revenue</div>`;
    for (const { name, bucket } of buckets) {
      cmpHtml += `<div class="cmp-row">
        <div class="cmp-label">${name}</div>
        <div class="cmp-bar"><div class="cmp-fill ${barberColorClass(name)}" style="width:${(bucket.revenue / maxRev) * 100}%"></div></div>
        <div class="cmp-val">${fmtEuroInt(bucket.revenue)}</div>
      </div>`;
    }
    cmpHtml += `<div class="cmp-section-label">Customers</div>`;
    for (const { name, bucket } of buckets) {
      cmpHtml += `<div class="cmp-row">
        <div class="cmp-label">${name}</div>
        <div class="cmp-bar"><div class="cmp-fill ${barberColorClass(name)}" style="width:${(bucket.customers / maxCust) * 100}%"></div></div>
        <div class="cmp-val">${bucket.customers}</div>
      </div>`;
    }
    cmpHtml += `</div>`;
    html += cmpHtml;

    // Head-to-head sentences only when exactly 2 barbers worked in the range
    const active = buckets.filter((x) => x.bucket.customers > 0);
    if (active.length === 2) {
      const [aName, bName] = active.map((x) => x.name);
      const a = active[0].bucket;
      const b = active[1].bucket;
      const lines = [];
      if (a.revenue !== b.revenue) {
        const lead = a.revenue > b.revenue ? aName : bName;
        const diff = Math.abs(a.revenue - b.revenue);
        const pct = ((diff / Math.max(Math.min(a.revenue, b.revenue), 1)) * 100).toFixed(0);
        lines.push(`<b>${lead}</b> brought in <b>${fmtEuroInt(diff)}</b> more (+${pct}%).`);
      }
      if (a.customers !== b.customers) {
        const lead = a.customers > b.customers ? aName : bName;
        lines.push(`<b>${lead}</b> saw more customers (${a.customers} vs ${b.customers}).`);
      }
      if (a.avgPerCustomer !== b.avgPerCustomer && a.customers && b.customers) {
        const lead = a.avgPerCustomer > b.avgPerCustomer ? aName : bName;
        lines.push(`<b>${lead}</b> has the higher avg ticket (${fmtEuro(a.avgPerCustomer)} vs ${fmtEuro(b.avgPerCustomer)}).`);
      }
      if (a.products !== b.products && (a.products || b.products)) {
        const lead = a.products > b.products ? aName : bName;
        lines.push(`<b>${lead}</b> sold more products (${fmtEuroInt(a.products)} vs ${fmtEuroInt(b.products)}).`);
      }
      if (lines.length) {
        html += `<div class="insight-card">
          <h3>🥊 Head-to-head</h3>`;
        for (const l of lines) html += `<p>${l}</p>`;
        html += `</div>`;
      }
    }
  }

  html += `</div>`;
  return html;
}

function attachHandlers() {
  document.querySelectorAll("[data-tab]").forEach((el) => {
    el.addEventListener("click", () => {
      state.tab = el.dataset.tab;
      state.view = "home";
      state.selectedBarber = null;
      state.amount = "";
      state.editingId = null;
      state.coupon = false;
      state.rdv = false;
      state.entryDate = null;
      state.selectedDayOffset = null;
      render();
      if (state.tab === "stats" || state.tab === "caisse") syncNow();
      if (state.tab === "rdv") {
        loadRDV(true);
        refreshPushState().then(render);
      }
    });
  });

  document.querySelectorAll("[data-action]").forEach((el) => {
    el.addEventListener("click", (e) => handleAction(el.dataset.action, el.dataset, e));
  });

  const dateInput = document.getElementById("entry-date-input");
  if (dateInput) {
    dateInput.addEventListener("change", () => {
      const v = dateInput.value;
      state.entryDate = v && v !== todayISO() ? v : null;
      render();
    });
  }

  const rdvKeyInput = document.getElementById("rdv-key-input");
  if (rdvKeyInput) {
    rdvKeyInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") handleAction("rdv-save-key", {});
    });
  }

  if (state.tab === "caisse") attachCaisseInputs();
  if (state.tab === "rdv") attachCampaignInputs();
}

function handleAction(action, data) {
  switch (action) {
    case "sync":
      syncNow();
      break;
    case "rdv-save-key": {
      const input = document.getElementById("rdv-key-input");
      const k = input ? input.value.trim() : "";
      if (!k) return;
      state.rdvTab.key = k;
      saveAdminKey(k);
      state.rdvTab.loadedFor = null;
      loadRDV(true);
      break;
    }
    case "drawer-open":
      state.drawerForm = data.value === "count" ? "count" : "retrait";
      render();
      setTimeout(() => {
        const el = document.getElementById("drawer-amount");
        if (el) el.focus();
      }, 0);
      break;
    case "drawer-cancel":
      state.drawerForm = null;
      render();
      break;
    case "drawer-save": {
      const el = document.getElementById("drawer-amount");
      const raw = el ? el.value.trim() : "";
      const amount = Math.round(Number(raw));
      const isCount = state.drawerForm === "count";
      // Whole euros only: the amount column is an integer.
      if (raw === "" || !Number.isFinite(amount) || amount < 0 || (!isCount && amount === 0)) {
        showToast("Montant invalide");
        return;
      }
      localInsert({ id: newId(), type: isCount ? "drawer_count" : "retrait", amount, ts: Date.now() });
      state.drawerForm = null;
      if (isCount) {
        const exp = drawerAt(Date.now()).expected;
        const diff = amount - exp;
        showToast(
          Math.abs(diff) < 1
            ? `Caisse juste : ${amount} €`
            : `Compté ${amount} € · attendu ${Math.round(exp)} € · écart ${diff > 0 ? "+" : ""}${Math.round(diff)} €`
        );
      } else {
        showToast(`Retrait de ${amount} € enregistré`);
      }
      render();
      syncNow();
      break;
    }
    case "drawer-delete":
      if (confirm("Supprimer cette ligne ?")) {
        localDelete(data.id);
        render();
        syncNow();
      }
      break;
    case "camp-preview":
      campaignPreview();
      break;
    case "camp-test":
      campaignTest();
      break;
    case "camp-send":
      campaignSend();
      break;
    case "rdv-push-on":
      enablePush();
      break;
    case "rdv-push-off":
      disablePush();
      break;
    case "rdv-push-test":
      fetch(`${WORKER_URL}/api/push/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: state.rdvTab.key }),
      })
        .then((r) => r.json())
        .then((j) => showToast(j.error ? j.error : `Notification envoyée (${j.sent})`))
        .catch(() => showToast("Envoi impossible"));
      break;
    case "rdv-prev":
      state.rdvTab.dayOffset--;
      loadRDV(true);
      break;
    case "rdv-next":
      state.rdvTab.dayOffset++;
      loadRDV(true);
      break;
    case "rdv-refresh":
      loadRDV(true);
      break;
    case "rdv-cancel": {
      if (!confirm("Annuler ce rendez-vous ?")) return;
      rdvAdmin({ op: "cancel", id: data.id })
        .then(() => {
          showToast("Rendez-vous annulé");
          loadRDV(true);
        })
        .catch((err) => {
          state.rdvTab.error = String(err.message || err);
          render();
        });
      break;
    }
    case "rdv-noshow": {
      if (!confirm(`${data.name} n'est pas venu ?\n\nSa carte sera débitée de ${data.fee}€ (50 % du prix). Ce débit est définitif.`)) return;
      rdvAdmin({ op: "noshow", id: data.id })
        .then((r) => {
          showToast(`Absence : ${r && r.charged != null ? r.charged : data.fee}€ débités`);
          loadRDV(true);
        })
        .catch((err) => {
          state.rdvTab.error = String(err.message || err);
          loadRDV(true);
        });
      break;
    }
    case "pp-open": {
      const t = state.rdvTab;
      t.pricesOpen = true;
      t.pricesBusy = true;
      render();
      planityPricesCall()
        .then((list) => { t.prices = list; })
        .catch((err) => { t.error = String(err.message || err); t.pricesOpen = false; })
        .finally(() => { t.pricesBusy = false; render(); });
      break;
    }
    case "pp-close":
      state.rdvTab.pricesOpen = false;
      render();
      break;
    case "pp-add":
      readPlanityPriceInputs();
      state.rdvTab.prices = [...(state.rdvTab.prices || []), { name: "", price: "", duration: "" }];
      render();
      break;
    case "pp-del":
      readPlanityPriceInputs();
      state.rdvTab.prices = (state.rdvTab.prices || []).filter((_, i) => i !== Number(data.i));
      render();
      break;
    case "pp-save": {
      const t = state.rdvTab;
      readPlanityPriceInputs();
      t.pricesBusy = true;
      render();
      planityPricesCall(t.prices.filter((p) => String(p.name || "").trim()))
        .then((list) => {
          t.prices = list;
          showToast("Prix Planity enregistrés");
          loadRDV(true);
        })
        .catch((err) => alert(String(err.message || err)))
        .finally(() => { t.pricesBusy = false; render(); });
      break;
    }
    case "rdv-unblock": {
      rdvAdmin({ op: "unblock", id: data.id })
        .then(() => loadRDV(true))
        .catch((err) => {
          state.rdvTab.error = String(err.message || err);
          render();
        });
      break;
    }
    case "rdv-block-day": {
      const who = data.barber === "ALL" ? "le salon" : data.barber;
      if (!confirm(`Fermer ${rdvDayLabel().toLowerCase()} pour ${who} ?`)) return;
      rdvAdmin({ op: "block", barber: data.barber, date: rdvDateISO(), slot: null, reason: "Repos" })
        .then(() => {
          showToast("Journée fermée");
          loadRDV(true);
        })
        .catch((err) => {
          state.rdvTab.error = String(err.message || err);
          render();
        });
      break;
    }
    case "rdv-encaisser": {
      // Clients often take whoever is free, so ask who actually did it
      // (the booked barber is highlighted) before the payment screen.
      // Website prices are already the discounted RDV rate, so the register's
      // own −10% RDV toggle stays off here to avoid discounting twice.
      state.rdvPay = {
        id: data.id,
        barber: data.barber,
        price: data.price === "" || data.price == null ? "" : data.price,
        prepaid: Number(data.prepaid) || 0,
        name: data.name || "",
      };
      state.tab = "register";
      state.view = "rdv-who";
      state.coupon = false;
      state.rdv = false;
      state.entryDate = null;
      render();
      break;
    }
    case "rdv-who": {
      const r = state.rdvPay;
      if (!r) return;
      const pre = Number(r.prepaid) || 0;
      const price = r.price === "" ? NaN : Number(r.price);
      // Already fully paid online: nothing to ask, just who did it.
      if (pre > 0 && (!Number.isFinite(price) || Math.round(price) - pre < 1)) {
        const amt = Math.round(Number.isFinite(price) ? price : pre);
        const ev = prepaidEvent(r.id);
        if (ev) localUpdate(ev.id, { amount: amt, method: "LIGNE", barber: data.barber, prepaid: null, ts: Date.now() });
        else localInsert({ id: rdvSaleId(r.id), type: "entry", barber: data.barber, amount: amt, method: "LIGNE", ts: Date.now(), coupon: false, rdv: false });
        markCashed(r.id);
        showToast(`Enregistré : ${data.barber} ${amt}€ · payé en ligne`);
        state.rdvPay = null;
        state.view = "home";
        state.tab = "rdv";
        render();
        syncNow();
        break;
      }
      state.selectedBarber = data.barber;
      const amt = r.price === "" ? NaN : Math.round(Number(r.price));
      state.amount = Number.isFinite(amt) ? String(amt) : "";
      state.view = state.amount ? "payment" : "amount";
      render();
      break;
    }
    case "rdv-who-back":
      state.rdvPay = null;
      state.view = "home";
      state.tab = "rdv";
      render();
      break;
    case "ext-open": {
      const t = state.rdvTab;
      t.addOpen = true;
      t.addError = "";
      t.addDraft = {};
      render();
      if (!t.prices) {
        planityPricesCall()
          .then((list) => { t.prices = list; })
          .catch(() => { t.prices = []; })
          .finally(render);
      }
      break;
    }
    case "ext-close":
      state.rdvTab.addOpen = false;
      state.rdvTab.addDraft = {};
      render();
      break;
    case "ext-save": {
      const t = state.rdvTab;
      const f = readAddRdv();
      if (!f.name) { t.addError = "Entrez le nom du client."; render(); return; }
      if (!Number.isFinite(f.start)) { t.addError = "Entrez l'heure."; render(); return; }
      const send = (force) =>
        rdvAdmin({ op: "ext-add", ...f, force })
          .then(() => {
            t.addOpen = false;
            t.addDraft = {};
            t.addError = "";
            showToast(`RDV ajouté · ${f.barber} ${slotHHMM(f.start)} · créneau bloqué sur le site`);
            loadRDV(true);
          });
      t.addBusy = true;
      render();
      send(false)
        .catch((err) => {
          const msg = String(err.message || err);
          if (/a déjà/.test(msg) && confirm(msg + "\n\nAjouter quand même ?")) return send(true);
          t.addError = msg;
        })
        .catch((err) => { t.addError = String(err.message || err); })
        .finally(() => { t.addBusy = false; render(); });
      break;
    }
    case "ext-paid": {
      let v = 0;
      if (data.v === "full") {
        v = Number(data.price);
        if (!(v > 0)) {
          const a = prompt("Montant payé en ligne (€) ?");
          if (a == null) return;
          v = Number(String(a).replace(",", "."));
        }
      } else if (data.v === "ask") {
        const half = Number(data.price) > 0 ? (Math.round(Number(data.price) * 50) / 100).toFixed(2) : "";
        const a = prompt("Acompte payé en ligne (€) ?", half);
        if (a == null) return;
        v = Number(String(a).replace(",", "."));
      }
      if (!(v >= 0)) { alert("Montant invalide."); return; }
      state.rdvTab.paidEdit = null;
      const booking = (state.rdvTab.bookings || []).find((x) => x.id === data.id);
      rdvAdmin({ op: "ext-paid", id: data.id, prepaid: v })
        .then(() => {
          syncPrepaidEvent(booking, v);
          syncNow();
          return loadRDV(true);
        })
        .catch((err) => { state.rdvTab.error = String(err.message || err); render(); });
      break;
    }
    case "rdv-uncash": {
      const b = (state.rdvTab.bookings || []).find((x) => x.id === data.id);
      if (!b) return;
      const sale = rdvSaleEvent(b.id);
      const pp = prepaidEvent(b.id);
      if (!confirm(`Annuler l'encaissement de ${b.name || "ce client"} ?` +
        (sale || pp ? " La vente est retirée des Stats." : ""))) return;
      const pre = Number(b.prepaid) || 0;
      if (sale) localDelete(sale.id);
      if (pp) {
        // Back to "paid online, not yet encaissé": only the online part,
        // for the booked barber.
        const price = Number(b.price);
        localUpdate(pp.id, {
          amount: price > 0 && Math.round(price) - pre < 1 ? Math.round(price) : Math.round(pre),
          method: "LIGNE",
          prepaid: null,
          coupon: false,
          rdv: false,
          ts: rdvStartMs(b),
          ...(BARBERS.includes(b.barber) ? { barber: b.barber } : {}),
        });
      }
      b.cashed_at = null;
      render();
      syncNow();
      rdvAdmin({ op: "cashed", id: b.id, undo: true }).catch(() => {});
      showToast(sale || pp
        ? "Encaissement annulé"
        : "Encaissement annulé · supprimez la vente dans Stats (enregistrée avant cette mise à jour)");
      break;
    }
    case "ext-edit-open": {
      const t = state.rdvTab;
      t.editId = data.id;
      t.editDraft = {};
      t.editError = "";
      render();
      if (!t.prices) {
        planityPricesCall()
          .then((list) => { t.prices = list; })
          .catch(() => { t.prices = []; })
          .finally(render);
      }
      break;
    }
    case "ext-edit-close": {
      const t = state.rdvTab;
      t.editId = null;
      t.editDraft = {};
      t.editError = "";
      render();
      break;
    }
    case "ext-edit-save": {
      const t = state.rdvTab;
      const b = (t.bookings || []).find((x) => x.id === data.id);
      if (!b) return;
      const svcVal = (document.getElementById("edit-service") || {}).value || "keep";
      const item = svcVal === "keep" ? null : (t.prices || [])[Number(svcVal)];
      const priceIn = String((document.getElementById("edit-price") || {}).value || "").trim().replace(",", ".");
      const price = priceIn === "" ? null : Number(priceIn);
      if (price != null && !(price >= 0 && price < 1000)) { t.editError = "Prix invalide."; render(); return; }
      const payload = { op: "ext-edit", id: b.id };
      if (item) {
        payload.service = item.name;
        if (item.duration) payload.duration = Number(item.duration);
      }
      if (price != null && (b.price == null || Math.abs(price - Number(b.price)) > 0.004)) payload.price = price;
      if (!payload.service && payload.price == null) { t.editId = null; render(); return; }
      t.editBusy = true;
      t.editError = "";
      render();
      rdvAdmin(payload)
        .then(() => {
          // An online part already recorded in Stats follows a new full price.
          if (payload.price != null && Number(b.prepaid) > 0) {
            syncPrepaidEvent({ ...b, price: payload.price }, Number(b.prepaid));
            syncNow();
          }
          t.editId = null;
          t.editDraft = {};
          showToast(`${b.name} : ${item ? item.name + " · " : ""}${(payload.price ?? Number(b.price)).toFixed(2)}€`);
          return loadRDV(true);
        })
        .catch((err) => { t.editError = String(err.message || err); })
        .finally(() => { t.editBusy = false; render(); });
      break;
    }
    case "ext-paid-edit": {
      const t = state.rdvTab;
      t.paidEdit = t.paidEdit === data.id ? null : data.id;
      render();
      break;
    }
    case "ext-cancel": {
      if (!confirm("Annuler ce rendez-vous ? Le créneau se rouvre sur le site.")) return;
      rdvAdmin({ op: "ext-cancel", id: data.id })
        .then(() => { showToast("Rendez-vous annulé"); loadRDV(true); })
        .catch((err) => { state.rdvTab.error = String(err.message || err); render(); });
      break;
    }
    case "download-pdf":
      generateWeeklyPDF();
      break;
    case "download-monthly-pdf":
      generateMonthlyPDF();
      break;
    case "set-analytics-period":
      state.analytics.period = data.value;
      state.analytics.offset = 0;
      render();
      break;
    case "set-analytics-scope":
      state.analytics.scope = data.value;
      render();
      break;
    case "analytics-prev":
      state.analytics.offset--;
      render();
      break;
    case "analytics-next":
      if (state.analytics.offset < 0) {
        state.analytics.offset++;
        render();
      }
      break;
    case "select-barber":
      state.rdvPay = null;
      state.selectedBarber = data.barber;
      state.amount = "";
      state.coupon = false;
      state.entryDate = null;
      state.rdv = false;
      state.view = "amount";
      render();
      break;
    case "toggle-coupon":
      state.coupon = !state.coupon;
      if (state.coupon) state.rdv = false;
      render();
      break;
    case "toggle-rdv":
      state.rdv = !state.rdv;
      if (state.rdv) state.coupon = false;
      render();
      break;
    case "start-expense":
      state.amount = "";
      state.entryDate = null;
      state.view = "expense-amount";
      render();
      break;
    case "start-acompte":
      state.amount = "";
      state.entryDate = null;
      state.selectedBarber = null;
      state.view = "acompte-barber";
      render();
      break;
    case "start-product":
      state.amount = "";
      state.entryDate = null;
      state.selectedBarber = null;
      state.view = "product-barber";
      render();
      break;
    case "select-product-barber":
      state.selectedBarber = data.barber;
      state.amount = "";
      state.view = "product-amount";
      render();
      break;
    case "confirm-product": {
      const amt = parseInt(state.amount, 10);
      if (!amt || amt <= 0) return;
      state.view = "product-payment";
      render();
      break;
    }
    case "back-product-amount":
      state.view = "product-amount";
      render();
      break;
    case "pay-product": {
      const amt = parseInt(state.amount, 10);
      const method = data.method === "CB" ? "CB" : "ESP";
      if (!amt || amt <= 0) return;
      if (state.editingId) {
        localUpdate(state.editingId, { amount: amt, method });
        showToast(`Product updated: ${amt}€ ${method}`);
        state.editingId = null;
        state.tab = "stats";
      } else {
        const ts = tsFromEntryDate();
        localInsert({
          id: newId(),
          type: "product",
          barber: state.selectedBarber,
          amount: amt,
          method,
          ts,
        });
        showToast(
          `Product sold: ${state.selectedBarber} ${amt}€ ${method}${
            state.entryDate ? " (backdated)" : ""
          }`
        );
      }
      state.view = "home";
      state.amount = "";
      state.selectedBarber = null;
      state.entryDate = null;
      render();
      syncNow();
      break;
    }
    case "select-acompte-barber":
      state.selectedBarber = data.barber;
      state.amount = "";
      state.view = "acompte-amount";
      render();
      break;
    case "confirm-acompte": {
      const amt = parseInt(state.amount, 10);
      if (!amt || amt <= 0) return;
      if (state.editingId) {
        localUpdate(state.editingId, { amount: amt });
        showToast(`Acompte updated: ${amt}€`);
        state.editingId = null;
        state.tab = "stats";
      } else {
        const ts = tsFromEntryDate();
        localInsert({
          id: newId(),
          type: "acompte",
          barber: state.selectedBarber,
          amount: amt,
          ts,
        });
        showToast(
          `Acompte saved: ${state.selectedBarber} ${amt}€${
            state.entryDate ? " (backdated)" : ""
          }`
        );
      }
      state.view = "home";
      state.amount = "";
      state.selectedBarber = null;
      state.entryDate = null;
      render();
      syncNow();
      break;
    }
    case "confirm-expense": {
      const amt = parseInt(state.amount, 10);
      if (!amt || amt <= 0) return;
      if (state.editingId) {
        localUpdate(state.editingId, { amount: amt });
        showToast(`Expense updated: ${amt}€`);
        state.editingId = null;
        state.tab = "stats";
      } else {
        const ts = tsFromEntryDate();
        localInsert({ id: newId(), type: "expense", amount: amt, ts });
        showToast(`Expense saved: ${amt}€${state.entryDate ? " (backdated)" : ""}`);
      }
      state.view = "home";
      state.amount = "";
      state.entryDate = null;
      render();
      syncNow();
      break;
    }
    case "back-home":
      state.rdvPay = null;
      if (state.editingId) {
        state.editingId = null;
        state.tab = "stats";
      }
      state.view = "home";
      state.selectedBarber = null;
      state.amount = "";
      state.coupon = false;
      state.entryDate = null;
      state.rdv = false;
      render();
      break;
    case "back-amount":
      state.view = "amount";
      render();
      break;
    case "key":
      if (data.key === "del") {
        state.amount = state.amount.slice(0, -1);
      } else if (state.amount.length < 5) {
        if (state.amount === "0") state.amount = data.key;
        else state.amount += data.key;
      }
      render();
      break;
    case "confirm-amount":
      if (state.amount && parseInt(state.amount, 10) > 0) {
        state.view = "payment";
        render();
      }
      break;
    case "pay": {
      const rawAmt = parseInt(state.amount, 10);
      if (state.editingId) {
        localUpdate(state.editingId, {
          amount: rawAmt,
          method: data.method,
          coupon: state.coupon,
          rdv: state.rdv,
        });
        showToast(`Updated: ${rawAmt}€ ${data.method}`);
        state.editingId = null;
        state.tab = "stats";
      } else {
        const mult = state.coupon ? 0.8 : state.rdv ? 0.9 : 1;
        const hasDiscount = state.coupon || state.rdv;
        const finalAmt = hasDiscount ? Math.round(rawAmt * mult) : rawAmt;
        const ts = tsFromEntryDate();
        const pre = state.rdvPay && data.method !== "LIGNE" ? Math.min(Number(state.rdvPay.prepaid) || 0, finalAmt) : 0;
        const ppEv = state.rdvPay ? prepaidEvent(state.rdvPay.id) : null;
        if (ppEv) localUpdate(ppEv.id, {
          ts,
          barber: state.selectedBarber,
          amount: finalAmt,
          method: data.method,
          coupon: state.coupon,
          rdv: state.rdv,
          prepaid: pre > 0 ? pre : null,
        });
        else localInsert({
          id: state.rdvPay ? rdvSaleId(state.rdvPay.id) : newId(),
          type: "entry",
          barber: state.selectedBarber,
          amount: finalAmt,
          method: data.method,
          ts,
          coupon: state.coupon,
          rdv: state.rdv,
          ...(pre > 0 ? { prepaid: pre } : {}),
        });
        if (state.rdvPay) markCashed(state.rdvPay.id);
        const tag = state.coupon ? " (−20%)" : state.rdv ? " (RDV −10%)" : "";
        showToast(
          pre > 0
            ? `Enregistré : ${state.selectedBarber} · ${euros(finalAmt - pre)} ${data.method} + ${euros(pre)} en ligne`
            : `Saved: ${state.selectedBarber} ${finalAmt}€ ${data.method}${tag}${
                state.entryDate ? " (backdated)" : ""
              }`
        );
      }
      state.view = "home";
      state.selectedBarber = null;
      state.amount = "";
      state.coupon = false;
      state.rdv = false;
      state.entryDate = null;
      state.rdvPay = null;
      render();
      syncNow();
      break;
    }
    case "checkin": {
      if (checkinToday(data.barber)) return;
      localInsert({ id: newId(), type: "checkin", barber: data.barber, ts: Date.now() });
      showToast(`${data.barber} checked in at ${formatTime(Date.now())}`);
      render();
      syncNow();
      break;
    }
    case "week-prev":
      state.weekOffset--;
      state.selectedDayOffset = null;
      render();
      break;
    case "week-next":
      if (state.weekOffset < 0) {
        state.weekOffset++;
        state.selectedDayOffset = null;
        render();
      }
      break;
    case "set-day":
      state.selectedDayOffset = data.value === "" ? null : parseInt(data.value, 10);
      render();
      break;
    case "caisse-barber":
      state.caisse.barber = data.value;
      render();
      break;
    case "caisse-day-prev":
      state.caisse.dayOffset--;
      render();
      break;
    case "caisse-day-next":
      if (state.caisse.dayOffset < 0) {
        state.caisse.dayOffset++;
        render();
      }
      break;
    case "caisse-mode":
      state.caisse.mode = data.value;
      render();
      break;
    case "delete-entry":
      if (confirm("Delete this entry?")) {
        localDelete(data.id);
        render();
        syncNow();
      }
      break;
    case "edit-entry": {
      if (data.kind === "expense") {
        const exp = state.data.expenses.find((e) => e.id === data.id);
        if (!exp) return;
        state.editingId = exp.id;
        state.amount = String(exp.amount);
        state.tab = "register";
        state.view = "expense-amount";
        render();
        return;
      }
      if (data.kind === "acompte") {
        const ac = state.data.acomptes.find((e) => e.id === data.id);
        if (!ac) return;
        state.editingId = ac.id;
        state.selectedBarber = ac.barber;
        state.amount = String(ac.amount);
        state.tab = "register";
        state.view = "acompte-amount";
        render();
        return;
      }
      if (data.kind === "product") {
        const pr = state.data.products.find((e) => e.id === data.id);
        if (!pr) return;
        state.editingId = pr.id;
        state.selectedBarber = pr.barber;
        state.amount = String(pr.amount);
        state.tab = "register";
        state.view = "product-amount";
        render();
        return;
      }
      const entry = state.data.entries.find((e) => e.id === data.id);
      if (!entry) return;
      state.editingId = entry.id;
      state.selectedBarber = entry.barber;
      state.amount = String(entry.amount);
      state.coupon = !!entry.coupon;
      state.rdv = !!entry.rdv;
      state.tab = "register";
      state.view = "amount";
      render();
      break;
    }
  }
}

rebuildData();
render();
syncNow();
// Keep Neon compute quota minimal:
//  * Only poll when the tab is actually visible.
//  * Skip polling on the Register tab (it shows no shared data; barbers mid-sale
//    don't need remote updates, and every save already triggers an immediate sync).
//  * Every 60s. Visibility change, tab switch to Stats/Caisse/Analytics,
//    mutations, and the "online" event all still trigger syncs immediately.
// Remember what is typed in the "Ajouter un RDV" form, so any redraw
// (a refresh, another phone's change) puts it back.
for (const type of ["input", "change"]) {
  document.addEventListener(type, (ev) => {
    const id = ev.target && ev.target.id;
    const t = state.rdvTab;
    if (id === "edit-service" || id === "edit-price") {
      t.editDraft = t.editDraft || {};
      if (id === "edit-price") {
        t.editDraft.price = ev.target.value;
        return;
      }
      t.editDraft.service = ev.target.value;
      // A prestation from the list brings its price.
      const item = (t.prices || [])[Number(ev.target.value)];
      if (ev.target.value !== "keep" && item && item.price != null && item.price !== "") {
        t.editDraft.price = Number(item.price).toFixed(2);
        const inp = document.getElementById("edit-price");
        if (inp) inp.value = t.editDraft.price;
      }
      return;
    }
    if (!id || !id.startsWith("ext-")) return;
    t.addDraft = t.addDraft || {};
    t.addDraft[id.slice(4)] = ev.target.value;
  });
}
setInterval(() => {
  if (document.hidden) return;
  // On Register, only sync when something is waiting to be sent or the
  // last try failed, so "Offline – will retry" really does retry.
  if (state.tab === "register" && !state.pending.length && state.sync !== "offline") return;
  syncNow();
}, 60000);
// While offline, try again sooner (every 15 s) so it recovers quickly.
setInterval(() => {
  if (document.hidden || state.sync !== "offline") return;
  syncNow();
}, 15000);
window.addEventListener("online", syncNow);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) syncNow();
});
