// Liest Runden und Sekundenwerte aus der Original-Aktivitätsdatei (FIT im ZIP)
// und findet darin schnelle Abschnitte wie Intervalle, Tempoblöcke oder Rennen.
import { inflateRawSync } from 'node:zlib';

export function entpacke(b) {
  if (b.length > 12 && b.toString('latin1', 8, 12) === '.FIT') return b;
  let e = b.length - 22; while (e >= 0 && b.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('kein ZIP');
  let p = b.readUInt32LE(e + 16);
  for (let i = b.readUInt16LE(e + 10); i > 0; i--) {
    const art = b.readUInt16LE(p + 10), len = b.readUInt32LE(p + 20), n = b.readUInt16LE(p + 28), o = b.readUInt32LE(p + 42);
    if (/\.fit$/i.test(b.toString('latin1', p + 46, p + 46 + n))) {
      const s = o + 30 + b.readUInt16LE(o + 26) + b.readUInt16LE(o + 28), d = b.subarray(s, s + len);
      return art === 8 ? inflateRawSync(d) : d;
    }
    p += 46 + n + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return null;
}

const FELDER = { 19: { 2: 'start', 8: 'ms', 9: 'cm', 15: 'hf', 23: 'art', 24: 'grund', 71: 'schritt' }, 20: { 253: 't', 5: 'cm', 3: 'hf' } };
export function lies(b) {
  const runden = [], punkte = [], def = {}; let p = b[0], zeit = 0;
  const ende = Math.min(b.length, b[0] + b.readUInt32LE(4));
  while (p < ende) {
    const k = b[p++]; let nr = k & 15, t = null;
    if (k & 128) { nr = (k >> 5) & 3; const o = k & 31; zeit += (o - (zeit & 31)) & 31; t = zeit; }
    else if (k & 64) {
      const gross = b[p + 1] === 1, g = gross ? b.readUInt16BE(p + 2) : b.readUInt16LE(p + 2), f = [];
      let n = b[p + 4]; p += 5;
      for (; n > 0; n--, p += 3) f.push([b[p], b[p + 1]]);
      let zusatz = 0; if (k & 32) { n = b[p++]; for (; n > 0; n--, p += 3) zusatz += b[p + 1]; }
      def[nr] = { gross, g, f, zusatz }; continue;
    }
    const d = def[nr]; if (!d) throw new Error('FIT beschädigt');
    const w = {}, namen = FELDER[d.g];
    for (const [feld, len] of d.f) {
      if ((namen?.[feld] || feld === 253) && (len === 1 || len === 2 || len === 4) && p + len <= b.length) {
        const v = d.gross ? b.readUIntBE(p, len) : b.readUIntLE(p, len);
        if (v !== 2 ** (8 * len) - 1) { if (feld === 253) zeit = v; if (namen?.[feld]) w[namen[feld]] = v; }
      }
      p += len;
    }
    p += d.zusatz;
    if (d.g === 19) runden.push(w);
    if (d.g === 20) { w.t ??= t ?? zeit; if (w.cm != null) punkte.push(w); }
  }
  return { runden, punkte };
}

const TEMPO = 245;                       // schneller als 4:05 min/km gilt als schneller Abschnitt
const SCHNELL = 1000 / TEMPO, MIN_S = 25, MIN_M = 150;
const passt = t => t.s >= MIN_S && t.m >= MIN_M;

function ausRunden(runden) {
  const o = []; let vorher = null;
  for (const r of runden) {
    const m = (r.cm || 0) / 100, s = (r.ms || 0) / 1000, schnell = s > 5 && m / s >= SCHNELL && ![1, 2, 3].includes(r.art);
    if (schnell) {
      const l = o.at(-1);                // automatische Kilometer-Runden innerhalb eines Abschnitts zusammenfassen
      if (l && vorher?.schnell && vorher.r.grund === 2 && vorher.r.schritt === r.schritt) { l.hs += (r.hf || 0) * s; l.m += m; l.s += s; }
      else o.push({ m, s, hs: (r.hf || 0) * s });
    }
    if (s > 1) vorher = { schnell, r };
  }
  return o.map(t => ({ m: t.m, s: t.s, hf: t.hs / t.s })).filter(passt);
}
function ausPunkten(p) {
  if (p.length < 60) return [];
  const o = []; let a = 0, z = 0, von = null, bis = null;
  const zu = () => { if (von === null) return; const x = p.slice(von, bis + 1), h = x.map(q => q.hf).filter(Boolean);
    o.push({ m: (p[bis].cm - p[von].cm) / 100, s: p[bis].t - p[von].t, hf: h.length ? h.reduce((c, d) => c + d) / h.length : 0 }); von = null; };
  for (let i = 0; i < p.length; i++) {
    while (p[a].t < p[i].t - 8) a++; while (z < p.length - 1 && p[z + 1].t <= p[i].t + 8) z++;
    const dt = p[z].t - p[a].t, v = dt > 0 ? (p[z].cm - p[a].cm) / 100 / dt : 0;
    if (v >= SCHNELL) { if (von !== null && p[i].t - p[bis].t > 12) zu(); von ??= i; bis = i; }
  }
  zu(); return o.filter(t => passt(t) && t.m / t.s >= SCHNELL);
}
const summe = l => l.reduce((a, t) => a + t.m, 0);
export function schnelleTeile({ runden, punkte }) {
  const P = ausPunkten(punkte), R = ausRunden(runden);
  const gedrueckt = runden.some((r, i) => i < runden.length - 1 && r.grund === 0 || r.schritt != null || [1, 4].includes(r.art));
  const nimm = gedrueckt && R.length && (!P.length || Math.abs(summe(R) - summe(P)) <= .2 * summe(P));
  return { ca: !nimm, teile: (nimm ? R : P).map(t => ({ m: Math.round(t.m), s: +t.s.toFixed(1), hf: Math.round(t.hf) || null })) };
}
