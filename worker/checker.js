// What to alert about: the same rules and wording as scripts/check_missed.py, kept in step with it by
// scripts/test_worker_parity.py. No network or clock in here, so it can be tested on its own.
export const GRACE_MIN = 20;          // alert this long after a dose is due
export const GIVE_UP_HOURS = 3;       // stop alerting about a dose after this long

// Keep in step with SLOTS in index.html and check_missed.py. Bedtime (hour 24) is due at midnight
// but belongs to the previous day's row, same as the paper sheet.
export const SLOTS = [
  ["early", "Early", "8:00 AM", 8, "Pimobendan 7.5 mg and Diltiazem 60 mg"],
  ["late", "Late Morning", "10:00 AM", 10, "Furosemide 40 mg and Digoxin 0.0625 mg"],
  ["afternoon", "Afternoon", "4:00 PM", 16, "Pimobendan 7.5 mg and Diltiazem 60 mg"],
  ["evening", "Evening", "10:00 PM", 22, "Furosemide 40 mg and Digoxin 0.0625 mg"],
  ["bedtime", "Bedtime", "12:00 AM", 24, "Pimobendan 7.5 mg and Diltiazem 60 mg"],
];

const FMT = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
/** Toronto's wall clock, as if it were UTC, so doses follow the clock on the wall across time changes. */
export function wall(ms) {
  const p = Object.fromEntries(FMT.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) + (ms % 1000);
}
const ymd = (w) => new Date(w).toISOString().slice(0, 10);
const HOUR = 3600e3, DAY = 24 * HOUR;

/** Turns a Firestore REST value into plain JavaScript. */
export function plain(v) {
  if ("mapValue" in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, plain(x)]));
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(plain);
  for (const k of ["stringValue", "booleanValue", "integerValue", "doubleValue", "timestampValue"]) if (k in v) return v[k];
  return null;
}

/** Every dose whose alert window is open right now. */
export function dueDoses(now) {
  const w = wall(now), midnight = Math.floor(w / DAY) * DAY, out = [];
  for (const back of [0, 1]) for (const slot of SLOTS) {
    const day = midnight - back * DAY, due = day + slot[3] * HOUR;
    if (due + GRACE_MIN * 60e3 <= w && w < due + GIVE_UP_HOURS * HOUR) out.push([ymd(day), slot]);
  }
  return out;
}

const frac = (n) => { const w = Math.trunc(n), r = Math.round((n - w) * 4); return (w ? String(w) : "") + ["", "\u00bc", "\u00bd", "\u00be"][r] || "0"; };
const slotKeys = (m) => String(m.slots || "").split(",");
function eachText(m) {
  const n = Number(m.dose || 1), form = m.form || "tablet";
  const eye = { left: "left eye", right: "right eye" }[m.eye] || "both eyes";
  if (form === "ointment") return `${frac(n)}-inch strip, ${eye}`;
  if (form === "drops") return `${frac(n)} drop${n > 1 ? "s" : ""}, ${eye}`;
  const unit = { ml: ["ml", "ml"], capsule: ["capsule", "capsules"] }[form] || ["tablet", "tablets"];
  return `${frac(n)} ${unit[n > 1 ? 1 : 0]}`;
}
function doseText(m) {
  if (m.form === "drops" || m.form === "ointment") return eachText(m);
  const n = Number(m.dose || 1);
  return n === 1 ? m.strength || "" : `${n} x ${m.strength || m.form || ""}`;
}
const listed = (a) => a.length === 1 ? a[0] : a.slice(0, -1).join(", ") + " and " + a[a.length - 1];

/** The alerts to send now: [{ marker, payload }]. getDay(date) gives that day's logged slots; alerted(marker) says if it went out already. */
export async function decide(now, meds, getDay, alerted) {
  const pet = meds.pet && meds.pet.name ? String(meds.pet.name).slice(0, 24) : "Yuki";
  const added = Object.entries(meds).filter(([, m]) => m.custom === "yes" && m.stopped !== "yes");
  const out = [];
  for (const [date, slot] of dueDoses(now)) {
    const [key, name, time, , base] = slot, marker = `${date}_${key}`;
    if ((await getDay(date))[key] || await alerted(marker)) continue;
    const extra = added.filter(([, m]) => slotKeys(m).includes(key)).map(([, m]) => `${m.name} ${doseText(m)}`.trim());
    const text = extra.length ? listed([...base.split(" and "), ...extra]) : base;
    out.push({ marker, payload: { title: `${pet}'s ${name} dose isn't logged`,
      body: `Due at ${time}: ${text}. Tap to log it if it's been given.`, tag: marker, url: "./#today", date, slot: key } });
  }
  // Newly added medicines, announced once (unless the person adding it turned that off)
  for (const [key, m] of added) {
    if (m.tell === "no" || !m.added) continue;
    const at = Date.parse(m.added);
    if (Number.isNaN(at)) continue;
    const age = wall(now) - wall(at);
    if (age < 0 || age > 48 * HOUR) continue;
    const marker = `${ymd(wall(at))}_new${key}`;
    if (await alerted(marker)) continue;
    const mine = SLOTS.filter((s) => slotKeys(m).includes(s[0]));
    if (!mine.length) continue;
    const freq = { 1: "once a day", 2: "twice a day", 3: "three times a day" }[mine.length] || `${mine.length} times a day`;
    let body = `${eachText(m)}, ${freq}, at ${listed(mine.map((s) => s[2].replace(":00", "")))}.`;
    if (m.purpose) body += ` ${m.purpose}`;
    if (m.addedBy) body += ` Added by ${m.addedBy}.`;
    out.push({ marker, payload: { title: `New med for ${pet}: ${m.name ?? key} ${m.strength || ""}`.trim(), body, tag: marker, url: "./#today" } });
  }
  return { pet, out };
}
