// INTSUM extra collectors, all public sources with no key. Run from repo root: node server/atlas.js
// Writes data/atlas.json with three independent sections, so one source failing keeps the other two fresh:
//   markets   Stooq daily history (oil, gold, S&P 500, VIX, bitcoin): last close and change on the previous close
//   sanctions Federal Register notices from the Treasury Office of Foreign Assets Control (OFAC), newest first
//   disasters GDACS (UN/EU Global Disaster Alert and Coordination System) orange and red alerts, earthquakes left out because the Quakes layer has them
// Each section keeps its old data and sets ok:false on failure.
const fs = require('fs');
const OUT = 'data/atlas.json';
const UA = { 'User-Agent': 'intsum-dashboard/1.0' };

const MARKETS = [
  { id: 'cl.f', name: 'Oil (WTI)', unit: '$' },
  { id: 'gc.f', name: 'Gold', unit: '$' },
  { id: '^spx', name: 'S&P 500', unit: '' },
  { id: '^vix', name: 'VIX', unit: '' },
  { id: 'btc.v', name: 'Bitcoin', unit: '$' }
];

// Stooq history CSV: Date,Open,High,Low,Close,Volume. Needs at least two rows.
function parseStooq(csv) {
  const rows = String(csv || '').trim().split(/\r?\n/).slice(1).map(l => l.split(',')).filter(c => c.length >= 5 && /^\d{4}-\d{2}-\d{2}$/.test(c[0]) && isFinite(parseFloat(c[4])));
  if (rows.length < 2) return null;
  const last = rows[rows.length - 1], prev = rows[rows.length - 2];
  const close = parseFloat(last[4]), pc = parseFloat(prev[4]);
  return { date: last[0], price: close, chg: pc ? Math.round((close - pc) / pc * 10000) / 100 : null };
}

function parseFR(j) {
  if (!j || !Array.isArray(j.results)) return null;
  return j.results.filter(x => x && x.title && x.publication_date).map(x => ({ title: String(x.title), date: String(x.publication_date), url: String(x.html_url || '') }));
}

// GDACS GeoJSON: features with properties { eventtype, eventname, name, alertlevel, country, fromdate, url:{report} } and a Point geometry.
function parseGdacs(j) {
  if (!j || !Array.isArray(j.features)) return null;
  const out = [];
  j.features.forEach(f => {
    const p = f && f.properties, g = f && f.geometry;
    if (!p || !g) return;
    const type = String(p.eventtype || '').toUpperCase();
    if (!type || type === 'EQ') return;
    let c = g.coordinates;
    while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
    if (!Array.isArray(c) || c.length < 2) return;
    const lon = Number(c[0]), lat = Number(c[1]);
    if (!isFinite(lat) || !isFinite(lon)) return;
    const level = String(p.alertlevel || '').toLowerCase();
    if (level !== 'red' && level !== 'orange') return;
    out.push({
      id: String(p.eventid || '') + '-' + type, type, level, lat: Math.round(lat * 1000) / 1000, lon: Math.round(lon * 1000) / 1000,
      name: String(p.eventname || p.name || p.description || type).slice(0, 120), country: String(p.country || '').slice(0, 80),
      from: String(p.fromdate || '').slice(0, 10), to: String(p.todate || '').slice(0, 10),
      url: String((p.url && (p.url.report || p.url.details)) || '')
    });
  });
  out.sort((a, b) => (a.level === b.level ? 0 : a.level === 'red' ? -1 : 1));
  return out.slice(0, 150);
}
module.exports = { parseStooq, parseFR, parseGdacs };

async function get(url, type) {
  const r = await fetch(url, { headers: Object.assign({ Accept: type === 'csv' ? 'text/csv,*/*' : 'application/json' }, UA), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return type === 'csv' ? r.text() : r.json();
}
async function retry(fn) {
  let err;
  for (let i = 0; i < 2; i++) { try { return await fn(); } catch (e) { err = e; await new Promise(s => setTimeout(s, 3000)); } }
  throw err;
}

async function markets() {
  const list = [];
  for (const m of MARKETS) {
    try {
      const q = parseStooq(await retry(() => get('https://stooq.com/q/d/l/?s=' + encodeURIComponent(m.id) + '&i=d', 'csv')));
      if (q) list.push({ id: m.id, name: m.name, unit: m.unit, price: q.price, chg: q.chg, date: q.date });
    } catch (e) { /* skip this symbol */ }
  }
  if (!list.length) throw new Error('no market data');
  return list;
}
async function sanctions() {
  const u = 'https://www.federalregister.gov/api/v1/documents.json?conditions[agencies][]=foreign-assets-control-office&order=newest&per_page=15&fields[]=title&fields[]=publication_date&fields[]=html_url';
  const items = parseFR(await retry(() => get(u)));
  if (!items) throw new Error('unrecognised format');
  const cut = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  return { n7: items.filter(x => x.date >= cut).length, latest: items.slice(0, 8) };
}
async function disasters() {
  const d = await retry(() => get('https://www.gdacs.org/gdacsapi/api/events/geteventlist/MAP?alertlevel=Orange;Red'));
  const items = parseGdacs(d);
  if (!items) throw new Error('unrecognised format');
  return items;
}

async function main() {
  const checkedAt = new Date().toISOString();
  let res = { checkedAt }; try { res = Object.assign(JSON.parse(fs.readFileSync(OUT, 'utf8')), { checkedAt }); } catch (e) { /* first run */ }
  const log = [];
  for (const [key, fn] of [['markets', markets], ['sanctions', sanctions], ['disasters', disasters]]) {
    try { res[key] = await fn(); res[key + 'Ok'] = true; res[key + 'At'] = checkedAt; log.push(key + ' OK'); }
    catch (e) { res[key + 'Ok'] = false; log.push(key + ' FAIL ' + String(e.message || e)); }
  }
  fs.writeFileSync(OUT + '.tmp', JSON.stringify(res)); fs.renameSync(OUT + '.tmp', OUT); fs.chmodSync(OUT, 0o644);
  console.log(checkedAt + ' atlas ' + log.join(', '));
}
if (require.main === module) main().catch(e => { console.error('atlas failed: ' + e); process.exit(1); });
