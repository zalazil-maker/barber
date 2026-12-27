// Barbershop "doorman" — a Cloudflare Worker that safely connects the app to
// the Neon Postgres database. The database password lives ONLY here, as the
// DATABASE_URL secret in the Cloudflare dashboard — never in the app.
//
// It talks to Neon's SQL-over-HTTP endpoint (the same one the official
// @neondatabase/serverless driver uses), so no npm packages or build step.
//
// Routes:
//   GET  /                  counter-app events feed        (unchanged)
//   POST /                  counter-app insert/update/delete (unchanged)
//   GET  /api/config        services, barbers, opening hours
//   GET  /api/availability  free slots for a given date
//   POST /api/book          create a booking
//   POST /api/cancel        customer cancels with their token
//   GET  /api/bookings      admin: list bookings in a date range
//   POST /api/admin         admin: cancel / block / unblock

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// ── Shop configuration ──────────────────────────────────────────────────────
// Services, barbers and opening hours live in the database so the owner can
// edit them from /admin. These constants only seed an empty database on first
// run — after that the tables are the source of truth.
const DEFAULT_BARBERS = ["Momo", "Amine"];

// `price` is the online-booking (RDV) price — the discounted rate customers
// only get by booking here. `planity` is the regular Planity/walk-in rate,
// shown struck through so the saving is visible. Omit `planity` for services
// with no comparable Planity rate.
// `image` is a photograph shown on the tarif card. Paths are served by
// the website (public/cuts/ for the coupes photos, public/tarifs/ for
// the treatment shot).
const DEFAULT_SERVICES = [
  { id: "cheveux", label: "Cheveux", price: 18.0, planity: 20.0, duration: 30, icon: "ico-ciseaux",
    image: "/cuts/classique.jpg",
    description: "Coupe homme soignée, adaptée à votre style. Dégradé, classique ou moderne — le résultat est toujours net." },
  { id: "barbe", label: "Barbe", price: 9.99, planity: 12.0, duration: 30, icon: "ico-rasoir",
    image: "/cuts/barbe.jpg",
    description: "Taille et contours de barbe à la tondeuse et au rasoir, finition serviette chaude. Net, précis, rapide." },
  { id: "both", label: "Cheveux + Barbe", price: 23.99, planity: 26.0, duration: 30, icon: "ico-poteau",
    image: "/cuts/taper.jpg",
    description: "Le combo complet — coupe homme et taille de barbe soignée pour un look parfaitement abouti de la tête aux pieds." },
  { id: "traitement_complet", label: "Le traitement complet !", price: 32.99, planity: null, duration: 60, icon: "ico-poteau",
    image: "/tarifs/traitement.jpg",
    description: "Coupe, barbe, shampooing et soins visage — pensé pour les grandes occasions : mariage, remise de diplôme, vacances, ou simplement pour prendre soin de vous.",
    needsSkinType: true },
];

// Services that were seeded on an earlier deploy and are no longer offered.
// Soft-deleted on startup so history (bookings, invoices) still references
// them without them showing up in the tarif list or the booking form.
const RETIRED_SERVICE_IDS = ["enfant"];

// Products sold at the shop. Prices are optional — the panel lets the owner
// set them later. `image` is a path served by the website (public/products/).
const DEFAULT_PRODUCTS = [
  { id: "hydralift", label: "Hydralift Hyaluron SPF15", brand: "Revuele",
    description: "Crème-fluide hydratante à l'acide hyaluronique — lisse les rides et protège du soleil au quotidien.",
    image: "/products/hydralift.jpg", sort: 10 },
  { id: "vitamine-c", label: "Sérum Vitamine C 15%", brand: "Revuele",
    description: "Éclaircit le teint et uniformise la peau pour un éclat visible dès les premiers jours.",
    image: "/products/vitamine-c.jpg", sort: 20 },
  { id: "niacinamide-serum", label: "Sérum Niacinamide 15%", brand: "Revuele",
    description: "Resserre les pores et équilibre la peau — idéal pour les peaux mixtes à grasses.",
    image: "/products/niacinamide-serum.jpg", sort: 30 },
  { id: "glycolique", label: "Peeling Acide Glycolique", brand: "Revuele",
    description: "Exfolie en douceur et affine le grain de peau — conçu pour les peaux à imperfections.",
    image: "/products/glycolique.jpg", sort: 40 },
  { id: "niacinamide-zinc", label: "Niacinamide + Zinc 3-en-1", brand: "The Doctor",
    description: "Contrôle le sébum et unifie le teint — soin visage jour, nuit et contour des yeux.",
    image: "/products/niacinamide-zinc.jpg", sort: 50 },
  { id: "argan", label: "Crème de nuit Argan Oil", brand: "Revuele",
    description: "Régénère la peau pendant la nuit avec l'huile d'argan — anti-rides et nourrissant pour peaux sèches.",
    image: "/products/argan.jpg", sort: 60 },
  { id: "spf50", label: "Sunprotect SPF 50+", brand: "Revuele",
    description: "Protection très haute contre les UVA et UVB, fini sec — spécialement formulé pour peaux mixtes à grasses.",
    image: "/products/spf50.jpg", sort: 70 },
  { id: "masque-noir", label: "Black Mask Peel-Off", brand: "Revuele",
    description: "Masque au charbon actif qui décolle les points noirs et purifie les pores en profondeur.",
    image: "/products/masque-noir.jpg", sort: 80 },
];

const DEFAULT_SLOT_MIN = 30; // minutes per bookable slot
// The shop opens before this, but online bookings only start here (10:30), so
// the barbers have time to open and take walk-ins first. Slots keep their
// usual :00/:30 times; the earlier ones are simply not offered. Can be
// overridden with a "bookFrom" setting (minutes after midnight).
const DEFAULT_BOOK_FROM_MIN = 10 * 60 + 30;
const MAX_DAYS_AHEAD = 60; // how far in advance customers may book
const MAX_UPCOMING_PER_PHONE = 3; // simple abuse guard

// Opening hours in minutes from midnight, keyed by JS weekday (0 = Sunday).
// A day with `null` is closed.
const DEFAULT_HOURS = {
  0: [600, 1200], // Sunday   10h00 – 20h00
  1: [570, 1200], // Monday    9h30 – 20h00
  2: [570, 1200],
  3: [570, 1200],
  4: [570, 1200],
  5: [570, 1200],
  6: [570, 1200], // Saturday  9h30 – 20h00
};

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // per photo/video
const ALLOWED_MEDIA = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
};

const SHOP_TZ = "Europe/Paris";

// The `events` table predates the coupon/RDV promo columns. Older databases are
// missing them, which makes the counter app's feed fail with
// `column "rdv" does not exist`. Adding them is idempotent, and the flag keeps
// it to one round trip per Worker isolate rather than one per request.
let eventsColumnsReady = false;

// ── Neon compute savings ────────────────────────────────────────────────────
// Neon bills for the time the database is awake, and it only goes back to
// sleep after ~5 idle minutes. Every avoidable query is a wake-up avoided.

// The schema setup (~35 statements) only needs to run once per Worker
// isolate, not on every request. A fresh deploy starts fresh isolates, so new
// defaults added to the constants above still land on the next deploy.
const SCHEMA_VERSION = "2026-12-27a";
let schemaPromise = null;

// Small in-memory cache, per isolate. Cleared on every write that could change
// what it holds (booking, cancel, any /admin change), so the only staleness
// is across isolates, bounded by CACHE_MS.
const CACHE_MS = 60 * 1000;
const memo = new Map();
function memoGet(key) {
  const hit = memo.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  memo.delete(key);
  return undefined;
}
function memoSet(key, value) {
  memo.set(key, { value, exp: Date.now() + CACHE_MS });
  return value;
}

// The promo cron only needs the database while a promo could actually be due:
// appointments start inside opening hours and the promo goes out up to an
// hour before. Outside this Paris-time window it returns without a query, so
// Neon can sleep through the night. Widen it if opening hours move outside
// 08:00–21:00.
const PROMO_CRON_FROM = 7 * 60; // 07:00
const PROMO_CRON_TO = 21 * 60; // 21:00
// The cron fires every 5 minutes; only every third run touches the database.
// The lookahead is 60 minutes, so every appointment is still caught, now
// 45–60 minutes before it starts instead of 55–60.
const PROMO_EVERY_MIN = 15;

// Unsubscribe links must reach this Worker — the website itself has no /api,
// so a link built on SITE_URL 404s. Requests use their own origin; the cron
// has no request, so it falls back to this.
const DEFAULT_API_ORIGIN = "https://barbershop.ezalazil.workers.dev";

// One-off marketing campaigns sent from the RDV tab. Emails go out through
// Resend's batch endpoint, CAMPAIGN_BATCH at a time, so one request stays far
// under Cloudflare's subrequest limit and a daily-quota error only stops the
// current batch. Already-sent addresses are recorded, so resuming never
// emails anyone twice.
const CAMPAIGN_BATCH = 50;
const EMAIL_RE = /^[^@\s]+@[^@\s.]+\.[^@\s]+$/;

// ── Welcome offer & reminder emails ─────────────────────────────────────────
// A visitor leaves their email in the website popup and gets WELCOME_PCT off
// their first booking plus a free face skincare. "First" means the address has
// no confirmed booking here, on the website or through Planity. The discount
// is applied here at booking time, matched on the email, so there is no code
// to type or to leak. The skincare shows on the RDV card through the note.
const WELCOME_PCT = 10;
const WELCOME_NOTE = `Offre bienvenue : −${WELCOME_PCT} % + soin visage offert`;
const SUBSCRIBE_PER_HOUR = 40; // each signup sends one email: caps popup abuse
// Come-back reminder, COMEBACK_DAYS after a website appointment unless the
// customer has booked again. Older appointments (over COMEBACK_MAX_DAYS) are
// skipped, so the first deploy doesn't email the whole history at once.
const COMEBACK_DAYS = 28;
const COMEBACK_MAX_DAYS = 35;
// Unfinished booking: one reminder ABANDON_AFTER_MIN after someone left the
// card step, only if they haven't booked since and the slot is still ahead.
const ABANDON_AFTER_MIN = 40;
const REMINDERS_PER_RUN = 5; // per kind and cron run: stays far under 50 subrequests

// Same rounding as the website, so both show the same price.
function welcomePrice(price) {
  return Math.round(Number(price) * (100 - WELCOME_PCT)) / 100;
}

function welcomeLines(site, unsub) {
  return [
    `Bonjour,`,
    ``,
    `Bienvenue chez Luxury Barber, le barbershop du 11 rue Dumeril à Amiens :`,
    `coupes, dégradés, tailles de barbe et soins du visage.`,
    ``,
    `Votre cadeau de bienvenue :`,
    `  • −${WELCOME_PCT} % sur votre première réservation en ligne`,
    `  • un soin visage offert pendant cette visite`,
    ``,
    `Pour en profiter, réservez sur notre site avec cette adresse email :`,
    `la réduction s'applique automatiquement, sans code.`,
    ``,
    `Réserver : ${site}/#reserver`,
    ``,
    `À très vite,`,
    `L'équipe Luxury Barber`,
    ``,
    `—`,
    `Vous recevez cet email car vous vous êtes inscrit sur luxurybarber80.fr.`,
    `Ne plus recevoir nos emails : ${unsub}`,
  ];
}

function comebackLines(firstName, barber, site, unsub) {
  return [
    firstName ? `Bonjour ${firstName},` : `Bonjour,`,
    ``,
    `Cela fait 4 semaines depuis votre dernier passage chez Luxury Barber${barber ? ` avec ${barber}` : ""}.`,
    `C'est le bon moment pour rafraîchir le dégradé et la barbe avant que ça se voie.`,
    ``,
    `Réservez votre prochain créneau en 30 secondes :`,
    `${site}/#reserver`,
    ``,
    `À bientôt,`,
    `L'équipe Luxury Barber — 11 rue Dumeril, Amiens`,
    ``,
    `—`,
    `Vous recevez cet email car vous avez réservé chez Luxury Barber.`,
    `Ne plus recevoir nos emails : ${unsub}`,
  ];
}

