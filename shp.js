/* Peltoindeksit – Shapefile-tuonti ja -vienti (polygonit).
   Vienti: ZIP (pellot.shp/.shx/.dbf/.prj/.cpg) ETRS-TM35FIN-koordinaateissa (EPSG:3067).
   Tuonti: ZIP tai erilliset .shp + .dbf (+ .prj, .cpg) -tiedostot.
   Tuetut koordinaatistot: ETRS-TM35FIN (3067), ETRS89/WGS84 UTM-vyöhykkeet, WGS84/ETRS89 maantieteelliset. */
(function (root) {
  'use strict';
  const C = root.PeltoCore;

  const PRJ_3067 = 'PROJCS["ETRS89_TM35FIN",GEOGCS["GCS_ETRS_1989",DATUM["D_ETRS_1989",SPHEROID["GRS_1980",6378137.0,298.257222101]],' +
    'PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],' +
    'PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",27.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]';

  // ---------- Koordinaatistot ----------
  /* Tuetut:
     - maantieteelliset: WGS84 (EPSG:4326), ETRS89 (4258), EUREF-FIN – myös WKT2-muoto ja
       käännetty akselijärjestys (lat, lon)
     - poikittainen Mercator: ETRS-TM35FIN (3067), UTM-vyöhykkeet (WGS84/ETRS89), ETRS-GKn (3126–3138)
     - Web Mercator / "WGS 84 / Pseudo-Mercator" (3857)
     Jos .prj puuttuu tai sitä ei tunnisteta, koordinaatisto päätellään lukujen suuruudesta. */
  const GA = 6378137.0, GF = 1 / 298.257222101;

  // Yleinen poikittaisen Mercatorin käänteismuunnos (GRS80; ero WGS84:ään millimetrejä)
  function tmInverse(lon0Deg, k0, fe, fn) {
    const e2 = GF * (2 - GF), ep2 = e2 / (1 - e2), e4 = e2 * e2, e6 = e4 * e2;
    const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
    const lam0 = lon0Deg * Math.PI / 180;
    return (x, y) => {
      x -= fe; y -= fn;
      const M = y / k0;
      const mu = M / (GA * (1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256));
      const p1 = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) + (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
        + (151 * e1 ** 3 / 96) * Math.sin(6 * mu) + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
      const s = Math.sin(p1), c = Math.cos(p1), t = Math.tan(p1);
      const N = GA / Math.sqrt(1 - e2 * s * s), R = GA * (1 - e2) / Math.pow(1 - e2 * s * s, 1.5);
      const T = t * t, Cc = ep2 * c * c, D = x / (N * k0);
      const lat = p1 - (N * t / R) * (D * D / 2 - (5 + 3 * T + 10 * Cc - 4 * Cc * Cc - 9 * ep2) * D ** 4 / 24
        + (61 + 90 * T + 298 * Cc + 45 * T * T - 252 * ep2 - 3 * Cc * Cc) * D ** 6 / 720);
      const lon = lam0 + (D - (1 + 2 * T + Cc) * D ** 3 / 6 + (5 - 2 * Cc + 28 * T - 3 * Cc * Cc + 8 * ep2 + 24 * T * T) * D ** 5 / 120) / c;
      return [lat * 180 / Math.PI, lon * 180 / Math.PI];
    };
  }
  const mercInverse = () => (x, y) => [(2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2) * 180 / Math.PI, x / 6378137 * 180 / Math.PI];
  const geoLonLat = () => (x, y) => [y, x];
  const geoLatLon = () => (x, y) => [x, y];

  function wktParams(t) {
    const p = {};
    const re = /PARAMETER\[\s*"([^"]+)"\s*,\s*([-+\d.eE]+)/gi;
    let m;
    while ((m = re.exec(t))) {
      const n = m[1].toLowerCase().replace(/[^a-z]/g, '');
      const v = Number(m[2]);
      if (/centralmeridian|longitudeofnaturalorigin|longitudeoforigin/.test(n)) p.lon0 = v;
      else if (/scalefactor/.test(n)) p.k0 = v;
      else if (/falseeasting|eastingatfalseorigin/.test(n)) p.fe = v;
      else if (/falsenorthing|northingatfalseorigin/.test(n)) p.fn = v;
      else if (/latitudeoforigin|latitudeofnaturalorigin/.test(n)) p.lat0 = v;
    }
    return p;
  }

  const UNSUPPORTED = 'Shapefilen koordinaatisto ei ole tuettu. Tuetut: WGS84, ETRS89, ETRS-TM35FIN, UTM, ETRS-GK ja Web Mercator. ' +
    'Muunna tiedosto esim. QGIS:ssä WGS84- tai ETRS-TM35FIN-koordinaatistoon.';

  // .prj-teksti -> {conv, label, geo}
  function crsFromPrj(prjText) {
    const raw = (prjText || '').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const U = raw.toUpperCase();
    if (/KKJ|\bYKJ\b|_YKJ|KARTASTOKOORDINAATTI|HAYFORD|INTERNATIONAL[ _]1924|EPSG["',\s]*2393/.test(U))
      throw new Error('KKJ/YKJ-koordinaatisto ei ole tuettu (vanha järjestelmä). Muunna tiedosto ETRS-TM35FIN- tai WGS84-koordinaatistoon.');
    const projected = /PROJCS\[|PROJCRS\[|PROJECTEDCRS\[/.test(U);
    if (!projected) {
      if (/GEOGCS\[|GEOGCRS\[|GEODCRS\[|GEOGRAPHICCRS\[|GEODETICCRS\[/.test(U)) return { conv: geoLonLat(), label: 'WGS84/ETRS89 (maantieteellinen)', geo: true };
      throw new Error(UNSUPPORTED);
    }
    if (/MERCATOR_AUXILIARY_SPHERE|PSEUDO[ _-]?MERCATOR|POPULAR[ _]VISUALISATION|"3857"|900913/.test(U))
      return { conv: mercInverse(), label: 'Web Mercator (EPSG:3857)' };
    const p = wktParams(raw);
    const isTM = /TRANSVERSE[ _]MERCATOR|GAUSS[ _-]?KRUGER/.test(U);
    if (isTM && p.lon0 !== undefined) {
      if (p.lat0 && Math.abs(p.lat0) > 1e-9) throw new Error(UNSUPPORTED);
      const k0 = p.k0 ?? 1, fe = p.fe ?? 0, fn = p.fn ?? 0;
      const label = /TM35FIN|3067/.test(U) ? 'ETRS-TM35FIN (EPSG:3067)'
        : Math.abs(k0 - 0.9996) < 1e-7 && Math.abs(fe - 500000) < 1e-3 ? `UTM, keskimeridiaani ${p.lon0}°`
        : Math.abs(k0 - 1) < 1e-9 ? `ETRS-GK${Math.round(p.lon0)}` : 'poikittainen Mercator';
      return { conv: tmInverse(p.lon0, k0, fe, fn), label };
    }
    if (/TM35FIN|3067/.test(U)) return { conv: tmInverse(27, 0.9996, 500000, 0), label: 'ETRS-TM35FIN (EPSG:3067)' };
    const m = /UTM[_ ]?ZONE[_ ]?(\d{1,2})\s*([NS])?/.exec(U);
    if (m) { const z = +m[1], south = m[2] === 'S'; return { conv: tmInverse((z - 1) * 6 - 180 + 3, 0.9996, 500000, south ? 10000000 : 0), label: `UTM ${z}${south ? 'S' : 'N'}` }; }
    throw new Error(UNSUPPORTED);
  }

  // Päättely pelkistä koordinaateista (Suomen ja lähialueiden arvot)
  function crsFromNumbers(x, y) {
    if (Math.abs(x) <= 180 && Math.abs(y) <= 90) {
      // lat, lon -järjestys (esim. x = 63.1, y = 21.6)
      if (x >= 54 && x <= 72 && y >= 4 && y <= 35) return { conv: geoLatLon(), label: 'WGS84 (lat, lon -järjestys, päätelty)', geo: true };
      return { conv: geoLonLat(), label: 'WGS84 (päätelty)', geo: true };
    }
    if (y > 6400000 && y < 7900000) {
      if (x > 0 && x < 1000000) return { conv: tmInverse(27, 0.9996, 500000, 0), label: 'ETRS-TM35FIN (päätelty)' };
      const z = Math.floor(x / 1000000); // ETRS-GKn: itäkoordinaatin alussa vyöhykkeen numero
      if (z >= 19 && z <= 31) return { conv: tmInverse(z, 1, z * 1000000 + 500000, 0), label: `ETRS-GK${z} (päätelty)` };
    }
    if (y > 7500000 && y < 12000000 && Math.abs(x) < 20037509) return { conv: mercInverse(), label: 'Web Mercator (päätelty)' };
    return null;
  }

  const validLL = ll => Number.isFinite(ll[0]) && Number.isFinite(ll[1]) && Math.abs(ll[0]) <= 85 && Math.abs(ll[1]) <= 180;

  /* Valitsee muunnoksen: ensin .prj, tarkistetaan näytepisteillä; jos tulos on mahdoton,
     päätellään luvuista. Palauttaa {conv, label}. */
  function chooseCrs(prjText, samples) {
    let c = null, err = null;
    try { c = crsFromPrj(prjText); } catch (e) { err = e; if (/KKJ/.test(e.message)) throw e; }
    const ok = cc => cc && samples.every(s => validLL(cc.conv(s[0], s[1])));
    if (c && c.geo && samples.length) {
      // maantieteellinen mutta lat, lon -järjestyksessä?
      const s = samples[0];
      if (s[0] >= 54 && s[0] <= 72 && s[1] >= 4 && s[1] <= 35) c = { conv: geoLatLon(), label: c.label + ', lat/lon-järjestys', geo: true };
    }
    if (ok(c)) return c;
    const g = samples.length ? crsFromNumbers(samples[0][0], samples[0][1]) : null;
    if (ok(g)) return g;
    throw err || new Error('Koordinaatistoa ei voitu tunnistaa. Lisää .prj-tiedosto tai muunna tiedosto WGS84- tai ETRS-TM35FIN-koordinaatistoon.');
  }

  // Taaksepäin yhteensopiva apufunktio
  function makeToLatLon(prjText, sampleX, sampleY) { return chooseCrs(prjText, [[sampleX, sampleY]]).conv; }

  // ---------- Lukeminen ----------
  function ringSignedArea(r) { // >0 = vastapäivään (shapefilessä reikä), <0 = myötäpäivään (ulkoreuna)
    let s = 0;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) s += (r[j][0] * r[i][1] - r[i][0] * r[j][1]);
    return s / 2;
  }

  function parseShp(buf) {
    const dv = new DataView(buf);
    if (dv.getInt32(0, false) !== 9994) throw new Error('Ei kelvollinen .shp-tiedosto');
    const shapeType = dv.getInt32(32, true);
    if (![5, 15, 25].includes(shapeType)) throw new Error('Shapefile ei sisällä polygoneja (tyyppi ' + shapeType + ')');
    const fileLen = dv.getInt32(24, false) * 2;
    const recs = [];
    let o = 100;
    while (o + 8 <= Math.min(fileLen, buf.byteLength)) {
      const len = dv.getInt32(o + 4, false) * 2;
      const c = o + 8;
      const st = dv.getInt32(c, true);
      if (st === 0) { recs.push(null); o = c + len; continue; }
      const nParts = dv.getInt32(c + 36, true), nPts = dv.getInt32(c + 40, true);
      const parts = [];
      for (let i = 0; i < nParts; i++) parts.push(dv.getInt32(c + 44 + i * 4, true));
      const p0 = c + 44 + nParts * 4;
      const rings = [];
      for (let i = 0; i < nParts; i++) {
        const a = parts[i], b = i + 1 < nParts ? parts[i + 1] : nPts;
        const r = [];
        for (let k = a; k < b; k++) r.push([dv.getFloat64(p0 + k * 16, true), dv.getFloat64(p0 + k * 16 + 8, true)]);
        rings.push(r);
      }
      recs.push(rings);
      o = c + len;
    }
    return recs;
  }

  function decoderFor(cpg) {
    const c = (cpg || '').trim().toLowerCase();
    if (!c || /utf-?8/.test(c)) return 'utf-8';
    if (/1252|latin|8859/.test(c)) return 'windows-1252';
    return 'utf-8';
  }

  function parseDbf(buf, cpg) {
    const dv = new DataView(buf);
    const n = dv.getUint32(4, true), hLen = dv.getUint16(8, true), rLen = dv.getUint16(10, true);
    const fields = [];
    for (let o = 32; o < hLen - 1 && dv.getUint8(o) !== 0x0D; o += 32) {
      let name = '';
      for (let i = 0; i < 11; i++) { const ch = dv.getUint8(o + i); if (!ch) break; name += String.fromCharCode(ch); }
      fields.push({ name, type: String.fromCharCode(dv.getUint8(o + 11)), len: dv.getUint8(o + 16) });
    }
    let enc = decoderFor(cpg);
    const bytes = new Uint8Array(buf);
    let dec;
    try { dec = new TextDecoder(enc, { fatal: enc === 'utf-8' }); } catch (e) { dec = new TextDecoder('utf-8'); }
    const fallback = new TextDecoder('windows-1252');
    const rows = [];
    for (let r = 0; r < n; r++) {
      let o = hLen + r * rLen + 1;
      const row = {};
      fields.forEach(f => {
        const sl = bytes.subarray(o, o + f.len);
        let s;
        try { s = dec.decode(sl); } catch (e) { s = fallback.decode(sl); }
        s = s.replace(/\0/g, '').trim();
        row[f.name] = (f.type === 'N' || f.type === 'F') && s !== '' ? Number(s) : s;
        o += f.len;
      });
      rows.push(row);
    }
    return rows;
  }

  const NAME_KEYS = ['NIMI', 'NAME', 'LOHKO', 'PERUSLOHKO', 'PERUSLOHKOTUNNUS', 'KASVULOHKO', 'TUNNUS', 'ID'];
  function pickName(row) {
    if (!row) return '';
    const keys = Object.keys(row);
    for (const want of NAME_KEYS) {
      const k = keys.find(x => x.toUpperCase() === want);
      if (k && String(row[k]).trim()) return String(row[k]).trim();
    }
    for (const want of NAME_KEYS) {
      const k = keys.find(x => x.toUpperCase().startsWith(want.slice(0, 6)));
      if (k && String(row[k]).trim()) return String(row[k]).trim();
    }
    return '';
  }

  /* ---------- Tiedostojen keruu ----------
     sets: perusnimi (pienillä) -> {label, shp, shx, dbf, prj, cpg}
     Hyväksyy erilliset tiedostot ja ZIP-paketit (myös alikansiot ja ZIP ZIPin sisällä). */
  const PARTS = ['shp', 'shx', 'dbf', 'prj', 'cpg'];
  const partRe = /^(.*)\.(shp|shx|dbf|prj|cpg)$/i;
  function splitName(path) {
    const fname = String(path).split(/[\\/]/).pop();
    const m = partRe.exec(fname);
    return m ? { base: m[1].toLowerCase(), label: m[1], ext: m[2].toLowerCase() } : null;
  }
  function isPartName(path) { return !!splitName(path); }
  function putPart(sets, path, data) {
    const s = splitName(path); if (!s) return false;
    const e = sets[s.base] = sets[s.base] || { label: s.label };
    if (e[s.ext] === undefined) e[s.ext] = data; // ensimmäinen löydetty voittaa
    return true;
  }
  const readPart = async (ext, getText, getBuf) => (ext === 'prj' || ext === 'cpg') ? getText() : getBuf();

  async function addZip(sets, buf, depth) {
    if (!root.JSZip) throw new Error('ZIP-kirjasto puuttuu');
    const z = await root.JSZip.loadAsync(buf);
    for (const name of Object.keys(z.files)) {
      const zf = z.files[name];
      if (zf.dir || /(^|\/)__MACOSX\//.test(name) || /(^|\/)\._/.test(name)) continue;
      if (/\.zip$/i.test(name) && depth < 2) { await addZip(sets, await zf.async('arraybuffer'), depth + 1); continue; }
      const s = splitName(name); if (!s) continue;
      putPart(sets, name, await readPart(s.ext, () => zf.async('string'), () => zf.async('arraybuffer')));
    }
  }

  async function collectFiles(files, sets) {
    sets = sets || {};
    for (const f of files) {
      if (/\.zip$/i.test(f.name)) { await addZip(sets, await f.arrayBuffer(), 0); continue; }
      const s = splitName(f.name); if (!s) continue;
      putPart(sets, f.name, await readPart(s.ext, () => f.text(), () => f.arrayBuffer()));
    }
    return sets;
  }

  /* Mitä puuttuu: ilman .shp-tiedostoa ei voi tuoda; .dbf (nimet) ja .prj (koordinaatisto) ovat
     suositeltavia. Palauttaa [{base, label, missing:[...], required:bool}] */
  function missingParts(sets) {
    return Object.keys(sets).map(b => {
      const s = sets[b];
      const missing = ['shp', 'dbf', 'prj'].filter(x => s[x] === undefined);
      return { base: b, label: s.label, missing, required: s.shp === undefined };
    }).filter(m => m.missing.length);
  }

  // ---------- Jäsentäminen ----------
  function inRing(lat, lon, ring) {
    let ins = false;
    for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
      const [ya, xa] = ring[a], [yb, xb] = ring[b];
      if (((ya > lat) !== (yb > lat)) && (lon < (xb - xa) * (lat - ya) / (yb - ya) + xa)) ins = !ins;
    }
    return ins;
  }
  function llArea(ring) { // suhteellinen pinta-ala (vertailuun)
    const c = Math.cos(ring[0][0] * Math.PI / 180);
    let s = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += (ring[j][1] * c + ring[i][1] * c) * (ring[j][0] - ring[i][0]);
    return Math.abs(s / 2);
  }

  /* Palauttaa { fields:[{name, coords, holes}], info:[{label, crs, count}] } */
  function parseSets(sets) {
    const fields = [], info = [];
    const bases = Object.keys(sets).filter(b => sets[b].shp !== undefined);
    if (!bases.length) throw new Error('Valinnassa ei ollut .shp-tiedostoa. Valitse .shp-tiedosto, sen kansio tai ZIP-paketti.');
    for (const b of bases) {
      const s = sets[b];
      const recs = parseShp(s.shp);
      const rows = s.dbf ? parseDbf(s.dbf, s.cpg) : [];
      // näytepisteitä useasta tietueesta koordinaatiston tarkistukseen
      const samples = [];
      for (const r of recs) { if (r && r[0] && r[0][0]) samples.push(r[0][0]); if (samples.length >= 5) break; }
      if (!samples.length) continue;
      const crs = chooseCrs(s.prj, samples);
      const toLL = crs.conv;
      let count = 0;
      const multi = recs.filter(Boolean).length > 1;
      recs.forEach((rings, i) => {
        if (!rings) return;
        const open = r => { const q = r.slice(); const a = q[0], z = q[q.length - 1]; if (q.length > 1 && a[0] === z[0] && a[1] === z[1]) q.pop(); return q; };
        const conv = rings.map(open).filter(r => r.length >= 3)
          .map(r => r.map(p => toLL(p[0], p[1])).map(c => [+c[0].toFixed(7), +c[1].toFixed(7)]));
        if (!conv.length) return;
        /* Ulkoreuna vai reikä: päätellään sisäkkäisyydestä (ei kiertosuunnasta), jolloin
           toimii myös tiedostoilla, joissa kiertosuunta tai akselijärjestys poikkeaa. */
        const order = conv.map((r, k) => k).sort((a, c) => llArea(conv[c]) - llArea(conv[a]));
        const polys = []; // {outer, holes:[]}
        order.forEach(k => {
          const r = conv[k], p = r[0];
          const host = polys.find(pg => inRing(p[0], p[1], pg.outer) && !pg.holes.some(h => inRing(p[0], p[1], h)));
          if (host) host.holes.push(r); else polys.push({ outer: r, holes: [] });
        });
        const nm = pickName(rows[i]) || (multi ? `${s.label} ${i + 1}` : s.label);
        polys.forEach((pg, pi) => {
          fields.push({ name: nm + (polys.length > 1 ? ` (${pi + 1})` : ''), coords: pg.outer, holes: pg.holes });
          count++;
        });
      });
      info.push({ label: s.label, crs: crs.label, count, hasDbf: s.dbf !== undefined, hasPrj: s.prj !== undefined });
    }
    return { fields, info };
  }

  // Yhteensopiva vanha rajapinta
  async function readShapefile(files) { return parseSets(await collectFiles(files)).fields; }

  // ---------- Kirjoittaminen ----------
  function encodeLatin(s, len) { // DBF-kenttä UTF-8:na, katkaistaan tavurajalla
    const enc = new TextEncoder().encode(s);
    let n = Math.min(enc.length, len);
    while (n > 0 && n < enc.length && (enc[n] & 0xC0) === 0x80) n--;
    return enc.subarray(0, n);
  }

  /* fields: [{name, coords:[[lat,lon],...]}] -> Blob (ZIP) */
  async function writeShapefile(fields, baseName) {
    baseName = baseName || 'pellot';
    const geoms = fields.map(f => {
      const toRing = (cs, cw) => {
        const r = cs.map(c => C.ll2utm(c[0], c[1], 35, false)); // ETRS-TM35FIN
        const a = ringSignedArea(r);
        if ((cw && a > 0) || (!cw && a < 0)) r.reverse(); // ulkoreuna myötäpäivään, reiät vastapäivään
        r.push(r[0].slice());
        return r;
      };
      const rings = [toRing(f.coords, true)].concat((f.holes || []).filter(h => h.length >= 3).map(h => toRing(h, false)));
      const xs = rings[0].map(p => p[0]), ys = rings[0].map(p => p[1]);
      const bb = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const area = Math.max(0, Math.abs(ringSignedArea(rings[0])) - rings.slice(1).reduce((s, r) => s + Math.abs(ringSignedArea(r)), 0)) / 10000;
      return { rings, nPts: rings.reduce((s, r) => s + r.length, 0), bb, area, name: f.name };
    });
    const recLen = g => 4 + 32 + 4 + 4 + g.rings.length * 4 + g.nPts * 16; // tavua (sisältö)
    const shpLen = 100 + geoms.reduce((s, g) => s + 8 + recLen(g), 0);
    const shxLen = 100 + geoms.length * 8;
    const all = geoms.length ? [Math.min(...geoms.map(g => g.bb[0])), Math.min(...geoms.map(g => g.bb[1])),
      Math.max(...geoms.map(g => g.bb[2])), Math.max(...geoms.map(g => g.bb[3]))] : [0, 0, 0, 0];
    const header = (dv, len) => {
      dv.setInt32(0, 9994, false); dv.setInt32(24, len / 2, false); dv.setInt32(28, 1000, true); dv.setInt32(32, 5, true);
      all.forEach((v, i) => dv.setFloat64(36 + i * 8, v, true));
    };
    const shp = new ArrayBuffer(shpLen), shx = new ArrayBuffer(shxLen);
    const ds = new DataView(shp), dx = new DataView(shx);
    header(ds, shpLen); header(dx, shxLen);
    let o = 100;
    geoms.forEach((g, i) => {
      const L = recLen(g);
      dx.setInt32(100 + i * 8, o / 2, false); dx.setInt32(104 + i * 8, L / 2, false);
      ds.setInt32(o, i + 1, false); ds.setInt32(o + 4, L / 2, false);
      const c = o + 8;
      ds.setInt32(c, 5, true);
      g.bb.forEach((v, k) => ds.setFloat64(c + 4 + k * 8, v, true));
      ds.setInt32(c + 36, g.rings.length, true); ds.setInt32(c + 40, g.nPts, true);
      let start = 0;
      g.rings.forEach((r, k) => { ds.setInt32(c + 44 + k * 4, start, true); start += r.length; });
      const p0 = c + 44 + g.rings.length * 4;
      let k = 0;
      g.rings.forEach(r => r.forEach(p => { ds.setFloat64(p0 + k * 16, p[0], true); ds.setFloat64(p0 + k * 16 + 8, p[1], true); k++; }));
      o = c + L;
    });
    // DBF: NIMI (C 100), PINTA_ALA (N 12.2, ha)
    const flds = [{ n: 'NIMI', t: 'C', l: 100, d: 0 }, { n: 'PINTA_ALA', t: 'N', l: 12, d: 2 }];
    const hLen = 32 + flds.length * 32 + 1, rLen = 1 + flds.reduce((s, f) => s + f.l, 0);
    const dbf = new ArrayBuffer(hLen + rLen * geoms.length + 1);
    const db = new DataView(dbf), bytes = new Uint8Array(dbf);
    const now = new Date();
    db.setUint8(0, 3); db.setUint8(1, now.getFullYear() - 1900); db.setUint8(2, now.getMonth() + 1); db.setUint8(3, now.getDate());
    db.setUint32(4, geoms.length, true); db.setUint16(8, hLen, true); db.setUint16(10, rLen, true);
    db.setUint8(29, 0x00);
    flds.forEach((f, i) => {
      const b = 32 + i * 32;
      for (let k = 0; k < f.n.length; k++) bytes[b + k] = f.n.charCodeAt(k);
      bytes[b + 11] = f.t.charCodeAt(0); bytes[b + 16] = f.l; bytes[b + 17] = f.d;
    });
    bytes[hLen - 1] = 0x0D;
    geoms.forEach((g, i) => {
      let p = hLen + i * rLen;
      bytes[p++] = 0x20;
      bytes.fill(0x20, p, p + 100); bytes.set(encodeLatin(g.name, 100), p); p += 100;
      const num = g.area.toFixed(2).padStart(12, ' ').slice(-12);
      for (let k = 0; k < 12; k++) bytes[p + k] = num.charCodeAt(k);
    });
    bytes[bytes.length - 1] = 0x1A;
    const z = new root.JSZip();
    z.file(baseName + '.shp', shp); z.file(baseName + '.shx', shx); z.file(baseName + '.dbf', dbf);
    z.file(baseName + '.prj', PRJ_3067); z.file(baseName + '.cpg', 'UTF-8');
    return z.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  }

  root.PeltoShp = { readShapefile, writeShapefile, parseShp, parseDbf, makeToLatLon, chooseCrs,
    collectFiles, missingParts, parseSets, putPart, splitName, isPartName, PARTS };
})(typeof self !== 'undefined' ? self : this);
