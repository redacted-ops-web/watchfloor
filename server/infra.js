// INTSUM infrastructure collector. Run from repo root: node server/infra.js [--force] [--power-csv path] [--airports-csv path]
// Two open datasets, no key, both static enough to refresh weekly:
//   WRI Global Power Plant Database (CC BY 4.0): plants of 1000 MW or more
//   OurAirports (public domain): large airports
// Writes data/infra.json: { checkedAt, ok, power:[[lat, lon, mw, fuel, name, country]], airports:[[lat, lon, name, iata, country]] }
// A run within 7 days of the last good one is skipped. Each dataset keeps its old rows if its download fails.
// If the power-plant download URLs ever move, download the CSV by hand and pass it with --power-csv.
const fs = require('fs');
const OUT = 'data/infra.json';
const POWER_URLS = [
  'https://raw.githubusercontent.com/wri/global-power-plant-database/master/output_database/global_power_plant_database.csv',
  'https://raw.githubusercontent.com/wri/global-power-plant-database/main/output_database/global_power_plant_database.csv',
  'https://raw.githubusercontent.com/wri/global-power-plant-database/master/source_databases_csv/database_WRI.csv'
];
const AIRPORT_URLS = ['https://davidmegginson.github.io/ourairports-data/airports.csv', 'https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/airports.csv'];
const MIN_MW = 1000;

// Small RFC 4180 CSV reader (quoted fields, doubled quotes, CRLF).
function parseCsv(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); f = ''; rows.push(row); row = []; }
    else if (c !== '\r') f += c;
  }
  if (f.length || row.length) { row.push(f); rows.push(row); }
  return rows;
}
function table(text) {
  const r = parseCsv(String(text || '').replace(/^﻿/, '')); if (r.length < 2) return null;
  const h = r[0].map(x => x.trim()), idx = {}; h.forEach((x, i) => { idx[x] = i; });
  return { idx, rows: r.slice(1).filter(x => x.length > 3) };
}
const r3 = v => Math.round(v * 1000) / 1000;
function parsePower(text) {
  const t = table(text); if (!t) return null;
  const I = t.idx; if (I.capacity_mw == null || I.latitude == null || I.longitude == null || I.primary_fuel == null) return null;
  const out = [];
  t.rows.forEach(c => {
    const mw = parseFloat(c[I.capacity_mw]), lat = parseFloat(c[I.latitude]), lon = parseFloat(c[I.longitude]);
    if (!isFinite(mw) || mw < MIN_MW || !isFinite(lat) || !isFinite(lon)) return;
    out.push([r3(lat), r3(lon), Math.round(mw), String(c[I.primary_fuel] || '').trim(), String(c[I.name] || '').trim().slice(0, 80), String(c[I.country_long != null ? I.country_long : I.country] || '').trim()]);
  });
  out.sort((a, b) => b[2] - a[2]);
  return out;
}
function parseAirports(text) {
  const t = table(text); if (!t) return null;
  const I = t.idx; if (I.type == null || I.latitude_deg == null || I.longitude_deg == null) return null;
  const out = [];
  t.rows.forEach(c => {
    if (c[I.type] !== 'large_airport') return;
    const lat = parseFloat(c[I.latitude_deg]), lon = parseFloat(c[I.longitude_deg]);
    if (!isFinite(lat) || !isFinite(lon)) return;
    out.push([r3(lat), r3(lon), String(c[I.name] || '').slice(0, 80), String(c[I.iata_code] || '').trim(), String(c[I.iso_country] || '').trim()]);
  });
  return out;
}
module.exports = { parseCsv, parsePower, parseAirports };

async function fetchFirst(urls) {
  let err;
  for (const u of urls) {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': 'intsum-dashboard/1.0' }, signal: AbortSignal.timeout(120000) });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + u);
      return await r.text();
    } catch (e) { err = e; }
  }
  throw err;
}
const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };

async function main() {
  const checkedAt = new Date().toISOString();
  let old = null; try { old = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { /* first run */ }
  if (old && old.ok && !process.argv.includes('--force') && Date.now() - Date.parse(old.checkedAt) < 7 * 86400e3) { console.log(checkedAt + ' infra skipped, fresh'); return; }
  const res = { checkedAt, ok: true, power: (old && old.power) || [], airports: (old && old.airports) || [] }, log = [];
  for (const [key, urls, parse, file] of [['power', POWER_URLS, parsePower, arg('--power-csv')], ['airports', AIRPORT_URLS, parseAirports, arg('--airports-csv')]]) {
    try {
      const text = file ? fs.readFileSync(file, 'utf8') : await fetchFirst(urls);
      const rows = parse(text);
      if (!rows || !rows.length) throw new Error('unrecognised format');
      res[key] = rows; log.push(key + ' ' + rows.length);
    } catch (e) { log.push(key + ' FAIL ' + String(e.message || e)); if (!res[key].length) res.ok = false; }
  }
  if (!res.power.length && !res.airports.length) { console.log(checkedAt + ' infra FAIL ' + log.join(', ')); return; }
  fs.writeFileSync(OUT + '.tmp', JSON.stringify(res)); fs.renameSync(OUT + '.tmp', OUT); fs.chmodSync(OUT, 0o644);
  console.log(checkedAt + ' infra ' + (res.ok ? 'OK ' : 'PARTIAL ') + log.join(', '));
}
if (require.main === module) main().catch(e => { console.error('infra failed: ' + e); process.exit(1); });
