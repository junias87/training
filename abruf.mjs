// Holt eigene Garmin-Daten (nur lesend), verschlüsselt sie mit dem Seitenpasswort
// und legt sie als seite/daten.json ab. Das Protokoll ist öffentlich: nie Messwerte ausgeben.
import { writeFile } from 'node:fs/promises';
import { webcrypto as krypto } from 'node:crypto';
import { entpacke, lies, schnelleTeile, unterVier } from './fit.mjs';

const BASIS = process.env.TEST_BASIS || 'https://personal.connectapi.garmin.com';
const { GARMIN_KEY = '', SEITEN_PASSWORT = '', PLAN = '' } = process.env;
const ende = t => { console.error('FEHLER: ' + t); process.exit(1); };
const key = GARMIN_KEY.replace(/[^\x21-\x7e]/g, '');
const passwort = SEITEN_PASSWORT.trim();
if (!key) ende('Secret GARMIN_KEY fehlt.');
if (passwort.length < 16) ende('Secret SEITEN_PASSWORT fehlt oder hat weniger als 16 Zeichen.');
let plan;
try { plan = JSON.parse(PLAN.replace(/^\uFEFF/, '')); if (!Array.isArray(plan) || !plan[0].datum) throw 0; }
catch { ende('Secret PLAN fehlt oder ist unvollständig eingefügt.'); }

