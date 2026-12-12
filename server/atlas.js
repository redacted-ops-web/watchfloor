// INTSUM extra collectors, all public sources with no key. Run from repo root: node server/atlas.js
// Writes data/atlas.json with three independent sections, so one source failing keeps the other two fresh:
//   markets   Yahoo Finance chart endpoint (unofficial, no key; oil, gold, S&P 500, VIX, bitcoin): latest daily close and change on the one before
//   sanctions Federal Register notices from the Treasury Office of Foreign Assets Control (OFAC), newest first
//   disasters GDACS (UN/EU Global Disaster Alert and Coordination System) orange and red alerts, earthquakes left out because the Quakes layer has them
// Each section keeps its old data and sets ok:false on failure.
const fs = require('fs');
const OUT = 'data/atlas.json';
const UA = { 'User-Agent': 'intsum-dashboard/1.0' };

const MARKETS = [
  { id: 'cl.f', sym: 'CL=F', name: 'Oil (WTI)', unit: '$' },
  { id: 'gc.f', sym: 'GC=F', name: 'Gold', unit: '$' },
  { id: '^spx', sym: '^GSPC', name: 'S&P 500', unit: '' },
  { id: '^vix', sym: '^VIX', name: 'VIX', unit: '' },
  { id: 'btc.v', sym: 'BTC-USD', name: 'Bitcoin', unit: '$' }
];

// Yahoo chart JSON: chart.result[0].indicators.quote[0].close is a list of daily closes (nulls skipped). Needs at least two.
function parseYahoo(j) {
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  const q = r && r.indicators && r.indicators.quote && r.indicators.quote[0];
  if (!q || !Array.isArray(q.close)) return null;
  const c = q.close.filter(x => typeof x === 'number' && isFinite(x));
  if (c.length < 2) return null;
  const price = c[c.length - 1], pc = c[c.length - 2], ts = r.timestamp && r.timestamp[r.timestamp.length - 1];
  return { date: ts ? new Date(ts * 1000).toISOString().slice(0, 10) : '', price: Math.round(price * 100) / 100, chg: pc ? Math.round((price - pc) / pc * 10000) / 100 : null };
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
    if (String(p.iscurrent) === 'false') return;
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
module.exports = { parseYahoo, parseFR, parseGdacs };

async function get(url, ua) {
  const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': ua || UA['User-Agent'] }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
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
      const q = parseYahoo(await retry(() => get('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(m.sym) + '?range=10d&interval=1d', 'Mozilla/5.0 (X11; Linux x86_64) intsum-dashboard')));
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
  const day = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const d = await retry(() => get('https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH?alertlevel=orange;red&fromdate=' + day(30) + '&todate=' + day(0)));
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
