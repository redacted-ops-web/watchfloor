// INTSUM traffic-camera collector. Run from repo root: node server/cams.js
// Public camera lists from two agencies that publish them as open data, no key:
//   City of Austin (data.austintexas.gov, Socrata dataset b4k4-adkb)
//   Caltrans (California) CCTV layer on gisdata.dot.ca.gov (ArcGIS FeatureServer)
// Writes data/cams.json: { checkedAt, ok, sources:{name:count}, cams:[[lat, lon, name, imageUrl, source], ...] }.
// Camera positions change rarely, so a run within 12 hours of the last good one is skipped. Pass --force to override.
// The page hot-links each agency's own still image; nothing is copied or stored here except the list.
const fs = require('fs');
const OUT = 'data/cams.json';
const UA = { 'User-Agent': 'intsum-dashboard/1.0', Accept: 'application/json' };

const num = v => { const n = typeof v === 'number' ? v : parseFloat(v); return isFinite(n) ? n : null; };
const https = u => { u = String(u || '').trim(); return /^https:\/\//i.test(u) ? u : /^http:\/\//i.test(u) ? 'https://' + u.slice(7) : ''; };

// Austin rows vary by export: the point may be location.{latitude,longitude}, location.coordinates [lon,lat], or flat lat/lon fields.
function parseAustin(rows) {
  if (!Array.isArray(rows)) return null;
  const out = [];
  rows.forEach(r => {
    if (!r) return;
    const st = String(r.camera_status || r.status || '').toUpperCase();
    if (st && /OFF|DOWN|DECOMM|INACTIVE/.test(st) && !/TURNED_ON/.test(st)) return;
    const L = r.location || r.the_geom || {};
    let lat = num(L.latitude), lon = num(L.longitude);
    if ((lat == null || lon == null) && Array.isArray(L.coordinates)) { lon = num(L.coordinates[0]); lat = num(L.coordinates[1]); }
    if (lat == null || lon == null) { lat = num(r.location_latitude != null ? r.location_latitude : r.latitude); lon = num(r.location_longitude != null ? r.location_longitude : r.longitude); }
    if (lat == null || lon == null || (lat === 0 && lon === 0)) return;
    const img = https(r.screenshot_address && (r.screenshot_address.url || r.screenshot_address));
    out.push([Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5, String(r.location_name || r.camera_id || 'Austin camera').slice(0, 100), img, 'City of Austin']);
  });
  return out;
}
function parseCaltrans(j) {
  if (!j || !Array.isArray(j.features)) return null;
  const out = [];
  j.features.forEach(f => {
    const a = f && f.attributes; if (!a) return;
    if (a.inService != null && /^(false|0|n|no)$/i.test(String(a.inService))) return;
    const lat = num(a.latitude), lon = num(a.longitude);
    if (lat == null || lon == null || (lat === 0 && lon === 0)) return;
    const name = [a.locationName || a.nearbyPlace || 'Caltrans camera', a.county ? a.county + ' Co.' : ''].filter(Boolean).join(', ');
    out.push([Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5, name.slice(0, 100), https(a.currentImageURL), 'Caltrans']);
  });
  return out;
}
module.exports = { parseAustin, parseCaltrans };

async function getJson(url) {
  let err;
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { err = e; await new Promise(s => setTimeout(s, 3000)); }
  }
  throw err;
}
async function austin() {
  const rows = parseAustin(await getJson('https://data.austintexas.gov/resource/b4k4-adkb.json?$limit=5000'));
  if (!rows || !rows.length) throw new Error('no Austin cameras parsed');
  return rows;
}
async function caltrans() {
  const base = 'https://gisdata.dot.ca.gov/arcgis/rest/services/CHhighway/CCTV/FeatureServer/0/query?where=1%3D1&outFields=locationName,nearbyPlace,county,latitude,longitude,currentImageURL,inService&returnGeometry=false&f=json&resultRecordCount=2000';
  let all = [];
  for (let off = 0; off < 10000; off += 2000) {
    const j = await getJson(base + '&resultOffset=' + off);
    const part = parseCaltrans(j);
    if (!part) throw new Error('unrecognised Caltrans format');
    all = all.concat(part);
    if (!j.features || j.features.length < 2000) break;
  }
  if (!all.length) throw new Error('no Caltrans cameras parsed');
  return all;
}

async function main() {
  const checkedAt = new Date().toISOString();
  let old = null; try { old = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { /* first run */ }
  if (old && old.ok && !process.argv.includes('--force') && Date.now() - Date.parse(old.checkedAt) < 12 * 3600e3) { console.log(checkedAt + ' cams skipped, fresh'); return; }
  const res = { checkedAt, ok: true, sources: {}, cams: [] }, log = [];
  for (const [name, fn] of [['City of Austin', austin], ['Caltrans', caltrans]]) {
    try { const rows = await fn(); res.cams = res.cams.concat(rows); res.sources[name] = rows.length; log.push(name + ' ' + rows.length); }
    catch (e) {
      log.push(name + ' FAIL ' + String(e.message || e));
      const prev = old && old.cams ? old.cams.filter(c => c[4] === name) : [];
      if (prev.length) { res.cams = res.cams.concat(prev); res.sources[name] = prev.length; }
    }
  }
  if (!res.cams.length) { res.ok = false; if (old) { old.ok = false; old.checkedAt = checkedAt; fs.writeFileSync(OUT, JSON.stringify(old)); } console.log(checkedAt + ' cams FAIL ' + log.join(', ')); return; }
  fs.writeFileSync(OUT + '.tmp', JSON.stringify(res)); fs.renameSync(OUT + '.tmp', OUT); fs.chmodSync(OUT, 0o644);
  console.log(checkedAt + ' cams OK total=' + res.cams.length + ' ' + log.join(', '));
}
if (require.main === module) main().catch(e => { console.error('cams failed: ' + e); process.exit(1); });