const warte = ms => new Promise(r => setTimeout(r, ms));
const berlin = d => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin' }).format(d);
const plus = (tag, n) => { const d = new Date(tag + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const zahl = (w, s = 0) => (w === null || w === undefined || w === '' || !Number.isFinite(+w)) ? null : +(+w).toFixed(s);

let token;
try {
  const r = await fetch(BASIS + '/personalapitoken-service/personal-api/personal-api-key/token',
    { method: 'POST', headers: { Authorization: 'ApiKey ' + key, Accept: '*/*' }, signal: AbortSignal.timeout(30000) });
  if ([400, 401, 403].includes(r.status)) ende(`Garmin lehnt die Anmeldung ab (Status ${r.status}). Schlüssel falsch, abgelaufen oder Zugriff von GitHub blockiert.`);
  if (!r.ok) ende(`Garmin-Anmeldung fehlgeschlagen (Status ${r.status}).`);
  token = (await r.text()).trim();
} catch (e) { ende('Garmin nicht erreichbar.'); }

const probleme = [];
async function lade(quelle, pfad) {
  for (let v = 0; v < 2; v++) {
    try {
      const r = await fetch(BASIS + pfad, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' }, signal: AbortSignal.timeout(60000) });
      if (r.status === 404 || r.status === 204) return null;
      if (r.ok) { const t = await r.text(); await warte(300); return t.trim() ? JSON.parse(t) : null; }
    } catch { /* zweiter Versuch */ }
    await warte(3000);
  }
  if (!probleme.includes(quelle)) probleme.push(quelle);
  return null;
}

const tage = {}, akt = {};
const setze = (datum, werte) => { if (!datum) return; const d = String(datum).slice(0, 10); const t = tage[d] ??= { datum: d };
  for (const [k, w] of Object.entries(werte)) if (w !== null && w !== undefined) t[k] = w; };
const min = s => s === null || s === undefined ? null : Math.round(s / 60);
const liste = x => Array.isArray(x) ? x : [];

const heute = berlin(new Date());
let von = plus(heute, -83); if (von > '2026-11-30' && heute >= '2026-11-30') von = '2026-11-30';
while (von <= heute) {
  let bis = plus(von, 27); if (bis > heute) bis = heute;
  for (const s of liste(await lade('Schlaf', `/sleep-service/sleep/dailySleepSummariesByDate?startDate=${von}&endDate=${bis}`)))
    if (s.sleepTimeSeconds) setze(s.calendarDate, { schlafMin: min(s.sleepTimeSeconds), tiefMin: min(s.deepSleepSeconds), remMin: min(s.remSleepSeconds), schlafScore: zahl(s.sleepScores?.overall?.value) });
  for (const s of liste((await lade('HRV', `/hrv-service/hrv/daily/${von}/${bis}`))?.hrvSummaries))
    setze(s.calendarDate, { hrv: zahl(s.lastNightAvg), hrv7: zahl(s.weeklyAvg), hrvVon: zahl(s.baseline?.balancedLow), hrvBis: zahl(s.baseline?.balancedUpper) });
  for (const s of liste((await lade('Tageswerte', `/usersummary-service/v2/dailysummaries?startDate=${von}&endDate=${bis}`))?.data))
    setze(s.calendarDate, { ruhepuls: zahl(s.heartRate?.restingValue), stress: s.stress?.avgLevel >= 0 ? zahl(s.stress.avgLevel) : null, bbMax: zahl(s.bodyBattery?.maxValue) });
  for (const s of liste(await lade('VO2max', `/metrics-service/metrics/maxmet/daily/${von}/${bis}`)))
    if (s.generic?.calendarDate) setze(s.generic.calendarDate, { vo2max: zahl(s.generic.vo2MaxPreciseValue ?? s.generic.vo2MaxValue, 1) });
  for (let start = 0; ; start += 100) {
    const l = liste(await lade('Aktivitäten', `/activitylist-service/activities/search/activities?start=${start}&limit=100&startDate=${von}&endDate=${bis}`));
    for (const a of l) if (a.activityId) akt[a.activityId] = {
      id: a.activityId,
      start: String(a.startTimeLocal).slice(0, 16).replace(' ', 'T'), art: a.activityType?.typeKey ?? '',
      km: a.distance ? zahl(a.distance / 1000, 2) : null, min: zahl(a.duration / 60, 1), puls: zahl(a.averageHR), pulsMax: zahl(a.maxHR), last: zahl(a.activityTrainingLoad) };
    if (l.length < 100) break;
  }
  von = plus(bis, 1);
}
const zonen = liste(await lade('Pulszonen', '/biometric-service/heartRateZones/v2'));
const z = zonen.find(x => x.sport === 'RUNNING') ?? zonen.find(x => x.sport === 'DEFAULT') ?? zonen[0];
const puls = z ? { schwelle: zahl(z.lactateThresholdHeartRateUsed), max: zahl(z.maxHeartRateUsed) } : null;
if (['Schlaf', 'HRV', 'Tageswerte', 'Aktivitäten'].every(q => probleme.includes(q))) ende('Keine Daten von Garmin erhalten.');

const enc = new TextEncoder(), b64 = u => Buffer.from(u).toString('base64');
const iter = 600000;
const salt = new Uint8Array(await krypto.subtle.digest('SHA-256', enc.encode('training:' + (process.env.GITHUB_REPOSITORY || 'lokal')))).slice(0, 16);
const roh = await krypto.subtle.importKey('raw', enc.encode(passwort), 'PBKDF2', false, ['deriveKey']);
const k = await krypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, roh, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

// Intervalle: je Lauf seit Planbeginn einmal die Original-Datei auswerten, Ergebnis aus dem letzten Stand übernehmen
const AUSWERTUNG = 2, alt = {}; let jahr = null;
try {
  const [wem, was] = (process.env.GITHUB_REPOSITORY || '/').split('/');
  const r = await fetch(process.env.TEST_SEITE || `https://${wem}.github.io/${was}/daten.json?${Date.now()}`, { signal: AbortSignal.timeout(20000) });
  if (r.ok) { const p = await r.json(), u = t => Buffer.from(t, 'base64');
    const d = JSON.parse(new TextDecoder().decode(await krypto.subtle.decrypt({ name: 'AES-GCM', iv: u(p.iv) }, k, u(p.ct))));
    for (const a of d.aktivitaeten) if (a.iv === AUSWERTUNG) alt[a.id] = a;
    if (d.jahr?.v === 1) jahr = d.jahr; }
} catch { /* erster Lauf oder neues Passwort: alles neu auswerten */ }
async function hole(id) {
  let grund = 'Netz';
  try {
    let r;
    for (const accept of ['application/zip, application/x-zip-compressed, application/octet-stream', '*/*']) {
      r = await fetch(`${BASIS}/download-service/files/activity/${id}`, { headers: { Authorization: 'Bearer ' + token, Accept: accept }, signal: AbortSignal.timeout(60000) });
      if (r.ok) break;
      await warte(1500);
    }
    if (!r.ok) return { grund: 'Status ' + r.status };
    grund = 'Datei leer'; const roh = Buffer.from(await r.arrayBuffer()); if (!roh.length) throw 0;
    grund = 'Dateiformat'; const f = entpacke(roh); if (!f) throw 0;
    grund = 'Dateiinhalt'; return { datei: lies(f) };
  } catch { return { grund }; }
}
let geladen = 0;
for (const a of Object.values(akt).sort((x, y) => x.start < y.start ? 1 : -1)) {
  if (!/running/.test(a.art) || /trail/.test(a.art) || !a.km || a.start.slice(0, 10) < plan[0].datum) continue;
  const v = alt[a.id];
  if (v && v.km === a.km && v.min === a.min) { a.iv = v.iv; if (v.teile) { a.teile = v.teile; a.ca = v.ca; } continue; }
  if (geladen++ >= 20) continue;
  const { datei, grund } = await hole(a.id);
  try {
    if (!datei) throw 0;
    const e = schnelleTeile(datei); if (e.teile.length) { a.teile = e.teile; a.ca = e.ca; }
    a.iv = AUSWERTUNG;
  } catch { const t = `Intervalle (${grund || 'Auswertung'})`; if (!probleme.includes(t)) probleme.push(t); }
  await warte(300);
}

// Laufjahr 2026: jede Datei einmal auswerten, höchstens 110 je Abruf, Rest beim nächsten Mal
const JAHR = 2026;
if (!jahr?.fertig) {
  jahr ??= { v: 1, jahr: JAHR, l: {} };
  const L = {}; let vollstaendig = true;
  for (let v = JAHR + '-01-01', letzter = heute < JAHR + '-12-31' ? heute : JAHR + '-12-31'; v <= letzter; v = plus(v, 14)) {
    const b = plus(v, 13) > letzter ? letzter : plus(v, 13), l = await lade('Laufjahr', `/activitylist-service/activities/search/activities?start=0&limit=100&startDate=${v}&endDate=${b}`);
    if (!Array.isArray(l)) vollstaendig = vollstaendig && !probleme.includes('Laufjahr');
    for (const a of liste(l)) if (/running/.test(a.activityType?.typeKey ?? '') && a.distance > 100) L[a.activityId] = { d: String(a.startTimeLocal).slice(0, 10), km: zahl(a.distance / 1000, 2), min: zahl(a.duration / 60, 1) };
  }
  if (vollstaendig) {
    const bis = Date.now() + 6 * 60000; let n = 0, fehler = 0;
    for (const [id, a] of Object.entries(L)) { const w = jahr.l[id]; if (w && w.km === a.km && w.min === a.min) L[id] = w; }
    for (const [id, a] of Object.entries(L)) {
      if (a.ok || n >= 110 || fehler >= 5 || Date.now() > bis) continue;
      n++; const { datei, grund } = await hole(id);
      try { if (datei) { Object.assign(a, unterVier(datei), { ok: 1 }); fehler = 0; } else if (grund === 'Status 404') a.ok = 2; else fehler++; } catch { fehler++; }
      await warte(300);
    }
    jahr.l = L; jahr.fertig = heute >= (JAHR + 1) + '-01-04' && Object.values(L).every(a => a.ok);
  }
}

const inhalt = { version: 1, stand: new Date().toISOString(), probleme, puls, plan, jahr,
  tage: Object.values(tage).sort((a, b) => a.datum < b.datum ? -1 : 1),
  aktivitaeten: Object.values(akt).sort((a, b) => a.start < b.start ? -1 : 1) };


const iv = krypto.getRandomValues(new Uint8Array(12));
const ct = new Uint8Array(await krypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, enc.encode(JSON.stringify(inhalt))));
await writeFile(new URL('./seite/daten.json', import.meta.url), JSON.stringify({ v: 1, iter, salt: b64(salt), iv: b64(iv), ct: b64(ct) }));
console.log(probleme.length ? 'Teilweise geladen, ohne: ' + probleme.join(', ') : 'Alle Quellen geladen.');