function abandonLines(firstName, label, when, site, unsub) {
  return [
    firstName ? `Bonjour ${firstName},` : `Bonjour,`,
    ``,
    `Vous avez commencé une réservation chez Luxury Barber sans la terminer :`,
    `  ${label}${when ? ` — ${when}` : ""}`,
    ``,
    `Ce rendez-vous n'est pas confirmé. Si vous le souhaitez toujours,`,
    `reprenez la réservation ici (le créneau peut avoir été pris entre-temps) :`,
    `${site}/#reserver`,
    ``,
    `Aucun débit n'est fait en ligne : la carte sert seulement de garantie,`,
    `tout se règle au salon.`,
    ``,
    `L'équipe Luxury Barber — 11 rue Dumeril, Amiens`,
    ``,
    `—`,
    `Ne plus recevoir nos emails : ${unsub}`,
  ];
}

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function unsubUrl(env, origin, email) {
  return (
    `${origin}/api/unsub?e=${encodeURIComponent(b64urlEncode(email))}` +
    `&t=${await unsubToken(env, email)}`
  );
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

function cleanConnString(s) {
  if (!s) return "";
  s = String(s).trim();
  s = s.replace(/^psql\s+/i, ""); // strip leading "psql "
  s = s.replace(/^['"]+|['"]+$/g, ""); // strip surrounding quotes
  s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=/, ""); // strip "DATABASE_URL=" prefix
  s = s.replace(/^['"]+|['"]+$/g, ""); // strip quotes again
  return s.trim();
}

// ── Time helpers ────────────────────────────────────────────────────────────
// The Worker runs in UTC, but "is this slot already in the past?" has to be
// answered in the shop's own timezone or bookings break twice a year.
function shopNow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SHOP_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const p = {};
  for (const part of parts) p[part.type] = part.value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    minutes: (Number(p.hour) % 24) * 60 + Number(p.minute),
  };
}

function isValidDate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

// Weekday of a YYYY-MM-DD string, independent of the server's own timezone.
function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function daysBetween(fromISO, toISO) {
  const a = Date.parse(fromISO + "T00:00:00Z");
  const b = Date.parse(toISO + "T00:00:00Z");
  return Math.round((b - a) / 86400000);
}

function slotsForDate(dateStr, cfg) {
  const hours = cfg.hours[weekdayOf(dateStr)];
  if (!hours || !Array.isArray(hours) || hours.length !== 2) return [];
  const [open, close] = hours;
  const step = cfg.slotMinutes;
  const out = [];
  const from = Number.isInteger(cfg.bookFrom) ? cfg.bookFrom : DEFAULT_BOOK_FROM_MIN;
  for (let t = open; t + step <= close; t += step) {
    if (t >= from) out.push(t);
  }
  return out;
}

function hhmm(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}

function token() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time-ish comparison so the admin key can't be guessed byte by byte.
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ── Input validation ────────────────────────────────────────────────────────
function cleanText(v, max) {
  if (typeof v !== "string") return "";
  return v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function validBooking(body, cfg) {
  const service = cfg.services[body.service] ? body.service : null;
  if (!service) return { error: "Prestation inconnue." };

  const barber = body.barber === "any" || cfg.barbers.includes(body.barber) ? body.barber : null;
  if (!barber) return { error: "Barbier inconnu." };

  if (!isValidDate(body.date)) return { error: "Date invalide." };

  const now = shopNow();
  const ahead = daysBetween(now.date, body.date);
  if (ahead < 0) return { error: "Cette date est déjà passée." };
  if (ahead > MAX_DAYS_AHEAD) return { error: "Réservation trop lointaine." };

  const slot = Number(body.slot);
  if (!Number.isInteger(slot) || !slotsForDate(body.date, cfg).includes(slot)) {
    return { error: "Créneau invalide." };
  }
  if (ahead === 0 && slot <= now.minutes) return { error: "Ce créneau est déjà passé." };

  const name = cleanText(body.name, 80);
  if (name.length < 2) return { error: "Merci d'indiquer votre nom." };

  const phone = cleanText(body.phone, 25);
  if (!/^[+\d][\d\s().-]{5,}$/.test(phone)) return { error: "Numéro de téléphone invalide." };

  // The email is what carries the confirmation and the cancel link, so it is
  // required rather than optional.
  const email = cleanText(body.email, 120);
  if (!email) return { error: "Merci d'indiquer votre email pour recevoir la confirmation." };
  if (!/^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(email)) return { error: "Email invalide." };

  // For services that ask for it (see `needsSkinType` in DEFAULT_SERVICES),
  // the customer's answer is prepended to the note so the barber sees it in
  // one place in the RDV tab.
  let note = cleanText(body.note, 300);
  const skinType = cleanText(body.skinType, 60);
  const svcDef = DEFAULT_SERVICES.find((s) => s.id === service);
  if (skinType && svcDef && svcDef.needsSkinType) {
    note = `Peau : ${skinType}${note ? " — " + note : ""}`.slice(0, 300);
  }

  return { service, barber, date: body.date, slot, name, phone, email, note };
}

// ── Web Push (optional) ─────────────────────────────────────────────────────
// Sends a payload-less push: the notification body is fetched by the service
// worker when it wakes. That deliberately avoids implementing RFC 8291 payload
// encryption, which is where most hand-rolled push code goes wrong.
function b64urlToBytes(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64url(bytes) {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function textToB64url(s) {
  return bytesToB64url(new TextEncoder().encode(s));
}

// Builds the signed VAPID token that proves to the push service we are the
// application server this subscription was created for.
async function vapidAuth(env, audience) {
  const pub = b64urlToBytes(env.VAPID_PUBLIC_KEY); // 65-byte uncompressed point
  if (pub.length !== 65 || pub[0] !== 4) throw new Error("VAPID_PUBLIC_KEY malformed");

  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: bytesToB64url(pub.slice(1, 33)),
    y: bytesToB64url(pub.slice(33, 65)),
    d: String(env.VAPID_PRIVATE_KEY).trim(),
    ext: true,
  };
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );

  const header = textToB64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = textToB64url(
    JSON.stringify({
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: env.VAPID_SUBJECT || "mailto:contact@luxurybarber.fr",
    })
  );
  const signingInput = new TextEncoder().encode(header + "." + body);
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    signingInput
  );
  const jwt = header + "." + body + "." + bytesToB64url(sig);
  return "vapid t=" + jwt + ", k=" + env.VAPID_PUBLIC_KEY;
}

// Pushes a wake-up to every registered device. Returns endpoints the push
// service says are gone, so the caller can drop them.
async function sendPushes(env, subscriptions) {
  const dead = [];
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return dead;

  for (const sub of subscriptions) {
    try {
      const endpoint = String(sub.endpoint);
      const audience = new URL(endpoint).origin;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: await vapidAuth(env, audience),
          TTL: "3600",
          Urgency: "high",
          "Content-Length": "0",
        },
      });
      // 404/410 mean the browser dropped the subscription for good.
      if (res.status === 404 || res.status === 410) dead.push(endpoint);
    } catch (e) {
      // A push failure must never undo a booking that is already saved.
    }
  }
  return dead;
}

// ── Email notification (optional) ───────────────────────────────────────────
// Only fires when RESEND_API_KEY and SHOP_EMAIL are configured; a mail failure
// must never lose a booking that is already committed to the database.
async function sendMail(env, to, subject, lines, extraHeaders) {
  if (!env.RESEND_API_KEY || !to) return;
  try {
    const payload = {
      from: env.MAIL_FROM || "Luxury Barber <onboarding@resend.dev>",
      to: [to],
      subject,
      text: lines.join("\n"),
    };
    if (extraHeaders) payload.headers = extraHeaders;
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    // swallowed on purpose — see comment above
  }
}

// ── Planity sync ────────────────────────────────────────────────────────────
// A Google Apps Script in the shop's Gmail forwards every Planity notification
// to /api/planity/ingest. New bookings appear in the app's RDV tab, push a
// notification and block the overlapping slots on the website; "RDV annulé"
// emails cancel them again. Planity's emails carry no price, so the price comes
// from the editable planity_prices list, matched on the service name.
const PLANITY_PRICES_SEED = [
  { name: "Coupe homme", price: 21.99, duration: 35 },
  { name: "Barbe", price: 10.99, duration: 15 },
  { name: "Visage Transformation + Barbe", price: 14.99, duration: 20 },
  { name: "Le traitement complet !", price: 35.99, duration: 60 },
  { name: "Coupe + Barbe + Soin Visage 2 produit Offre limitée Noël !", price: 22.99, duration: 45 },
  { name: "Coupe Enfant -10 ans", price: 14.99, duration: 30 },
  { name: "Épilation Visage à la Cire", price: 10.99, duration: 20 },
];

// Lower-case, no accents, no emoji or punctuation (except +), single spaces.
function normLabel(v) {
  return String(v || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9+]+/g, " ")
    .trim();
}

const FR_MONTHS = {
  janvier: 1, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6,
  juillet: 7, aout: 8, septembre: 9, octobre: 10, novembre: 11, decembre: 12,
};

// Reads a Planity notification ("RDV …" or "RDV annulé …"). Returns null for
// anything else (exports, newsletters).
function parsePlanityEmail(subject, body) {
  const subj = String(subject || "").replace(/\s+/g, " ").trim();
  const text = String(body || "").replace(/\r/g, "").replace(/\*/g, "");
  if (!/^RDV\b/i.test(subj) || !/Date et heure du RDV/i.test(text)) return null;
  const flat = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const d = flat.match(/Date et heure du RDV:\s*[a-z]+\s+(\d{1,2})\s+([a-z]+)\s+(\d{4})/i);
  if (!d) return null;
  const month = FR_MONTHS[d[2].toLowerCase()];
  if (!month) return null;
  const date = `${d[3]}-${String(month).padStart(2, "0")}-${String(d[1]).padStart(2, "0")}`;
  const field = (label) => {
    const m = text.match(new RegExp("^\\s*" + label + ":\\s*(.*)$", "mi"));
    return m ? m[1].trim() : "";
  };
  const first = field("Pr[ée]nom");
  const last = field("Nom");
  const toMin = (h, m) => Number(h) * 60 + Number(m);
  const lines = [];
  // Long service names get wrapped onto a second line in the text version
  // of the email: glue a "- service" line to its continuation lines until
  // it holds the "de HH:MM à HH:MM" part (and a wrapped "avec Momo").
  const timeRe = /\bde\s+\d{1,2}:\d{2}\s+[àa]\s+\d{1,2}:\d{2}/;
  const joined = [];
  for (const ln of text.split("\n")) {
    const last = joined.length - 1;
    const open = last >= 0 && /^\s*-\s/.test(joined[last]);
    if (open && ln.trim() && !/^\s*-\s/.test(ln) &&
        (!timeRe.test(joined[last]) || (/^\s*avec\s/i.test(ln) && !/\savec\s/i.test(joined[last])))) {
      joined[last] += " " + ln.trim();
    } else {
      joined.push(ln);
    }
  }
  const services = joined.join("\n");
  const re = /^\s*-\s*(.+?)\s+de\s+(\d{1,2}):(\d{2})\s+[àa]\s+(\d{1,2}):(\d{2})(?:\s*\([^)]*\))?(?:\s+avec\s+(.+?))?\s*$/gm;
  let m;
  while ((m = re.exec(services))) {
    lines.push({ label: m[1].replace(/\s+/g, " ").trim(), start: toMin(m[2], m[3]), end: toMin(m[4], m[5]), barber: (m[6] || "").trim() });
  }
  if (!lines.length) {
    const t = subj.match(/de\s+(\d{1,2}):(\d{2})\s+[àa]\s+(\d{1,2}):(\d{2})/);
    if (!t) return null;
    lines.push({ label: "Planity", start: toMin(t[1], t[2]), end: toMin(t[3], t[4]), barber: "" });
  }
  const fallback = lines.length === 1 && lines[0].label === "Planity" && !lines[0].barber;
  return {
    fallback,
    cancel: /^RDV\s+annul/i.test(subj),
    date,
    name: `${first} ${last}`.trim() || "Client Planity",
    email: field("Email"),
    phone: field("T[ée]l[ée]phone"),
    lines,
  };
}

// Fallback when the plain-text part is missing or odd: Planity's HTML is a
// few <p>/<br> blocks, so line breaks are all that matter.
function htmlToText(html) {
  return String(html || "")
    .replace(/<\s*(br|\/p|\/div|\/li|\/tr)[^>]*>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

// "Amin" on Planity is "Amine" in the app: match on either name starting
// with the other. Returns the app's spelling, or the Planity name as-is.
function mapPlanityBarber(raw, barbers) {
  const n = normLabel(raw);
  if (!n) return "?";
  for (const b of barbers) {
    const k = normLabel(b);
    if (k === n || k.startsWith(n) || n.startsWith(k)) return b;
  }
  return String(raw).slice(0, 40);
}

// Exact name first, otherwise the longest list entry contained in the
// label (or containing it), so "Barbe" never wins over "Visage … + Barbe".
function planityPriceFor(label, prices) {
  const n = normLabel(label);
  let best = null;
  for (const p of prices) {
    const k = normLabel(p.name);
    if (!k) continue;
    if (k === n) return p;
    if ((n.includes(k) || k.includes(n)) && (!best || k.length > normLabel(best.name).length)) best = p;
  }
  return best;
}

// ── Card guarantee (Stripe) ─────────────────────────────────────────────────
// When STRIPE_SECRET_KEY is set, a website booking only becomes confirmed once
// the customer has saved a card through Stripe Checkout (setup mode: nothing is
// charged). Until then the slot is held as 'pending' for CARD_HOLD_MIN minutes.
// If the customer doesn't show up, the barber taps "Absent" in the app and the
// saved card is charged NOSHOW_SHARE of the service price. Without the key, bookings are
// confirmed straight away, exactly as before.
//
// Rules agreed with the shop:
//   - cancelling through the link is free up to 3 h before the appointment;
//     a later cancellation is charged like a no-show, at the moment it's made;
//   - the customer may move the appointment once, up to 3 h before;
//   - no-show: half the service price charged on the saved card.
const NOSHOW_SHARE = 0.5;

function noShowFeeCents(price) {
  return Math.round(Number(price) * 100 * NOSHOW_SHARE);
}
const CARD_HOLD_MIN = 35; // Stripe Checkout sessions last at least 30 min
const FREE_CANCEL_MIN_MINUTES = 3 * 60;
const RESCHEDULE_MIN_MINUTES = 3 * 60;

function eurosFromCents(cents) {
  return (Number(cents) / 100).toFixed(2).replace(".", ",") + " €";
}

// Minutes from now (shop time) until an appointment; negative once it started.
function minutesUntil(slotDate, slotMin) {
  const now = shopNow();
  return daysBetween(now.date, String(slotDate).slice(0, 10)) * 1440 + Number(slotMin) - now.minutes;
}

// Stripe takes form-encoded bodies with bracketed keys for nested objects.
function stripeForm(obj, prefix, out) {
  out = out || new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) {
    if (v == null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") stripeForm(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

const STRIPE_API_VERSION = "2025-03-31.basil";

async function stripeApi(env, method, path, params, idempotencyKey) {
  const headers = {
    Authorization: "Bearer " + env.STRIPE_SECRET_KEY,
    "Content-Type": "application/x-www-form-urlencoded",
    // Pin the API version this code was written against: new Stripe accounts
    // default to the latest version, which rejects payment_method_types on
    // Checkout Sessions (and may change other fields we rely on).
    "Stripe-Version": STRIPE_API_VERSION,
  };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch("https://api.stripe.com/v1" + path, {
    method,
    headers,
    body: params ? stripeForm(params).toString() : undefined,
  });
  let data = {};
  try {
    data = await res.json();
  } catch (e) {}
  return { ok: res.ok, status: res.status, data };
}

// Checks the Stripe-Signature header (t=…,v1=…) against the raw request body.
async function stripeSignatureOk(rawBody, header, secret) {
  if (!header || !secret) return false;
  let t = "";
  const sigs = [];
  for (const part of String(header).split(",")) {
    const [k, v] = part.split("=");
    if (k === "t") t = v;
    else if (k === "v1" && v) sigs.push(v);
  }
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false; // replay guard
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${rawBody}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((s) => safeEqual(s, hex));
}

// ── Marketing email ─────────────────────────────────────────────────────────
// Sent alongside the confirmation. French law (art. L34-5 CPCE) allows this to
// an existing customer for similar services, provided they were told when the
// address was collected and every message carries a working opt-out — hence
// the notice on the booking form and the unsubscribe link below.
function b64urlEncode(s) {
  return btoa(unescape(encodeURIComponent(s)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return decodeURIComponent(escape(atob(s)));
}

// Signed with ADMIN_KEY so nobody can unsubscribe someone else's address.
// The imported key is reused, since a campaign batch signs 50 links at once.
let unsubKey = null;
let unsubKeySecret = null;
async function unsubToken(env, email) {
  const secret = String(env.ADMIN_KEY || "lb");
  if (!unsubKey || unsubKeySecret !== secret) {
    unsubKey = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    unsubKeySecret = secret;
  }
  const key = unsubKey;
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(email.toLowerCase()));
  return bytesToB64url(sig).slice(0, 32);
}

// Subject leads with the reminder, because that is the part the customer
// actually needs an hour before — the offer rides along behind it.
const PROMO_SUBJECT = "Votre RDV dans 1h — et notre nouveau Rituel Luxe Visage & Barbe ✂️";

function promoLines(firstName, when) {
  return [
    `Bonjour ${firstName},`,
    ``,
    when ? `Votre rendez-vous est dans une heure — ${when}.` : `Votre rendez-vous est dans une heure.`,
    ``,
    `Merci pour votre confiance et votre réservation chez Luxury Barber.`,
    ``,
    `Nous avons le plaisir de vous annoncer notre nouveau soin signature :`,
    `le Rituel Luxe Visage & Barbe.`,
    ``,
    `Une expérience complète qui va au-delà de la simple coupe :`,
    ``,
    `  • Coupe et taille de barbe soignées`,
    `  • Shampooing et soin capillaire`,
    `  • Exfoliation du visage`,
    `  • Application de soins visage premium (sérums vitamine C, niacinamide, hydratation)`,
    ``,
    `Un moment de détente et de soin pensé pour les hommes qui veulent prendre`,
    `soin de leur peau autant que de leur style.`,
    ``,
    `Nous proposons également une sélection de produits de soin à emporter,`,
    `avec des conseils d'utilisation clairs pour prolonger les résultats à la maison.`,
    ``,
    `Envie d'essayer ? Parlez-en à votre barbier lors de votre prochain passage —`,
    `il vous présentera le rituel et vous orientera vers ce qui convient le mieux`,
    `à votre peau.`,
    ``,
    `À très bientôt,`,
    `L'équipe Luxury Barber`,
    `11 rue Duméril, 80000 Amiens`,
    `@luxurybarber80`,
  ];
}

// Builds the database query function. Lifted out of fetch() so the cron
// handler can use it too.
function makeQuery(env) {
  const connectionString = cleanConnString(env.DATABASE_URL);
  if (!connectionString) throw new Error("DATABASE_URL secret is not set");

  // Derive Neon's SQL-over-HTTP endpoint from the connection string host,
  // exactly how the Neon serverless driver does it.
  let host;
  try {
    host = new URL(connectionString).hostname;
  } catch (e) {
    const m = connectionString.match(/@([^/:?]+)/);
    if (m) host = m[1];
  }
  if (!host) throw new Error("Bad DATABASE_URL format");

  const sqlUrl = "https://" + host.replace(/^[^.]+\./, "api.") + "/sql";

  return async function q(query, params = []) {
    const r = await fetch(sqlUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Neon-Connection-String": connectionString,
      },
      body: JSON.stringify({ query, params }),
    });
    const text = await r.text();
    if (!r.ok) throw new Error("DB " + r.status + ": " + text);
    return text ? JSON.parse(text) : { rows: [] };
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS });
    }

    let q;
    try {
      q = makeQuery(env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }

    // Runs the schema setup once per isolate; concurrent callers share the
    // same promise. A failure resets it so the next request retries.
    function ensureSchema() {
      if (!schemaPromise) {
        schemaPromise = runSchema().catch((e) => {
          schemaPromise = null;
          throw e;
        });
      }
      return schemaPromise;
    }

    // Creates the booking tables on first use so there is no manual SQL step.
    // The partial unique index is what actually makes double-booking
    // impossible, even if two customers tap "confirmer" at the same instant.
    // Cloudflare allows 50 outbound calls per request and every query is one,
    // so the setup below must stay well under that. It runs in full only when
    // SCHEMA_VERSION changes; otherwise a cold start costs a single query.
    // Bump SCHEMA_VERSION whenever the setup or the default lists change.
    async function runSchema() {
      try {
        const v = await q("select value from settings where key = 'schema_version'");
        if ((v.rows || [])[0]?.value === SCHEMA_VERSION) return;
      } catch (e) {
        // Fresh database (no settings table yet): run the full setup.
      }
      await migrateSchema();
      await q(
        `insert into settings (key, value) values ('schema_version', $1)
         on conflict (key) do update set value = excluded.value`,
        [SCHEMA_VERSION]
      );
    }

    // A text[] parameter in Postgres' own literal form ({"a","b"}), which
    // Neon's HTTP endpoint accepts like any other string.
    const pgArray = (list) => "{" + list.map((v) => '"' + String(v).replace(/["\\]/g, "\\$&") + '"').join(",") + "}";

    // One multi-row insert instead of one query per row.
    function insertRows(table, cols, rows, suffix) {
      if (!rows.length) return Promise.resolve({ rows: [] });
      const params = [];
      const tuples = rows.map((r) => "(" + r.map((v) => { params.push(v); return "$" + params.length; }).join(",") + ")");
      return q(`insert into ${table} (${cols}) values ${tuples.join(",")} ${suffix}`, params);
    }

    async function migrateSchema() {
      await q(
        `create table if not exists bookings (
           id text primary key,
           barber text not null,
           service text not null,
           price numeric(6,2) not null,
           slot_date date not null,
           slot_min int not null,
           duration_min int not null default 30,
           name text not null,
           phone text not null,
           email text,
           note text,
           status text not null default 'confirmed',
           cancel_token text not null,
           created_at timestamptz not null default now(),
           cancelled_at timestamptz
         )`
      );
      await q(
        `create unique index if not exists bookings_slot_uniq
           on bookings (barber, slot_date, slot_min) where status = 'confirmed'`
      );
      // Card guarantee (see "Card guarantee" above). A 'pending' booking holds
      // its slot while the customer enters a card, so the lock covers both.
      await q("alter table bookings add column if not exists payment_status text not null default 'none'");
      await q("alter table bookings add column if not exists stripe_session text");
      await q("alter table bookings add column if not exists stripe_payment_intent text");
      await q("alter table bookings add column if not exists hold_until timestamptz");
      await q("alter table bookings add column if not exists rescheduled_at timestamptz");
      await q("alter table bookings add column if not exists stripe_customer text");
      await q("alter table bookings add column if not exists stripe_payment_method text");
      await q("alter table bookings add column if not exists noshow_at timestamptz");
      await q(
        `create unique index if not exists bookings_slot_active_uniq
           on bookings (barber, slot_date, slot_min) where status in ('confirmed', 'pending')`
      );
      // Editable shop configuration. Seeded from the constants above the first
      // time it runs, then owned by /admin.
      await q(
        `create table if not exists services (
           id text primary key,
           label text not null,
           price numeric(6,2) not null,
           planity numeric(6,2),
           duration int not null default 30,
           icon text,
           description text,
           sort int not null default 0,
           active boolean not null default true
         )`
      );
      await q("alter table services add column if not exists description text");
      await q("alter table services add column if not exists image text");
      // barbers.id holds the name, because events.barber and bookings.barber
      // already store names — keeping them equal avoids migrating history.
      await q(
        `create table if not exists barbers (
           id text primary key,
           name text not null,
           photo_key text,
           sort int not null default 0,
           active boolean not null default true
         )`
      );
      await q(
        `create table if not exists settings (
           key text primary key,
           value text not null
         )`
      );
      // Products sold at the shop. Prices are optional; when null the card
       // just shows the product without any "€" line.
      await q(
        `create table if not exists products (
           id text primary key,
           label text not null,
           brand text,
           description text,
           image text,
           price numeric(6,2),
           sort int not null default 0,
           active boolean not null default true,
           created_at timestamptz not null default now()
         )`
      );

      await insertRows(
        "products", "id,label,brand,description,image,price,sort",
        DEFAULT_PRODUCTS.map((p) => [p.id, p.label, p.brand, p.description, p.image, p.price ?? null, p.sort]),
        "on conflict (id) do nothing"
      );

      await q(
        `create table if not exists media (
           id text primary key,
           kind text not null,
           r2_key text not null,
           mime text,
           caption text,
           sort int not null default 0,
           created_at timestamptz not null default now()
         )`
      );

      // Insert any default service the database is missing. `on conflict do
       // nothing` keeps existing edits — this is only a top-up, so a price
       // the owner changed via /admin is not clobbered. Runs every startup
       // so a new default added later actually lands.
      await insertRows(
        "services", "id,label,price,planity,duration,icon,description,image,sort",
        DEFAULT_SERVICES.map((s, i) => [s.id, s.label, s.price, s.planity, s.duration, s.icon, s.description, s.image || null, i]),
        "on conflict (id) do nothing"
      );
      // Backfill the image on rows seeded before that column existed — only
      // when the current value is null, so a photo set from /admin is kept.
      {
        const withImage = DEFAULT_SERVICES.filter((x) => x.image);
        if (withImage.length) {
          await q(
            `update services s set image = v.image
             from unnest($1::text[], $2::text[]) as v(id, image)
             where s.id = v.id and s.image is null`,
            [pgArray(withImage.map((x) => x.id)), pgArray(withImage.map((x) => x.image))]
          );
        }
      }
      // Retire services that used to be defaults but aren't offered anymore.
      // Soft-delete so past bookings still resolve their label.
      if (RETIRED_SERVICE_IDS.length) {
        await q("update services set active=false where id = any($1::text[]) and active=true", [pgArray(RETIRED_SERVICE_IDS)]);
      }
      // Same top-up pattern as services: insert any missing default without
       // overwriting an existing row.
      await insertRows(
        "barbers", "id,name,sort",
        DEFAULT_BARBERS.map((b, i) => [b, b, i]),
        "on conflict (id) do nothing"
      );

      // Records when the pre-appointment promo went out, so the cron handler
      // sends it exactly once per booking.
      await q("alter table bookings add column if not exists promo_sent_at timestamptz");
      await q(
        `create table if not exists marketing_optout (
           email text primary key,
           created_at timestamptz not null default now()
         )`
      );
      // One row per address a campaign reached; the primary key is what
      // guarantees nobody gets the same campaign twice.
      await q(
        `create table if not exists campaign_sends (
           campaign text not null,
           email text not null,
           sent_at timestamptz not null default now(),
           primary key (campaign, email)
         )`
      );
      await q(
        `create table if not exists push_subscriptions (
           endpoint text primary key,
           label text,
           created_at timestamptz not null default now()
         )`
      );
      await q(
        `create table if not exists blocked_slots (
           id text primary key,
           barber text not null,
           slot_date date not null,
           slot_min int,
           reason text,
           created_at timestamptz not null default now()
         )`
      );
      await q(
        `create table if not exists planity_bookings (
           id text primary key,
           barber text not null,
           service text not null,
           price numeric(6,2),
           slot_date date not null,
           start_min int not null,
           end_min int not null,
           name text not null,
           phone text,
           email text,
           status text not null default 'confirmed',
           created_at timestamptz not null default now(),
           cancelled_at timestamptz
         )`
      );
      await q(
        `create table if not exists planity_prices (
           name text primary key,
           price numeric(6,2),
           duration int,
           sort int not null default 0
         )`
      );
      // 'planity' rows come from the Gmail script; 'direct' rows are clients
      // who booked by phone or message and were added from the counter app.
      // prepaid = what the client already paid online (Planity), null = nothing.
      // cashed_at: set when the booking was paid at the counter (Encaisser),
      // so the card shows "Encaissé" and nobody records the same client twice.
      await q(
        `alter table planity_bookings
           add column if not exists source text not null default 'planity',
           add column if not exists prepaid numeric(6,2),
           add column if not exists cashed_at timestamptz,
           add column if not exists edited_at timestamptz`
      );
      await q("alter table bookings add column if not exists cashed_at timestamptz");
      // Email funnel (see "Welcome offer" at the top): website signups, the
      // welcome discount on a first booking, and the two reminder emails.
      await q(
        `create table if not exists subscribers (
           email text primary key,
           created_at timestamptz not null default now()
         )`
      );
      await q(
        `alter table bookings
           add column if not exists welcome_offer boolean not null default false,
           add column if not exists comeback_sent_at timestamptz,
           add column if not exists abandon_sent_at timestamptz`
      );
      const pp = await q("select count(*)::int as n from planity_prices");
      if (!Number((pp.rows || [{}])[0]?.n || 0)) {
        await insertRows(
          "planity_prices", "name,price,duration,sort",
          PLANITY_PRICES_SEED.map((p, i) => [p.name, p.price, p.duration, i]),
          "on conflict do nothing"
        );
      }
      // Lists seeded by the first version (child cut without a price) get
      // the prices from the Planity admin page.
      const kid = await q("update planity_prices set price = 14.99 where name = 'Coupe Enfant -10 ans' and price is null returning name");
      if ((kid.rows || []).length) {
        await q(
          "insert into planity_prices (name, price, duration, sort) values ('Épilation Visage à la Cire', 10.99, 20, 99) on conflict do nothing"
        );
        await q("update planity_bookings set price = 14.99 where price is null and service ilike 'Coupe Enfant%'");
      }
    }

    // Brings an older `events` table up to date. Both statements are no-ops
    // once the columns exist, and neither touches existing rows.
    async function ensureEventsColumns() {
      if (eventsColumnsReady) return;
      await q("alter table events add column if not exists coupon boolean not null default false");
      await q("alter table events add column if not exists rdv boolean not null default false");
      // Part of the price already paid online (a Planity deposit); the rest
      // was paid with `method`. Null when nothing was prepaid.
      await q("alter table events add column if not exists prepaid numeric");
      eventsColumnsReady = true;
    }

    // Reads the live shop configuration. Everything downstream — availability,
    // validation, pricing — goes through this rather than the constants, so an
    // edit in /admin takes effect on the next request.
    async function loadConfig() {
      const cached = memoGet("config");
      if (cached) return cached;
      return memoSet("config", await readConfig());
    }

    async function readConfig() {
      await ensureSchema();
      const [svc, barb, set, prod] = await Promise.all([
        q("select id,label,price,planity,duration,icon,description,image,sort from services where active order by sort, label"),
        q("select id,name,photo_key,sort from barbers where active order by sort, name"),
        q("select key,value from settings"),
        q("select id,label,brand,description,image,price,sort from products where active order by sort, label"),
      ]);

      const services = {};
      for (const r of svc.rows || []) {
        services[r.id] = {
          label: r.label,
          price: Number(r.price),
          planity: r.planity == null ? null : Number(r.planity),
          duration: Number(r.duration) || DEFAULT_SLOT_MIN,
          icon: r.icon || null,
          image: r.image || null,
          desc: r.description || "",
        };
      }

      const barberRows = barb.rows || [];
      const barbers = barberRows.map((r) => r.id);
      const barberInfo = barberRows.map((r) => ({
        name: r.name || r.id,
        id: r.id,
        photo: r.photo_key ? "/api/media/" + r.photo_key : null,
      }));

      const settings = {};
      for (const r of set.rows || []) {
        try {
          settings[r.key] = JSON.parse(r.value);
        } catch (e) {}
      }

      // Which services want an extra "skin type" field on the booking form.
      // Kept alongside the service so the site can render the field without
      // needing a hardcoded id.
      const skinTypeServices = DEFAULT_SERVICES
        .filter((s) => s.needsSkinType)
        .map((s) => s.id);

      const products = (prod.rows || []).map((r) => ({
        id: r.id,
        label: r.label,
        brand: r.brand || null,
        description: r.description || "",
        image: r.image || null,
        price: r.price == null ? null : Number(r.price),
        sort: Number(r.sort),
      }));

      return {
        services,
        barbers,
        barberInfo,
        products,
        skinTypeServices,
        hours: settings.hours || DEFAULT_HOURS,
        slotMinutes: Number(settings.slotMinutes) || DEFAULT_SLOT_MIN,
        bookFrom: Number.isInteger(settings.bookFrom) ? settings.bookFrom : DEFAULT_BOOK_FROM_MIN,
      };
    }

    async function saveSetting(key, value) {
      await q(
        `insert into settings (key,value) values ($1,$2)
         on conflict (key) do update set value = excluded.value`,
        [key, JSON.stringify(value)]
      );
    }

    function requireAdmin(body) {
      const expected = env.ADMIN_KEY;
      if (!expected) return "ADMIN_KEY secret is not set";
      if (!safeEqual(String(body.key || ""), expected)) return "Code administrateur invalide";
      return null;
    }

    const SITE = env.SITE_URL || "https://luxurybarber80.fr";
    const stripeOn = !!env.STRIPE_SECRET_KEY;

    // Link in every customer email: opens the booking on the website, where
    // the customer can cancel or move it.
    function manageUrl(id, tok) {
      return `${SITE}/?rdv=${encodeURIComponent(id)}&token=${encodeURIComponent(tok)}#reserver`;
    }

    function policyLines(row) {
      if (!["card", "charged", "charge_failed"].includes(row.payment_status)) return [];
      return [
        ``,
        `Carte enregistrée : aucun débit aujourd'hui, tout se règle au salon.`,
        `Annulation gratuite en un clic jusqu'à 3 h avant le rendez-vous.`,
        `En cas d'absence ou d'annulation moins de 3 h avant, ${eurosFromCents(noShowFeeCents(row.price))} (50 % du prix) seront débités sur cette carte.`,
        `Changement de créneau possible une fois, jusqu'à 3 h avant.`,
      ];
    }

    // Push to the barbers' phones + email to the shop + confirmation to the
    // customer. Failures are swallowed: the booking is already saved.
    async function notifyBooked(row, kind) {
      const cfg = await loadConfig();
      const svc = cfg.services[row.service] || { label: row.service, price: Number(row.price) };
      const date = String(row.slot_date).slice(0, 10);
      const when = `${date} à ${hhmm(Number(row.slot_min))}`;
      try {
        const subs = await q("select endpoint from push_subscriptions");
        const dead = await sendPushes(env, subs.rows || []);
        for (const e of dead) await q("delete from push_subscriptions where endpoint = $1", [e]);
      } catch (e) {}
      const moved = kind === "moved";
      await sendMail(env, env.SHOP_EMAIL, `${moved ? "RDV déplacé" : "Nouveau RDV"} — ${row.name} — ${when}`, [
        moved ? `Rendez-vous déplacé par le client` : `Nouveau rendez-vous en ligne`,
        ``,
        `Barbier    : ${row.barber}`,
        `Prestation : ${svc.label} (${Number(row.price).toFixed(2)} €)`,
        row.payment_status === "card" ? `Garantie   : carte enregistrée (${eurosFromCents(noShowFeeCents(row.price))} si absence)` : ``,
        `Quand      : ${when}`,
        `Client     : ${row.name}`,
        `Téléphone  : ${row.phone}`,
        row.email ? `Email      : ${row.email}` : ``,
        row.note ? `Note       : ${row.note}` : ``,
      ]);
      if (row.email) {
        await sendMail(
          env,
          row.email,
          `${moved ? "Rendez-vous modifié" : "Votre rendez-vous chez Luxury Barber"} — ${when}`,
          [
            `Bonjour ${row.name},`,
            ``,
            moved ? `Votre rendez-vous a bien été déplacé :` : `Votre rendez-vous est confirmé :`,
            ``,
            `  ${svc.label} — ${Number(row.price).toFixed(2)} €`,
            `  Avec ${row.barber}`,
            `  Le ${date} à ${hhmm(Number(row.slot_min))}`,
            ...policyLines(row),
            ``,
            `Luxury Barber — 11 Rue Dumeril, 80000 Amiens`,
            ``,
            `Gérer mon rendez-vous (annuler ou changer de créneau) :`,
            manageUrl(row.id, row.cancel_token),
          ]
        );
      }
    }

    // Marks a booking confirmed once its card is saved. Safe to call several
    // times (the webhook and the customer's return page may both arrive):
    // only the call that actually flips the row sends the notifications.
    async function confirmCard(id, setupIntentId) {
      let pm = null;
      if (setupIntentId) {
        const si = await stripeApi(env, "GET", "/setup_intents/" + encodeURIComponent(setupIntentId));
        if (si.ok) pm = typeof si.data.payment_method === "string" ? si.data.payment_method : si.data.payment_method && si.data.payment_method.id;
      }
      if (!pm) return null;
      let res;
      try {
        res = await q(
          `update bookings set status = 'confirmed', payment_status = 'card',
                  stripe_payment_method = $2, hold_until = null
           where id = $1 and status in ('pending', 'expired') and payment_status = 'pending'
           returning *`,
          [String(id || ""), pm]
        );
      } catch (e) {
        // The hold lapsed and someone else took the slot meanwhile. Nothing
        // was charged, so the booking simply stays expired.
        memo.clear();
        return null;
      }
      const row = (res.rows || [])[0];
      memo.clear();
      if (row) await notifyBooked(row, "new");
      return row || null;
    }

    // Removes the saved card from Stripe when it can no longer be needed.
    async function forgetCard(row) {
      if (row && row.stripe_payment_method && stripeOn) {
        await stripeApi(env, "POST", `/payment_methods/${encodeURIComponent(row.stripe_payment_method)}/detach`);
      }
    }

    // Charges the no-show fee on the card saved at booking (absence, or a
    // cancellation less than 3 h before). One charge per booking at most:
    // Stripe's idempotency key makes a repeated call return the same payment.
    async function chargeNoShow(row, reason) {
      const when = `${String(row.slot_date).slice(0, 10)} à ${hhmm(Number(row.slot_min))}`;
      const pi = await stripeApi(
        env,
        "POST",
        "/payment_intents",
        {
          amount: noShowFeeCents(row.price),
          currency: "eur",
          customer: row.stripe_customer,
          payment_method: row.stripe_payment_method,
          off_session: "true",
          confirm: "true",
          description: `${reason === "late-cancel" ? "Annulation tardive" : "Absence"} au rendez-vous du ${when} — Luxury Barber`,
          metadata: { booking_id: row.id, reason },
        },
        "noshow-" + row.id
      );
      const ok = pi.ok && pi.data.status === "succeeded";
      return { ok, why: ok ? "" : (pi.data.error && pi.data.error.message) || pi.data.status || "refusé", when };
    }

    async function bookingRow(id, tok) {
      const r = await q("select * from bookings where id = $1 and cancel_token = $2", [
        String(id || ""),
        String(tok || ""),
      ]);
      return (r.rows || [])[0] || null;
    }

    // Welcome offer: signed up through the popup and never had a confirmed
    // booking, here or on Planity (see WELCOME_PCT at the top).
    // One welcome offer per person: the email must be signed up, and
    // neither that email nor (when given) that phone number may have a
    // kept booking already, here or on Planity. (A booking left at the card
    // step doesn't count; /api/book drops it when they book again.)
    async function welcomeEligible(email, phone) {
      const e = String(email || "").trim().toLowerCase();
      if (!EMAIL_RE.test(e)) return false;
      const digits = String(phone || "").replace(/\D/g, "");
      const tel = digits.length >= 9 ? digits.slice(-9) : "";
      const r = await q(
        `select exists (select 1 from subscribers where email = $1)
            and not exists (select 1 from bookings
                             where (lower(email) = $1
                                    or ($2 <> '' and right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 9) = $2))
                               and status = 'confirmed')
            and not exists (select 1 from planity_bookings
                             where (lower(email) = $1
                                    or ($2 <> '' and right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 9) = $2))
                               and status = 'confirmed')
            as ok`,
        [e, tel]
      );
      return !!((r.rows || [])[0] || {}).ok;
    }

    // What the website needs to show the "manage my booking" screen.
    async function bookingInfo(row) {
      const cfg = await loadConfig();
      const svc = cfg.services[row.service];
      const mins = minutesUntil(row.slot_date, row.slot_min);
      const moved = !!row.rescheduled_at;
      const live = row.status === "confirmed";
      return {
        id: row.id,
        status: row.status,
        payment: row.payment_status,
        service: svc ? svc.label : row.service,
        serviceId: row.service,
        barber: row.barber,
        name: row.name,
        date: String(row.slot_date).slice(0, 10),
        time: hhmm(Number(row.slot_min)),
        slot: Number(row.slot_min),
        price: Number(row.price),
        cardSaved: row.payment_status === "card",
        noShowFee: noShowFeeCents(row.price) / 100,
        rescheduled: moved,
        minutesLeft: mins,
        canCancel: live && mins > 0,
        // Cancelling now would cost the no-show fee (card saved, under 3 h).
        lateCancel: live && mins > 0 && mins < FREE_CANCEL_MIN_MINUTES && row.payment_status === "card",
        canReschedule: live && !moved && mins >= RESCHEDULE_MIN_MINUTES,
      };
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // Writes that can change cached config or availability. The cache is
    // dropped after they finish so this isolate never serves stale data.
    const invalidates =
      request.method === "POST" &&
      (path === "/api/book" ||
        path === "/api/cancel" ||
        path === "/api/reschedule" ||
        path === "/api/stripe/webhook" ||
        path === "/api/planity/ingest" ||
        path === "/api/admin" ||
        path.startsWith("/api/admin/"));

    try {
    try {
      // ── Booking API ────────────────────────────────────────────────────
      if (path.startsWith("/api/")) {
        if (path === "/api/config") {
          let gallery = memoGet("gallery");
          const cfg = await loadConfig();
          if (!gallery) {
            const g = await q(
              "select id, kind, r2_key, caption from media order by sort, created_at desc limit 60"
            );
            gallery = memoSet("gallery", g.rows || []);
          }
          const res = json({
            barbers: cfg.barbers,
            barberInfo: cfg.barberInfo,
            services: cfg.services,
            products: cfg.products,
            skinTypeServices: cfg.skinTypeServices,
            slotMinutes: cfg.slotMinutes,
            maxDaysAhead: MAX_DAYS_AHEAD,
            // Share of the price charged on the saved card for a no-show
            // (0 = no card asked when booking).
            noShowShare: stripeOn ? NOSHOW_SHARE : 0,
            hours: cfg.hours,
            today: shopNow().date,
            media: gallery.map((m) => ({
              id: m.id,
              kind: m.kind,
              url: "/api/media/" + m.r2_key,
              caption: m.caption,
            })),
          });
          // Lets a visitor's browser reuse it while they click around the site.
          res.headers.set("Cache-Control", "public, max-age=60");
          return res;
        }

        // Public: serve an uploaded photo or video out of R2.
        if (path.startsWith("/api/media/")) {
          if (!env.MEDIA) return json({ error: "Stockage non configuré." }, 503);
          const key = decodeURIComponent(path.slice("/api/media/".length));
          const obj = await env.MEDIA.get(key);
          if (!obj) return json({ error: "Introuvable." }, 404);
          const headers = new Headers(CORS);
          headers.set("Content-Type", obj.httpMetadata?.contentType || "application/octet-stream");
          headers.set("Cache-Control", "public, max-age=31536000, immutable");
          if (obj.size != null) headers.set("Content-Length", String(obj.size));
          return new Response(obj.body, { headers });
        }

        if (path === "/api/availability") {
          const date = url.searchParams.get("date");
          if (!isValidDate(date)) return json({ error: "Date invalide." }, 400);

          const now = shopNow();
          const ahead = daysBetween(now.date, date);
          if (ahead < 0 || ahead > MAX_DAYS_AHEAD) {
            return json({ date, closed: true, barbers: {} });
          }

          const cfg = await loadConfig();
          const all = slotsForDate(date, cfg);
          if (!all.length) return json({ date, closed: true, barbers: {} });

          // Bookings and blocks for the day in one round trip instead of two.
          let dayRows = memoGet("avail:" + date);
          if (!dayRows) {
            const r = await q(
              `select 'b' as k, barber, slot_min from bookings
                 where slot_date = $1
                   and (status = 'confirmed' or (status = 'pending' and hold_until > now()))
               union all
               select 'x' as k, barber, slot_min from blocked_slots
                 where slot_date = $1
               union all
               select 'p' as k, barber, start_min * 10000 + end_min from planity_bookings
                 where slot_date = $1 and status = 'confirmed'`,
              [date]
            );
            dayRows = memoSet("avail:" + date, r.rows || []);
          }
          const takenRows = dayRows.filter((r) => r.k === "b");
          const blockedRows = dayRows.filter((r) => r.k === "x");
          // Planity bookings: start and end packed as start*10000+end. A grid
          // slot is taken when it overlaps the appointment at all.
          const planityRows = dayRows.filter((r) => r.k === "p");

          const out = {};
          for (const b of cfg.barbers) {
            const busy = new Set();
            for (const r of takenRows) {
              if (r.barber === b) busy.add(Number(r.slot_min));
            }
            let wholeDayOff = false;
            for (const r of blockedRows) {
              if (r.barber !== b && r.barber !== "ALL") continue;
              if (r.slot_min == null) wholeDayOff = true;
              else busy.add(Number(r.slot_min));
            }
            for (const r of planityRows) {
              if (r.barber !== b) continue;
              const packed = Number(r.slot_min);
              const ps = Math.floor(packed / 10000), pe = packed % 10000;
              for (const s of all) if (s < pe && s + cfg.slotMinutes > ps) busy.add(s);
            }
            out[b] = wholeDayOff
              ? []
              : all.filter((s) => !busy.has(s) && !(ahead === 0 && s <= now.minutes));
          }
          return json({ date, closed: false, slotMinutes: cfg.slotMinutes, barbers: out });
        }

        // The public VAPID key is safe to hand out — the app needs it to
        // create a subscription.
        if (path === "/api/push/key") {
          return json({
            publicKey: env.VAPID_PUBLIC_KEY || null,
            enabled: !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY),
          });
        }

        if (path === "/api/push/subscribe") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const body = await request.json();
          const denied = requireAdmin(body);
          if (denied) return json({ error: denied }, 401);

          const sub = body.subscription || {};
          if (!sub.endpoint || !/^https:\/\//.test(String(sub.endpoint))) {
            return json({ error: "Abonnement invalide." }, 400);
          }
          await ensureSchema();
          await q(
            `insert into push_subscriptions (endpoint, label) values ($1,$2)
             on conflict (endpoint) do update set label = excluded.label`,
            [String(sub.endpoint), cleanText(body.label, 80) || null]
          );
          return json({ ok: true });
        }

        if (path === "/api/push/unsubscribe") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const body = await request.json();
          const denied = requireAdmin(body);
          if (denied) return json({ error: denied }, 401);
          await ensureSchema();
          await q("delete from push_subscriptions where endpoint = $1", [
            String(body.endpoint || ""),
          ]);
          return json({ ok: true });
        }

        // Lets a barber confirm notifications actually reach their phone.
        if (path === "/api/push/test") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const body = await request.json();
          const denied = requireAdmin(body);
          if (denied) return json({ error: denied }, 401);
          await ensureSchema();
          const subs = await q("select endpoint from push_subscriptions");
          const dead = await sendPushes(env, subs.rows || []);
          for (const e of dead) await q("delete from push_subscriptions where endpoint = $1", [e]);
          return json({ ok: true, sent: (subs.rows || []).length - dead.length });
        }

        // Website popup: email in, welcome email out (see WELCOME_PCT).
        if (path === "/api/subscribe") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          let body = {};
          try { body = await request.json(); } catch (e) {}
          if (body.website) return json({ ok: true, eligible: false }); // honeypot field, bots fill it
          const email = cleanText(body.email, 120).toLowerCase();
          if (!EMAIL_RE.test(email)) return json({ error: "Email invalide." }, 400);
          if (body.consent !== true) {
            return json({ error: "Merci d'accepter de recevoir nos offres par email." }, 400);
          }
          await ensureSchema();
          const recent = await q(
            "select count(*)::int as n from subscribers where created_at > now() - interval '1 hour'"
          );
          if (Number(((recent.rows || [])[0] || {}).n || 0) >= SUBSCRIBE_PER_HOUR) {
            return json({ error: "Trop de demandes pour le moment. Réessayez un peu plus tard." }, 429);
          }
          const ins = await q(
            "insert into subscribers (email) values ($1) on conflict (email) do nothing returning email",
            [email]
          );
          const isNew = (ins.rows || []).length > 0;
          // Signing up is an explicit yes, so an earlier unsubscribe no longer applies.
          if (isNew) await q("delete from marketing_optout where email = $1", [email]);
          const eligible = await welcomeEligible(email);
          if (isNew && eligible) {
            const unsub = await unsubUrl(env, url.origin, email);
            await sendMail(
              env,
              email,
              `Bienvenue chez Luxury Barber — −${WELCOME_PCT} % + soin visage offert 🎁`,
              welcomeLines(SITE, unsub),
              { "List-Unsubscribe": `<${unsub}>` }
            );
          }
          return json({ ok: true, eligible, already: !isNew });
        }

        // Booking form: does this email get the welcome offer? Only the yes/no.
        if (path === "/api/welcome") {
          await ensureSchema();
          return json({
            eligible: await welcomeEligible(url.searchParams.get("email"), url.searchParams.get("phone")),
            pct: WELCOME_PCT,
          });
        }

        if (path === "/api/book") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const body = await request.json();
          const cfg = await loadConfig();
          const v = validBooking(body, cfg);
          if (v.error) return json({ error: v.error }, 400);
          await ensureSchema();

          // Free the slots of customers who never finished paying.
          await q(
            "update bookings set status = 'expired' where status = 'pending' and hold_until < now()"
          );

          const upcoming = await q(
            `select count(*)::int as n from bookings
             where phone = $1 and status in ('confirmed', 'pending') and slot_date >= $2`,
            [v.phone, shopNow().date]
          );
          if (Number((upcoming.rows || [{}])[0]?.n || 0) >= MAX_UPCOMING_PER_PHONE) {
            return json(
              { error: "Vous avez déjà plusieurs rendez-vous à venir. Appelez-nous au salon." },
              429
            );
          }

          const blockedSql = `select 1 from blocked_slots
             where slot_date = $1 and (barber = $2 or barber = 'ALL')
               and (slot_min is null or slot_min = $3)
             union all
             select 1 from planity_bookings
             where slot_date = $1 and barber = $2 and status = 'confirmed'
               and start_min < $3::int + $4::int and end_min > $3::int
             limit 1`;

          // A named barber is checked once here; "peu importe" is checked per
          // candidate inside the loop instead.
          if (v.barber !== "any") {
            const blocked = await q(blockedSql, [v.date, v.barber, v.slot, cfg.slotMinutes]);
            if ((blocked.rows || []).length) {
              return json({ error: "Ce créneau n'est plus disponible." }, 409);
            }
          }

          const svc = cfg.services[v.service];
          // Welcome offer: lower price, and the note tells the barber about
          // the free skincare (it shows on the RDV card and in the shop email).
          // Same person starting over: drop their unfinished welcome booking
          // first, so only one discounted booking can be in progress.
          await q(
            `update bookings set status = 'expired'
             where status = 'pending' and welcome_offer
               and (lower(email) = lower($1) or right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 9) = $2)`,
            [v.email || "", String(v.phone || "").replace(/\D/g, "").slice(-9) || "-"]
          );
          const welcome = await welcomeEligible(v.email, v.phone);
          const price = welcome ? welcomePrice(svc.price) : svc.price;
          const note = welcome ? [WELCOME_NOTE, v.note].filter(Boolean).join(" · ").slice(0, 400) : v.note;
          const needsCard = stripeOn;
          // For "peu importe", try each barber in turn; the unique index
          // decides the winner if someone books the same slot concurrently.
          const candidates = v.barber === "any" ? cfg.barbers : [v.barber];

          for (const barber of candidates) {
            if (v.barber === "any") {
              const off = await q(blockedSql, [v.date, barber, v.slot, cfg.slotMinutes]);
              if ((off.rows || []).length) continue;
            }

            const id = token();
            const cancelToken = token();
            const res = await q(
              `insert into bookings
                 (id, barber, service, price, slot_date, slot_min, duration_min,
                  name, phone, email, note, cancel_token,
                  status, payment_status, hold_until, welcome_offer)
               values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
                       case when $13::text = 'pending' then now() + $15::int * interval '1 minute' end,
                       $16)
               on conflict do nothing
               returning *`,
              [
                id,
                barber,
                v.service,
                price,
                v.date,
                v.slot,
                svc.duration,
                v.name,
                v.phone,
                v.email || null,
                note || null,
                cancelToken,
                needsCard ? "pending" : "confirmed",
                needsCard ? "pending" : "none",
                CARD_HOLD_MIN,
                welcome,
              ]
            );

            const row = (res.rows || [])[0];
            if (!row) continue; // slot just taken

            if (!needsCard) {
              await notifyBooked(row, "new");
              return json({
                ok: true,
                id,
                cancelToken,
                barber,
                service: svc.label,
                price,
                welcome,
                date: v.date,
                time: hhmm(v.slot),
              });
            }

            // Stripe Checkout in "setup" mode: the customer saves a card,
            // nothing is charged. The session lasts just over Stripe's
            // 30-minute minimum, inside our 35-minute hold.
            const fail = async () => {
              await q("update bookings set status = 'expired' where id = $1", [id]);
              return json(
                { error: "L'enregistrement de la carte est momentanément indisponible. Réessayez ou appelez le salon." },
                502
              );
            };
            const customer = await stripeApi(env, "POST", "/customers", {
              email: v.email,
              name: v.name,
              phone: v.phone,
              metadata: { booking_id: id },
            });
            if (!customer.ok || !customer.data.id) return fail();
            const back = `${SITE}/?rdv=${encodeURIComponent(id)}&token=${encodeURIComponent(cancelToken)}`;
            const fee = eurosFromCents(noShowFeeCents(price));
            const session = await stripeApi(env, "POST", "/checkout/sessions", {
              mode: "setup",
              currency: "eur",
              locale: "fr",
              customer: customer.data.id,
              payment_method_types: { 0: "card" },
              client_reference_id: id,
              expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
              success_url: back + "&carte=1#reserver",
              cancel_url: back + "&abandon=1#reserver",
              metadata: { booking_id: id },
              setup_intent_data: {
                metadata: { booking_id: id },
                description: `Garantie RDV ${svc.label} — ${v.date} ${hhmm(v.slot)} — ${barber}`,
              },
              custom_text: {
                submit: {
                  message: `Aucun débit aujourd'hui. Annulation gratuite jusqu'à 3 h avant. En cas d'absence ou d'annulation moins de 3 h avant le rendez-vous du ${v.date} à ${hhmm(v.slot)}, Luxury Barber débitera ${fee} (50 % du prix) sur cette carte.`,
                },
              },
            });
            if (!session.ok || !session.data.url) return fail();
            await q("update bookings set stripe_session = $2, stripe_customer = $3 where id = $1", [
              id,
              session.data.id,
              customer.data.id,
            ]);
            return json({
              ok: true,
              pending: true,
              checkoutUrl: session.data.url,
              id,
              cancelToken,
            });
          }

          return json({ error: "Ce créneau vient d'être réservé. Choisissez-en un autre." }, 409);
        }

        // Booking status for the website: the return page after payment and
        // the "manage my booking" screen. If the customer is back from Stripe
        // before the webhook arrived, the session is checked directly.
        if (path === "/api/booking") {
          await ensureSchema();
          let row = await bookingRow(url.searchParams.get("id"), url.searchParams.get("token"));
          if (!row) return json({ error: "Rendez-vous introuvable." }, 404);
          if (row.status === "pending" && row.stripe_session && stripeOn) {
            const s = await stripeApi(env, "GET", "/checkout/sessions/" + encodeURIComponent(row.stripe_session));
            if (s.ok && s.data.status === "complete" && s.data.setup_intent) {
              await confirmCard(row.id, s.data.setup_intent);
            } else if (s.ok && s.data.status === "expired") {
              await q("update bookings set status = 'expired' where id = $1 and status = 'pending'", [row.id]);
              memo.clear();
            }
            row = await bookingRow(row.id, row.cancel_token);
          }
          return json(await bookingInfo(row));
        }

        // Stripe tells us a card was saved (or a session expired).
        if (path === "/api/stripe/webhook") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const raw = await request.text();
          const ok = await stripeSignatureOk(raw, request.headers.get("Stripe-Signature"), env.STRIPE_WEBHOOK_SECRET);
          if (!ok) return json({ error: "Bad signature" }, 400);
          const evt = JSON.parse(raw);
          const obj = (evt.data && evt.data.object) || {};
          const bookingId = (obj.metadata && obj.metadata.booking_id) || obj.client_reference_id;
          await ensureSchema();
          if (evt.type === "checkout.session.completed" && obj.setup_intent && bookingId) {
            await confirmCard(bookingId, obj.setup_intent);
          } else if (evt.type === "checkout.session.expired" && bookingId) {
            await q("update bookings set status = 'expired' where id = $1 and status = 'pending'", [bookingId]);
            memo.clear();
          }
          return json({ received: true });
        }

        // One-click unsubscribe from the marketing email. Reached from the
        // link in the message and from the List-Unsubscribe header, so it has
        // to work on a plain GET with no session.
        if (path === "/api/unsub") {
          const page = (title, body) =>
            new Response(
              `<!doctype html><html lang="fr"><meta charset="utf-8">` +
                `<meta name="viewport" content="width=device-width,initial-scale=1">` +
                `<title>${title}</title>` +
                `<body style="background:#0d0d0d;color:#f0ece4;font-family:system-ui,sans-serif;` +
                `display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px">` +
                `<div style="max-width:420px;text-align:center">` +
                `<h1 style="color:#c9a227;font-size:1.3rem;margin:0 0 12px">${title}</h1>` +
                `<p style="color:#9e9890;line-height:1.6;margin:0 0 24px">${body}</p>` +
                `<a href="${env.SITE_URL || "https://luxurybarber80.fr"}" ` +
                `style="color:#c9a227">Retour au site</a></div></body></html>`,
              { headers: { "Content-Type": "text/html; charset=utf-8", ...CORS } }
            );

          let email = "";
          try {
            email = b64urlDecode(url.searchParams.get("e") || "");
          } catch (e) {}
          const tok = url.searchParams.get("t") || "";
          if (!email || !safeEqual(tok, await unsubToken(env, email))) {
            return page("Lien invalide", "Ce lien de désinscription n'est pas valide.");
          }

          await ensureSchema();
          await q(
            "insert into marketing_optout (email) values ($1) on conflict (email) do nothing",
            [email.toLowerCase()]
          );
          return page(
            "C'est fait",
            "Vous ne recevrez plus nos actualités. Vos confirmations de rendez-vous continueront d'arriver normalement."
          );
        }

        if (path === "/api/cancel") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const body = await request.json();
          await ensureSchema();
          const row = await bookingRow(body.id, body.token);
          if (!row || !["confirmed", "pending"].includes(row.status)) {
            return json({ error: "Rendez-vous introuvable ou déjà annulé." }, 404);
          }

          // Not paid yet: just release the slot and close the payment page.
          if (row.status === "pending") {
            await q("update bookings set status = 'cancelled', cancelled_at = now() where id = $1", [row.id]);
            if (row.stripe_session && stripeOn) {
              await stripeApi(env, "POST", `/checkout/sessions/${encodeURIComponent(row.stripe_session)}/expire`);
            }
            return json({ ok: true });
          }

          const info = await bookingInfo(row);
          if (!info.canCancel) return json({ error: "Ce rendez-vous est déjà passé." }, 409);
          const fee = eurosFromCents(noShowFeeCents(row.price));
          let charged = false;
          let failed = false;
          if (info.lateCancel) {
            const ch = await chargeNoShow(row, "late-cancel");
            charged = ch.ok;
            failed = !ch.ok;
          }
          await q(
            `update bookings set status = 'cancelled', cancelled_at = now(),
                    payment_status = case when $2 then 'charged' when $3 then 'charge_failed' else payment_status end,
                    noshow_at = case when $2 or $3 then now() else noshow_at end
             where id = $1`,
            [row.id, charged, failed]
          );
          if (!info.lateCancel) await forgetCard(row);
          const when = `${info.date} à ${info.time}`;
          await sendMail(env, env.SHOP_EMAIL, `RDV annulé — ${row.name} — ${when}`, [
            `Rendez-vous annulé par le client`,
            ``,
            `Barbier : ${row.barber}`,
            `Quand   : ${when}`,
            `Client  : ${row.name} (${row.phone})`,
            charged ? `Annulation moins de 3 h avant : ${fee} débités sur sa carte.` : ``,
            failed ? `Annulation moins de 3 h avant : le débit de ${fee} a été refusé par la banque.` : ``,
          ]);
          if (row.email) {
            await sendMail(env, row.email, `Rendez-vous annulé — ${when}`, [
              `Bonjour ${row.name},`,
              ``,
              `Votre rendez-vous du ${when} est bien annulé.`,
              charged
                ? `L'annulation ayant eu lieu moins de 3 h avant, ${fee} (50 % du prix) ont été débités sur votre carte, comme indiqué lors de la réservation.`
                : info.lateCancel
                  ? ``
                  : `Aucun montant ne sera débité.`,
              ``,
              `À bientôt chez Luxury Barber — ${SITE}`,
            ]);
          }
          return json({ ok: true, charged: charged ? noShowFeeCents(row.price) / 100 : 0 });
        }

        // Move a confirmed booking to another slot with the same barber,
        // once, up to 3 h before.
        if (path === "/api/reschedule") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const body = await request.json();
          await ensureSchema();
          const row = await bookingRow(body.id, body.token);
          if (!row || row.status !== "confirmed") {
            return json({ error: "Rendez-vous introuvable ou annulé." }, 404);
          }
          const info = await bookingInfo(row);
          if (!info.canReschedule) {
            return json(
              {
                error: info.rescheduled
                  ? "Ce rendez-vous a déjà été déplacé une fois."
                  : "Le créneau ne peut plus être changé moins de 3 h avant le rendez-vous.",
              },
              409
            );
          }

          const cfg = await loadConfig();
          if (!isValidDate(body.date)) return json({ error: "Date invalide." }, 400);
          const now = shopNow();
          const ahead = daysBetween(now.date, body.date);
          if (ahead < 0 || ahead > MAX_DAYS_AHEAD) return json({ error: "Date invalide." }, 400);
          const slot = Number(body.slot);
          if (!Number.isInteger(slot) || !slotsForDate(body.date, cfg).includes(slot)) {
            return json({ error: "Créneau invalide." }, 400);
          }
          if (ahead === 0 && slot <= now.minutes) return json({ error: "Ce créneau est déjà passé." }, 400);
          const blocked = await q(
            `select 1 from blocked_slots
             where slot_date = $1 and (barber = $2 or barber = 'ALL')
               and (slot_min is null or slot_min = $3)
             union all
             select 1 from planity_bookings
             where slot_date = $1 and barber = $2 and status = 'confirmed'
               and start_min < $3::int + $4::int and end_min > $3::int
             limit 1`,
            [body.date, row.barber, slot, cfg.slotMinutes]
          );
          if ((blocked.rows || []).length) return json({ error: "Ce créneau n'est plus disponible." }, 409);

          await q(
            "update bookings set status = 'expired' where status = 'pending' and hold_until < now()"
          );
          let moved;
          try {
            moved = await q(
              `update bookings set slot_date = $2, slot_min = $3, rescheduled_at = now(), promo_sent_at = null
               where id = $1 and status = 'confirmed' returning *`,
              [row.id, body.date, slot]
            );
          } catch (e) {
            return json({ error: "Ce créneau vient d'être réservé. Choisissez-en un autre." }, 409);
          }
          const newRow = (moved.rows || [])[0];
          if (!newRow) return json({ error: "Rendez-vous introuvable ou annulé." }, 404);
          await notifyBooked(newRow, "moved");
          return json({ ok: true, ...(await bookingInfo(newRow)) });
        }

        // ── Admin (counter app) ──────────────────────────────────────────
        // ── Planity sync (called by the Gmail script) ──────────────────────
        if (path === "/api/planity/ingest") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const body = await request.json();
          if (!env.PLANITY_KEY || String(body.key || "") !== env.PLANITY_KEY) {
            return json({ error: "Clé Planity invalide." }, 401);
          }
          const fromText = parsePlanityEmail(body.subject, String(body.body || "").slice(0, 20000));
          const fromHtml =
            !fromText || fromText.fallback || fromText.lines.some((l) => !l.barber)
              ? parsePlanityEmail(body.subject, htmlToText(String(body.html || "").slice(0, 60000)))
              : null;
          const parsed = fromHtml && (!fromText || !fromHtml.fallback) ? fromHtml : fromText;
          if (!parsed) return json({ ok: true, ignored: true });
          await ensureSchema();
          const cfg = await loadConfig();
          const msgId = cleanText(body.id, 120) || (await sha256Hex(String(body.subject) + String(body.body))).slice(0, 32);

          if (parsed.cancel) {
            let cancelled = 0;
            for (const l of parsed.lines) {
              const r = await q(
                `update planity_bookings set status = 'cancelled', cancelled_at = now()
                 where status = 'confirmed' and source = 'planity' and slot_date = $1 and start_min = $2
                   and (phone = $3 or lower(name) = lower($4))
                 returning id`,
                [parsed.date, l.start, parsed.phone, parsed.name]
              );
              cancelled += (r.rows || []).length;
            }
            return json({ ok: true, cancelled });
          }

          const pr = await q("select name, price, duration from planity_prices order by sort, name");
          const prices = pr.rows || [];
          let added = 0;
          const out = [];
          for (let i = 0; i < parsed.lines.length; i++) {
            const l = parsed.lines[i];
            const barber = mapPlanityBarber(l.barber, cfg.barbers);
            const match = planityPriceFor(l.label, prices);
            const price = match && match.price != null ? Number(match.price) : null;
            const end = l.end > l.start ? l.end : l.start + (match && match.duration ? Number(match.duration) : 30);
            // The same appointment sent twice (script re-run) is skipped.
            const dup = await q(
              `select 1 from planity_bookings where status = 'confirmed' and source = 'planity' and slot_date = $1
                 and start_min = $2 and barber = $3 and (phone = $4 or lower(name) = lower($5)) limit 1`,
              [parsed.date, l.start, barber, parsed.phone, parsed.name]
            );
            if ((dup.rows || []).length) continue;
            const r = await q(
              `insert into planity_bookings
                 (id, barber, service, price, slot_date, start_min, end_min, name, phone, email)
               values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
               on conflict (id) do update set
                 barber = excluded.barber,
                 service = case when planity_bookings.edited_at is null then excluded.service else planity_bookings.service end,
                 price = case when planity_bookings.edited_at is null
                              then coalesce(excluded.price, planity_bookings.price) else planity_bookings.price end,
                 start_min = excluded.start_min, end_min = excluded.end_min,
                 status = 'confirmed', cancelled_at = null
               returning id`,
              [
                `${msgId}:${i}`, barber, cleanText(l.label, 120) || "Planity", price,
                parsed.date, l.start, end, cleanText(parsed.name, 80),
                cleanText(parsed.phone, 25) || null, cleanText(parsed.email, 120) || null,
              ]
            );
            if ((r.rows || []).length) {
              added++;
              out.push({ barber, service: l.label, price, date: parsed.date, time: hhmm(l.start) });
            }
          }
          // Only push for appointments still to come (not when the script
          // first imports the backlog).
          const now = shopNow();
          if (added && !body.quiet && parsed.date >= now.date) {
            try {
              const subs = await q("select endpoint from push_subscriptions");
              const dead = await sendPushes(env, subs.rows || []);
              for (const e of dead) await q("delete from push_subscriptions where endpoint = $1", [e]);
            } catch (e) {}
          }
          return json({ ok: true, added, bookings: out });
        }

        // Planity price list, edited from the app's RDV tab.
        if (path === "/api/admin/planity-prices") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const body = await request.json();
          const denied = requireAdmin(body);
          if (denied) return json({ error: denied }, 401);
          await ensureSchema();
          if (Array.isArray(body.prices)) {
            const clean = [];
            for (const p of body.prices.slice(0, 60)) {
              const name = cleanText(p && p.name, 120);
              if (!name) continue;
              const price = p.price === "" || p.price == null ? null : Number(String(p.price).replace(",", "."));
              if (price != null && (!Number.isFinite(price) || price < 0 || price > 999)) {
                return json({ error: `Prix invalide pour « ${name} ».` }, 400);
              }
              const duration = p.duration === "" || p.duration == null ? null : Math.round(Number(p.duration));
              if (duration != null && (!Number.isFinite(duration) || duration < 5 || duration > 480)) {
                return json({ error: `Durée invalide pour « ${name} ».` }, 400);
              }
              clean.push({ name, price, duration });
            }
            await q("delete from planity_prices");
            if (clean.length) {
              // One insert for the whole list (each query is a subrequest).
              const params = [];
              const tuples = clean.map((p, i) => {
                params.push(p.name, p.price, p.duration, i);
                const b = params.length - 4;
                return `($${b + 1},$${b + 2},$${b + 3},$${b + 4})`;
              });
              await q(
                `insert into planity_prices (name, price, duration, sort) values ${tuples.join(",")} on conflict (name) do nothing`,
                params
              );
            }
            // New prices apply to Planity appointments from today on that are
            // not encaissé yet, and to any still without a price. Past and
            // encaissé ones keep the price they had.
            const todo = await q(
              `select id, service, price from planity_bookings
                where status = 'confirmed' and source = 'planity' and cashed_at is null
                  and edited_at is null
                  and (price is null or slot_date >= (now() at time zone 'Europe/Paris')::date)`
            );
            const ids = [];
            const prices = [];
            for (const b of todo.rows || []) {
              const m = planityPriceFor(b.service, clean);
              if (m && m.price != null && (b.price == null || Number(b.price) !== Number(m.price))) {
                ids.push(b.id);
                prices.push(m.price);
              }
            }
            if (ids.length) {
              const arr = (list) => "{" + list.map((v) => '"' + String(v).replace(/["\\]/g, "\\$&") + '"').join(",") + "}";
              await q(
                `update planity_bookings p set price = v.price
                   from unnest($1::text[], $2::numeric[]) as v(id, price)
                  where p.id = v.id`,
                [arr(ids), arr(prices)]
              );
            }
          }
          const r = await q("select name, price, duration from planity_prices order by sort, name");
          return json({
            prices: (r.rows || []).map((p) => ({
              name: p.name,
              price: p.price == null ? null : Number(p.price),
              duration: p.duration == null ? null : Number(p.duration),
            })),
          });
        }

        if (path === "/api/bookings") {
          const key = url.searchParams.get("key") || "";
          const denied = requireAdmin({ key });
          if (denied) return json({ error: denied }, 401);

          const from = url.searchParams.get("from");
          const to = url.searchParams.get("to");
          if (!isValidDate(from) || !isValidDate(to)) return json({ error: "Dates invalides." }, 400);

          await ensureSchema();
          const rows = await q(
            `select id, barber, service, price, slot_date, slot_min, name, phone,
                    email, note, status, created_at,
                    payment_status, rescheduled_at, noshow_at, cashed_at
             from bookings
             where slot_date between $1 and $2 and status not in ('pending', 'expired')
             order by slot_date, slot_min`,
            [from, to]
          );
          const blocked = await q(
            `select id, barber, slot_date, slot_min, reason from blocked_slots
             where slot_date between $1 and $2 order by slot_date, slot_min`,
            [from, to]
          );
          const planity = await q(
            `select id, barber, service, price, slot_date, start_min as slot_min, end_min,
                    name, phone, email, status, created_at, source, prepaid, cashed_at
             from planity_bookings where slot_date between $1 and $2`,
            [from, to]
          );
          const all = (rows.rows || [])
            .map((b) => ({ ...b, source: "site" }))
            .concat((planity.rows || []).map((b) => ({ ...b, note: null, source: b.source || "planity" })));
          all.sort((a, b) =>
            String(a.slot_date).localeCompare(String(b.slot_date)) || Number(a.slot_min) - Number(b.slot_min)
          );
          return json({ bookings: all, blocked: blocked.rows || [] });
        }

        // ── /admin panel: shop configuration ─────────────────────────────
        if (path === "/api/admin/config") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const body = await request.json();
          const denied = requireAdmin(body);
          if (denied) return json({ error: denied }, 401);
          await ensureSchema();

          // Everything the panel needs to render, including hidden entries.
          if (body.op === "state") {
            const [svc, barb, med, set, prod] = await Promise.all([
              q("select id,label,price,planity,duration,icon,description,image,sort,active from services order by sort, label"),
              q("select id,name,photo_key,sort,active from barbers order by sort, name"),
              q("select id,kind,r2_key,caption,sort,created_at from media order by sort, created_at desc"),
              q("select key,value from settings"),
              q("select id,label,brand,description,image,price,sort,active from products order by sort, label"),
            ]);
            const settings = {};
            for (const r of set.rows || []) {
              try {
                settings[r.key] = JSON.parse(r.value);
              } catch (e) {}
            }
            return json({
              services: (svc.rows || []).map((r) => ({
                ...r,
                price: Number(r.price),
                planity: r.planity == null ? null : Number(r.planity),
                duration: Number(r.duration),
                sort: Number(r.sort),
              })),
              barbers: (barb.rows || []).map((r) => ({
                id: r.id,
                name: r.name,
                sort: Number(r.sort),
                active: r.active === true || r.active === "t",
                photo: r.photo_key ? "/api/media/" + r.photo_key : null,
              })),
              media: (med.rows || []).map((m) => ({
                id: m.id,
                kind: m.kind,
                url: "/api/media/" + m.r2_key,
                caption: m.caption,
                sort: Number(m.sort),
              })),
              products: (prod.rows || []).map((r) => ({
                id: r.id,
                label: r.label,
                brand: r.brand || "",
                description: r.description || "",
                image: r.image || null,
                price: r.price == null ? null : Number(r.price),
                sort: Number(r.sort),
                active: r.active === true || r.active === "t",
              })),
              hours: settings.hours || DEFAULT_HOURS,
              slotMinutes: Number(settings.slotMinutes) || DEFAULT_SLOT_MIN,
              storage: !!env.MEDIA,
              email: !!env.RESEND_API_KEY,
            });
          }

          // Products ------------------------------------------------------
          if (body.op === "product-save") {
            const p = body.product || {};
            const id = cleanText(p.id, 40).toLowerCase().replace(/[^a-z0-9_-]/g, "");
            if (!id) return json({ error: "Identifiant de produit invalide." }, 400);
            const label = cleanText(p.label, 80);
            if (!label) return json({ error: "Le nom du produit est obligatoire." }, 400);
            const price =
              p.price === "" || p.price == null ? null : Number(p.price);
            if (price != null && (!Number.isFinite(price) || price < 0 || price > 999)) {
              return json({ error: "Prix invalide." }, 400);
            }
            await q(
              `insert into products (id,label,brand,description,image,price,sort,active)
               values ($1,$2,$3,$4,$5,$6,$7,true)
               on conflict (id) do update set
                 label=excluded.label, brand=excluded.brand,
                 description=excluded.description, image=excluded.image,
                 price=excluded.price, sort=excluded.sort, active=true`,
              [
                id, label,
                cleanText(p.brand, 40) || null,
                cleanText(p.description, 300) || null,
                cleanText(p.image, 200) || null,
                price,
                Number(p.sort) || 0,
              ]
            );
            return json({ ok: true, id });
          }

          if (body.op === "product-delete") {
            await q("update products set active=false where id=$1", [String(body.id || "")]);
            return json({ ok: true });
          }

          // Services ------------------------------------------------------
          if (body.op === "service-save") {
            const s = body.service || {};
            const id = cleanText(s.id, 40).toLowerCase().replace(/[^a-z0-9_-]/g, "");
            if (!id) return json({ error: "Identifiant de prestation invalide." }, 400);
            const label = cleanText(s.label, 60);
            if (!label) return json({ error: "Le nom de la prestation est obligatoire." }, 400);
            const price = Number(s.price);
            if (!Number.isFinite(price) || price < 0 || price > 999) {
              return json({ error: "Prix invalide." }, 400);
            }
            const planity =
              s.planity === "" || s.planity == null ? null : Number(s.planity);
            if (planity != null && (!Number.isFinite(planity) || planity < 0 || planity > 999)) {
              return json({ error: "Prix Planity invalide." }, 400);
            }
            const duration = Number(s.duration) || DEFAULT_SLOT_MIN;
            await q(
              `insert into services (id,label,price,planity,duration,icon,description,image,sort,active)
               values ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)
               on conflict (id) do update set
                 label=excluded.label, price=excluded.price, planity=excluded.planity,
                 duration=excluded.duration, icon=excluded.icon,
                 description=excluded.description, image=excluded.image,
                 sort=excluded.sort, active=true`,
              [id, label, price, planity, duration, cleanText(s.icon, 40) || null,
               cleanText(s.description, 300) || null, cleanText(s.image, 200) || null,
               Number(s.sort) || 0]
            );
            return json({ ok: true, id });
          }

          if (body.op === "service-delete") {
            // Soft delete: past bookings still reference the service id.
            await q("update services set active=false where id=$1", [String(body.id || "")]);
            return json({ ok: true });
          }

          // Barbers -------------------------------------------------------
          if (body.op === "barber-save") {
            const b = body.barber || {};
            const name = cleanText(b.name, 40);
            if (!name) return json({ error: "Le nom du barbier est obligatoire." }, 400);
            const id = cleanText(b.id, 40) || name;
            await q(
              `insert into barbers (id,name,sort,active) values ($1,$2,$3,true)
               on conflict (id) do update set name=excluded.name, sort=excluded.sort, active=true`,
              [id, name, Number(b.sort) || 0]
            );
            return json({ ok: true, id });
          }

          if (body.op === "barber-delete") {
            // Soft delete so their history and takings stay intact.
            await q("update barbers set active=false where id=$1", [String(body.id || "")]);
            return json({ ok: true });
          }

          // Opening hours -------------------------------------------------
          if (body.op === "hours-save") {
            const h = body.hours || {};
            const clean = {};
            for (let d = 0; d <= 6; d++) {
              const v = h[d] ?? h[String(d)];
              if (v == null) {
                clean[d] = null; // closed
                continue;
              }
              const open = Number(v[0]);
              const close = Number(v[1]);
              if (!Number.isInteger(open) || !Number.isInteger(close) || open < 0 || close > 1440 || open >= close) {
                return json({ error: `Horaires invalides pour le jour ${d}.` }, 400);
              }
              clean[d] = [open, close];
            }
            await saveSetting("hours", clean);

            if (body.slotMinutes != null) {
              const sm = Number(body.slotMinutes);
              if (![10, 15, 20, 30, 45, 60].includes(sm)) {
                return json({ error: "Durée de créneau invalide." }, 400);
              }
              await saveSetting("slotMinutes", sm);
            }
            return json({ ok: true });
          }

          return json({ error: "Unknown op" }, 400);
        }

        // ── /admin panel: media (photos & videos) ────────────────────────
        if (path === "/api/admin/media") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          if (!env.MEDIA) {
            return json(
              { error: "Stockage R2 non configuré. Créez un bucket et liez-le sous le nom MEDIA." },
              503
            );
          }
          await ensureSchema();

          const ct = request.headers.get("Content-Type") || "";

          // Upload arrives as multipart so the file streams rather than being
          // base64'd through JSON.
          if (ct.includes("multipart/form-data")) {
            const form = await request.formData();
            const denied = requireAdmin({ key: form.get("key") });
            if (denied) return json({ error: denied }, 401);

            const file = form.get("file");
            if (!file || typeof file === "string") return json({ error: "Aucun fichier." }, 400);

            const mime = file.type || "";
            const ext = ALLOWED_MEDIA[mime];
            if (!ext) {
              return json({ error: "Format non accepté (JPEG, PNG, WebP, MP4, MOV, WebM)." }, 400);
            }
            if (file.size > MAX_UPLOAD_BYTES) {
              return json({ error: "Fichier trop lourd (25 Mo maximum)." }, 413);
            }

            const kind = mime.startsWith("video/") ? "video" : "photo";
            const target = String(form.get("target") || "gallery"); // gallery | barber
            const r2key = `${target}/${token()}.${ext}`;
            await env.MEDIA.put(r2key, file.stream(), {
              httpMetadata: { contentType: mime },
            });

            if (target === "barber") {
              const barberId = cleanText(form.get("barberId"), 40);
              if (!barberId) return json({ error: "Barbier manquant." }, 400);
              const prev = await q("select photo_key from barbers where id=$1", [barberId]);
              await q("update barbers set photo_key=$1 where id=$2", [r2key, barberId]);
              const old = (prev.rows || [{}])[0]?.photo_key;
              if (old) await env.MEDIA.delete(old).catch(() => {});
              return json({ ok: true, url: "/api/media/" + r2key });
            }

            const id = token();
            await q(
              `insert into media (id,kind,r2_key,mime,caption,sort)
               values ($1,$2,$3,$4,$5,$6)`,
              [id, kind, r2key, mime, cleanText(form.get("caption"), 120) || null, Number(form.get("sort")) || 0]
            );
            return json({ ok: true, id, kind, url: "/api/media/" + r2key });
          }

          // JSON body — delete or re-caption.
          const body = await request.json();
          const denied = requireAdmin(body);
          if (denied) return json({ error: denied }, 401);

          if (body.op === "delete") {
            const row = await q("select r2_key from media where id=$1", [String(body.id || "")]);
            const key = (row.rows || [{}])[0]?.r2_key;
            await q("delete from media where id=$1", [String(body.id || "")]);
            if (key) await env.MEDIA.delete(key).catch(() => {});
            return json({ ok: true });
          }

          if (body.op === "caption") {
            await q("update media set caption=$1 where id=$2", [
              cleanText(body.caption, 120) || null,
              String(body.id || ""),
            ]);
            return json({ ok: true });
          }

          if (body.op === "barber-photo-delete") {
            const prev = await q("select photo_key from barbers where id=$1", [String(body.id || "")]);
            const key = (prev.rows || [{}])[0]?.photo_key;
            await q("update barbers set photo_key=null where id=$1", [String(body.id || "")]);
            if (key) await env.MEDIA.delete(key).catch(() => {});
            return json({ ok: true });
          }

          return json({ error: "Unknown op" }, 400);
        }

        // ── Email campaign (RDV tab) ─────────────────────────────────────
        // Recipients are customers who booked online with an email. The
        // booking form tells them about these emails, which is what makes
        // sending to them lawful; opted-out addresses are always excluded and
        // every message carries a working unsubscribe link.
        if (path === "/api/admin/campaign") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const body = await request.json();
          const denied = requireAdmin(body);
          if (denied) return json({ error: denied }, 401);

          const subject = cleanText(body.subject, 150);
          const message = String(body.message || "")
            .replace(/\r\n?/g, "\n")
            .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
            .trim()
            .slice(0, 5000);
          if (subject.length < 3) return json({ error: "L'objet est trop court." }, 400);
          if (message.length < 10) return json({ error: "Le message est trop court." }, 400);

          await ensureSchema();
          // Same text = same campaign, so a send that stopped part-way (daily
          // quota, lost connection) resumes instead of starting over.
          const campaign = (await sha256Hex(subject + "\n" + message)).slice(0, 16);
          const emailPg = "^[^@[:space:]]+@[^@[:space:].]+\\.[^@[:space:]]+$";
          const from = env.MAIL_FROM || "Luxury Barber <onboarding@resend.dev>";

          const buildEmail = async (to, name) => {
            const unsub = await unsubUrl(env, url.origin, to);
            const first = String(name || "").trim().split(/\s+/)[0] || "";
            return {
              from,
              to: [to],
              subject,
              text: [
                first ? `Bonjour ${first},` : `Bonjour,`,
                ``,
                message,
                ``,
                `—`,
                `Vous recevez cet email car vous avez réservé chez Luxury Barber ou vous êtes inscrit sur notre site.`,
                `Ne plus recevoir nos actualités : ${unsub}`,
              ].join("\n"),
              headers: {
                "List-Unsubscribe": `<${unsub}>`,
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
              },
            };
          };

          const counts = async () => {
            const r = await q(
              `with r as (
                 select lower(email) as e from bookings
                 where email is not null and status = 'confirmed'
                   and lower(email) ~ $2
                 union
                 select email from subscribers where email ~ $2
               ), o as (
                 select r.e,
                        exists (select 1 from marketing_optout m where m.email = r.e) as out,
                        exists (select 1 from campaign_sends c
                                where c.campaign = $1 and c.email = r.e) as done
                 from r
               )
               select count(*)::int as total,
                      count(*) filter (where out)::int as optedout,
                      count(*) filter (where done and not out)::int as sent,
                      count(*) filter (where not done and not out)::int as remaining
               from o`,
              [campaign, emailPg]
            );
            const c = (r.rows || [{}])[0] || {};
            return {
              campaign,
              total: Number(c.total || 0),
              optedout: Number(c.optedout || 0),
              sent: Number(c.sent || 0),
              remaining: Number(c.remaining || 0),
              enabled: !!env.RESEND_API_KEY,
            };
          };

          if (body.op === "preview") return json(await counts());

          if (!env.RESEND_API_KEY) {
            return json({ error: "L'envoi d'emails n'est pas configuré (RESEND_API_KEY)." }, 503);
          }

          // A single copy to the owner, so they can see it before it goes out.
          // Not recorded: it does not count toward the campaign.
          if (body.op === "test") {
            const to = cleanText(body.to, 120).toLowerCase();
            if (!EMAIL_RE.test(to)) return json({ error: "Adresse de test invalide." }, 400);
            const r = await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: {
                Authorization: "Bearer " + env.RESEND_API_KEY,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(await buildEmail(to, cleanText(body.name, 40) || "")),
            });
            if (!r.ok) {
              let msg = "";
              try { msg = (await r.json()).message || ""; } catch (e) {}
              return json({ error: `Envoi refusé par Resend (${r.status})${msg ? " : " + msg : ""}` }, 502);
            }
            return json({ ok: true });
          }

          if (body.op === "send") {
            const batch = await q(
              `with r as (
                 select lower(b.email) as email, b.name, b.created_at
                 from bookings b
                 where b.email is not null and b.status = 'confirmed' and lower(b.email) ~ $3
                 union all
                 select s.email, null, s.created_at from subscribers s where s.email ~ $3
               )
               select r.email,
                      (array_agg(r.name order by r.name is null, r.created_at desc))[1] as name
               from r
               where not exists (select 1 from marketing_optout m where m.email = r.email)
                 and not exists (select 1 from campaign_sends c
                                 where c.campaign = $1 and c.email = r.email)
               group by r.email
               order by min(r.created_at)
               limit $2`,
              [campaign, CAMPAIGN_BATCH, emailPg]
            );
            const rows = batch.rows || [];
            if (!rows.length) return json({ ok: true, sentNow: 0, ...(await counts()) });

            const emails = [];
            for (const r of rows) emails.push(await buildEmail(r.email, r.name));

            const res = await fetch("https://api.resend.com/emails/batch", {
              method: "POST",
              headers: {
                Authorization: "Bearer " + env.RESEND_API_KEY,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(emails),
            });
            if (!res.ok) {
              let msg = "";
              try { msg = (await res.json()).message || ""; } catch (e) {}
              // Nothing is recorded, so this batch is retried on the next send.
              return json(
                {
                  error:
                    `Envoi interrompu par Resend (${res.status})${msg ? " : " + msg : ""}. ` +
                    `Les clients déjà contactés ne recevront rien en double — relancez plus tard pour continuer.`,
                },
                502
              );
            }

            await q(
              `insert into campaign_sends (campaign, email)
               select $1, x from json_array_elements_text($2::json) as x
               on conflict do nothing`,
              [campaign, JSON.stringify(rows.map((r) => r.email))]
            );
            return json({ ok: true, sentNow: rows.length, ...(await counts()) });
          }

          return json({ error: "Unknown op" }, 400);
        }

        if (path === "/api/admin") {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          const body = await request.json();
          const denied = requireAdmin(body);
          if (denied) return json({ error: denied }, 401);
          await ensureSchema();

          if (body.op === "cancel") {
            const r = await q("select * from bookings where id = $1", [String(body.id || "")]);
            await q(
              `update bookings set status = 'cancelled', cancelled_at = now() where id = $1`,
              [String(body.id || "")]
            );
            await forgetCard((r.rows || [])[0]);
            return json({ ok: true });
          }

          // No-show: the barber taps "Absent" after the appointment time and
          // the card saved at booking is charged the no-show fee, once.
          if (body.op === "noshow") {
            if (!stripeOn) return json({ error: "Stripe n'est pas configuré." }, 400);
            const r = await q("select * from bookings where id = $1", [String(body.id || "")]);
            const row = (r.rows || [])[0];
            if (!row || row.status !== "confirmed") return json({ error: "Rendez-vous introuvable ou annulé." }, 404);
            if (row.payment_status === "charged") return json({ error: "Les frais d'absence ont déjà été débités." }, 409);
            if (!row.stripe_payment_method || !row.stripe_customer) {
              return json({ error: "Aucune carte enregistrée pour ce rendez-vous." }, 400);
            }
            if (minutesUntil(row.slot_date, row.slot_min) > 0) {
              return json({ error: "Le rendez-vous n'a pas encore commencé." }, 409);
            }
            const ch = await chargeNoShow(row, "no-show");
            const when = ch.when;
            const charged = ch.ok;
            await q(
              `update bookings set status = $2, payment_status = $3, noshow_at = now() where id = $1`,
              [row.id, charged ? "noshow" : "confirmed", charged ? "charged" : "charge_failed"]
            );
            if (!charged) {
              const why = ch.why;
              return json(
                { error: `Le débit de ${eurosFromCents(noShowFeeCents(row.price))} a échoué (${why}). La banque du client demande peut-être une validation.` },
                402
              );
            }
            if (row.email) {
              await sendMail(env, row.email, `Absence au rendez-vous du ${when}`, [
                `Bonjour ${row.name},`,
                ``,
                `Vous n'êtes pas venu à votre rendez-vous du ${when} et il n'a pas été annulé.`,
                `Comme indiqué lors de la réservation, ${eurosFromCents(noShowFeeCents(row.price))} (50 % du prix) ont été débités sur votre carte.`,
                ``,
                `Luxury Barber — 11 Rue Dumeril, 80000 Amiens — ${SITE}`,
              ]);
            }
            return json({ ok: true, charged: noShowFeeCents(row.price) / 100 });
          }

          if (body.op === "block") {
            if (!isValidDate(body.date)) return json({ error: "Date invalide." }, 400);
            const acfg = await loadConfig();
            const barber =
              body.barber === "ALL" || acfg.barbers.includes(body.barber) ? body.barber : null;
            if (!barber) return json({ error: "Barbier inconnu." }, 400);
            const slot = body.slot == null ? null : Number(body.slot);
            if (slot != null && !slotsForDate(body.date, acfg).includes(slot)) {
              return json({ error: "Créneau invalide." }, 400);
            }
            await q(
              `insert into blocked_slots (id, barber, slot_date, slot_min, reason)
               values ($1,$2,$3,$4,$5)`,
              [token(), barber, body.date, slot, cleanText(body.reason, 120) || null]
            );
            return json({ ok: true });
          }

          if (body.op === "unblock") {
            await q("delete from blocked_slots where id = $1", [String(body.id || "")]);
            return json({ ok: true });
          }

          // A client who booked by phone or message: added from the counter
          // app, and blocks the time on the website like a Planity booking.
          if (body.op === "ext-add") {
            if (!isValidDate(body.date)) return json({ error: "Date invalide." }, 400);
            const acfg = await loadConfig();
            if (!acfg.barbers.includes(body.barber)) return json({ error: "Barbier inconnu." }, 400);
            const start = Number(body.start);
            const duration = Number(body.duration);
            if (!Number.isInteger(start) || start < 0 || start >= 24 * 60) return json({ error: "Heure invalide." }, 400);
            if (!Number.isInteger(duration) || duration < 5 || duration > 240) return json({ error: "Durée invalide." }, 400);
            const name = cleanText(body.name, 80);
            if (!name) return json({ error: "Nom du client manquant." }, 400);
            const price = body.price === "" || body.price == null ? null : Number(String(body.price).replace(",", "."));
            if (price != null && !(price >= 0 && price < 1000)) return json({ error: "Prix invalide." }, 400);
            const end = start + duration;
            if (!body.force) {
              const clash = await q(
                `select name, slot_min as s from bookings
                   where barber = $1 and slot_date = $2 and status in ('confirmed','pending')
                     and slot_min < $4::int and slot_min + coalesce(duration_min, 30) > $3::int
                 union all
                 select name, start_min from planity_bookings
                   where barber = $1 and slot_date = $2 and status = 'confirmed'
                     and start_min < $4::int and end_min > $3::int
                 limit 1`,
                [body.barber, body.date, start, end]
              );
              const c = (clash.rows || [])[0];
              if (c) return json({ error: `${body.barber} a déjà ${c.name} à ${hhmm(Number(c.s))}.`, clash: true }, 409);
            }
            const id = "direct:" + token();
            await q(
              `insert into planity_bookings
                 (id, barber, service, price, slot_date, start_min, end_min, name, phone, source)
               values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'direct')`,
              [id, body.barber, cleanText(body.service, 120) || "RDV", price, body.date, start, end,
               name, cleanText(body.phone, 25) || null]
            );
            return json({ ok: true, id });
          }

          // What the client already paid online for a Planity (or direct)
          // booking: 0 / empty = nothing, otherwise the amount.
          if (body.op === "ext-paid") {
            const v = body.prepaid === "" || body.prepaid == null ? 0 : Number(String(body.prepaid).replace(",", "."));
            if (!(v >= 0 && v < 1000)) return json({ error: "Montant invalide." }, 400);
            const r = await q(
              "update planity_bookings set prepaid = $2 where id = $1 returning id",
              [String(body.id || ""), v > 0 ? v : null]
            );
            if (!(r.rows || []).length) return json({ error: "Rendez-vous introuvable." }, 404);
            return json({ ok: true });
          }

          // The client changed his mind at the shop: new prestation and/or
          // price on a Planity or direct booking. With a duration, the end
          // time follows, so the website keeps the slot blocked. edited_at
          // keeps the change when the email is read again or prices change.
          if (body.op === "ext-edit") {
            const id = String(body.id || "");
            const service = body.service == null ? null : cleanText(body.service, 120);
            const price = body.price === "" || body.price == null ? null : Number(String(body.price).replace(",", "."));
            if (price != null && !(price >= 0 && price < 1000)) return json({ error: "Prix invalide." }, 400);
            const dur = body.duration == null || body.duration === "" ? null : Math.round(Number(body.duration));
            if (dur != null && !(dur >= 5 && dur <= 240)) return json({ error: "Durée invalide." }, 400);
            if (service == null && price == null) return json({ error: "Rien à changer." }, 400);
            const r = await q(
              `update planity_bookings set
                 service = coalesce($2, service),
                 price = coalesce($3, price),
                 end_min = case when $4::int is null then end_min else start_min + $4::int end,
                 edited_at = now()
               where id = $1 and status = 'confirmed' and cashed_at is null
               returning id`,
              [id, service || null, price, dur]
            );
            if (!(r.rows || []).length) {
              return json({ error: "Rendez-vous introuvable ou déjà encaissé." }, 404);
            }
            return json({ ok: true });
          }

          // Encaisser done in the counter app (website, Planity or direct).
          // undo: true clears it, for a sale that was deleted afterwards.
          if (body.op === "cashed") {
            const id = String(body.id || "");
            const v = body.undo ? null : new Date().toISOString();
            let r = await q("update bookings set cashed_at = $2 where id = $1 returning id", [id, v]);
            if (!(r.rows || []).length) {
              r = await q("update planity_bookings set cashed_at = $2 where id = $1 returning id", [id, v]);
            }
            if (!(r.rows || []).length) return json({ error: "Rendez-vous introuvable." }, 404);
            return json({ ok: true });
          }

          if (body.op === "ext-cancel") {
            const r = await q(
              `update planity_bookings set status = 'cancelled', cancelled_at = now()
               where id = $1 and status = 'confirmed' returning id`,
              [String(body.id || "")]
            );
            if (!(r.rows || []).length) return json({ error: "Rendez-vous introuvable ou déjà annulé." }, 404);
            return json({ ok: true });
          }

          return json({ error: "Unknown op" }, 400);
        }

        return json({ error: "Not found" }, 404);
      }

      // ── Counter-app events feed (unchanged) ────────────────────────────
      if (request.method === "GET") {
        await ensureEventsColumns();
        const out = await q(
          "select id, type, barber, amount, method, ts, deleted_at, coupon, rdv, prepaid, created_at from events order by ts desc limit 5000"
        );
        return json(out.rows || []);
      }

      if (request.method === "POST") {
        const body = await request.json();
        await ensureEventsColumns();

        if (body.op === "insert") {
          const r = body.row || {};
          await q(
            "insert into events (id, type, barber, amount, method, ts, coupon, rdv, prepaid) " +
              "values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (id) do nothing",
            [
              r.id,
              r.type,
              r.barber ?? null,
              r.amount == null ? null : Math.round(Number(r.amount)), // whole euros
              r.method ?? null,
              r.ts,
              r.coupon === true,
              r.rdv === true,
              Number(r.prepaid) > 0 ? Number(r.prepaid) : null,
            ]
          );
          return json({ ok: true });
        }

        if (body.op === "update") {
          const p = body.patch || {};
          const sets = ["amount=$1"];
          const vals = [p.amount == null ? p.amount : Math.round(Number(p.amount))];
          let i = 2;
          if (p.method !== undefined) {
            sets.push("method=$" + i++);
            vals.push(p.method);
          }
          if (p.coupon !== undefined) {
            sets.push("coupon=$" + i++);
            vals.push(p.coupon === true);
          }
          if (p.rdv !== undefined) {
            sets.push("rdv=$" + i++);
            vals.push(p.rdv === true);
          }
          // Encaisser on an RDV moves its sale to the time it was paid.
          if (p.ts !== undefined && Number.isFinite(Number(p.ts)) && Number(p.ts) > 1.6e12 && Number(p.ts) < 4.1e12) {
            sets.push("ts=$" + i++);
            vals.push(Math.round(Number(p.ts)));
          }
          if (typeof p.barber === "string" && p.barber.trim()) {
            sets.push("barber=$" + i++);
            vals.push(p.barber.trim().slice(0, 40));
          }
          if (p.prepaid !== undefined) {
            sets.push("prepaid=$" + i++);
            vals.push(Number(p.prepaid) > 0 ? Number(p.prepaid) : null);
          }
          vals.push(body.id);
          await q(
            "update events set " + sets.join(", ") + " where id=$" + i,
            vals
          );
          return json({ ok: true });
        }

        if (body.op === "delete") {
          // soft delete — keep the row so the owner always has a trace
          await q("update events set deleted_at = now() where id=$1", [body.id]);
          return json({ ok: true });
        }

        return json({ error: "Unknown op" }, 400);
      }

      return json({ error: "Method not allowed" }, 405);
    } catch (err) {
      return json({ error: String(err && err.message ? err.message : err) }, 500);
    }
    } finally {
      if (invalidates) memo.clear();
    }
  },

  // ── Cron: the pre-appointment promotional email ──────────────────────────
  // Runs on a Cloudflare Cron Trigger (every 5 minutes). Sends the shop's
  // promotion to anyone whose appointment starts within the next hour and who
  // has not already received it.
  //
  // Doing it here rather than at booking time means a customer who cancels
  // never gets it, and someone booking three weeks ahead is not emailed three
  // weeks early.
  async scheduled(event, env, ctx) {
    if (!env.RESEND_API_KEY) return;

    // Skip without touching Neon outside the promo window, and on two runs
    // out of three — see PROMO_CRON_FROM / PROMO_EVERY_MIN at the top.
    const t = shopNow().minutes;
    if (t < PROMO_CRON_FROM || t > PROMO_CRON_TO) return;
    if (t % PROMO_EVERY_MIN >= 5) return;

    let q;
    try {
      q = makeQuery(env);
    } catch (e) {
      return;
    }

    try {
      // `slot_date + slot_min` is wall-clock time in the shop; `at time zone`
      // turns it into a real instant so the comparison survives DST.
      const due = await q(
        `select b.id, b.name, b.email, b.slot_date, b.slot_min, b.barber
         from bookings b
         where b.status = 'confirmed'
           and b.promo_sent_at is null
           and b.email is not null
           and not exists (
             select 1 from marketing_optout m where m.email = lower(b.email)
           )
           and ((b.slot_date + (b.slot_min || ' minutes')::interval)
                 at time zone 'Europe/Paris') between now() and now() + interval '60 minutes'
         limit 50`
      );

      // Must point at this Worker: the website has no /api, so a link built on
      // SITE_URL returned 404 and nobody could actually unsubscribe.
      const api = env.API_URL || DEFAULT_API_ORIGIN;

      for (const row of due.rows || []) {
        // Claim it first: if the send fails we would rather skip one promo
        // than risk emailing the same customer on every cron tick.
        const claimed = await q(
          "update bookings set promo_sent_at = now() where id = $1 and promo_sent_at is null",
          [row.id]
        );
        if (Number(claimed.rowCount || 0) === 0) continue;

        const unsub = await unsubUrl(env, api, row.email);

        const when = `à ${hhmm(Number(row.slot_min)).replace(":", "h")} avec ${row.barber}`;

        await sendMail(
          env,
          row.email,
          PROMO_SUBJECT,
          promoLines(String(row.name || "").split(/\s+/)[0] || "", when).concat([
            ``,
            `—`,
            `Vous recevez cet email car vous avez réservé chez Luxury Barber.`,
            `Ne plus recevoir nos actualités : ${unsub}`,
          ]),
          { "List-Unsubscribe": `<${unsub}>` }
        );
      }

      // A busy promo run already used most of the subrequest budget.
      if ((due.rows || []).length > 10) return;
      const site = env.SITE_URL || "https://luxurybarber80.fr";
      const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "";

      // Unfinished bookings: left the card step and haven't booked since.
      // One reminder per address per week, only while the slot is still ahead.
      const left = await q(
        `select b.id, b.name, b.email, b.slot_date, b.slot_min, coalesce(s.label, b.service) as label
         from bookings b
         left join services s on s.id = b.service
         where b.status in ('expired', 'cancelled') and b.payment_status = 'pending'
           and b.email is not null and b.abandon_sent_at is null
           and b.created_at between now() - interval '1 day'
                                and now() - $1::int * interval '1 minute'
           and ((b.slot_date + (b.slot_min || ' minutes')::interval)
                 at time zone 'Europe/Paris') > now() + interval '1 hour'
           and not exists (select 1 from marketing_optout m where m.email = lower(b.email))
           and not exists (select 1 from bookings o
                           where lower(o.email) = lower(b.email) and o.created_at > b.created_at
                             and o.status in ('confirmed', 'pending'))
           and not exists (select 1 from bookings o
                           where lower(o.email) = lower(b.email)
                             and o.abandon_sent_at > now() - interval '7 days')
         order by b.created_at
         limit $2`,
        [ABANDON_AFTER_MIN, REMINDERS_PER_RUN]
      );
      const seen = new Set();
      for (const row of left.rows || []) {
        const to = String(row.email).toLowerCase();
        if (seen.has(to)) continue;
        seen.add(to);
        const claimed = await q(
          "update bookings set abandon_sent_at = now() where id = $1 and abandon_sent_at is null",
          [row.id]
        );
        if (Number(claimed.rowCount || 0) === 0) continue;
        const unsub = await unsubUrl(env, api, to);
        const when = `le ${String(row.slot_date).slice(0, 10)} à ${hhmm(Number(row.slot_min)).replace(":", "h")}`;
        await sendMail(
          env,
          to,
          "Votre rendez-vous n'est pas encore confirmé",
          abandonLines(firstName(row.name), row.label, when, site, unsub),
          { "List-Unsubscribe": `<${unsub}>` }
        );
      }

      // Come-back reminder, COMEBACK_DAYS after a website appointment, sent
      // during the day only, and skipped if they already booked again (here
      // or on Planity) or got one in the last 25 days.
      if (t < 10 * 60 || t > 19 * 60) return;
      const back = await q(
        `select b.id, b.name, b.email, b.barber
         from bookings b
         where b.status = 'confirmed' and b.email is not null and b.comeback_sent_at is null
           and b.payment_status not in ('charged', 'charge_failed')
           and b.slot_date between $1::date - $3::int and $1::date - $2::int
           and not exists (select 1 from marketing_optout m where m.email = lower(b.email))
           and not exists (select 1 from bookings o
                           where lower(o.email) = lower(b.email) and o.slot_date > b.slot_date
                             and o.status in ('confirmed', 'pending'))
           and not exists (select 1 from planity_bookings p
                           where lower(p.email) = lower(b.email) and p.slot_date > b.slot_date
                             and p.status = 'confirmed')
           and not exists (select 1 from bookings o
                           where lower(o.email) = lower(b.email)
                             and o.comeback_sent_at > now() - interval '25 days')
         order by b.slot_date
         limit $4`,
        [shopNow().date, COMEBACK_DAYS, COMEBACK_MAX_DAYS, REMINDERS_PER_RUN]
      );
      seen.clear();
      for (const row of back.rows || []) {
        const to = String(row.email).toLowerCase();
        if (seen.has(to)) continue;
        seen.add(to);
        const claimed = await q(
          "update bookings set comeback_sent_at = now() where id = $1 and comeback_sent_at is null",
          [row.id]
        );
        if (Number(claimed.rowCount || 0) === 0) continue;
        const unsub = await unsubUrl(env, api, to);
        await sendMail(
          env,
          to,
          "C'est l'heure de votre coupe ✂️",
          comebackLines(firstName(row.name), row.barber, site, unsub),
          { "List-Unsubscribe": `<${unsub}>` }
        );
      }
    } catch (e) {
      // A failed run is retried on the next tick; nothing else depends on it.
    }
  },
};
