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
  /* Palauttaa muunnosfunktion (x,y) -> [lat,lon] .prj-tekstin perusteella.
     Jos .prj puuttuu, päätellään koordinaattien suuruudesta. */
  function makeToLatLon(prjText, sampleX, sampleY) {
    const t = (prjText || '').toUpperCase();
    if (t) {
      if (/TM35FIN|3067/.test(t)) return (x, y) => C.utm2ll(x, y, 35, false);
      let m = /UTM[_ ]?ZONE[_ ]?(\d{1,2})\s*([NS])?/.exec(t);
      if (m) { const south = m[2] === 'S'; const z = +m[1]; return (x, y) => C.utm2ll(x, y, z, south); }
      if (/TRANSVERSE_MERCATOR/.test(t)) {
        const cm = /CENTRAL_MERIDIAN"\s*,\s*([-\d.]+)/.exec(t);
        const fe = /FALSE_EASTING"\s*,\s*([-\d.]+)/.exec(t);
        const sf = /SCALE_FACTOR"\s*,\s*([-\d.]+)/.exec(t);
        if (cm && fe && Math.abs(+fe[1] - 500000) < 1 && (!sf || Math.abs(+sf[1] - 0.9996) < 1e-6)) {
          const z = Math.round((+cm[1] + 183) / 6);
          if (Math.abs((z - 1) * 6 - 180 + 3 - +cm[1]) < 1e-6) return (x, y) => C.utm2ll(x, y, z, false);
        }
        throw new Error('Shapefilen koordinaatisto ei ole tuettu (vain ETRS-TM35FIN, UTM tai WGS84).');
      }
      if (/^GEOGCS/.test(t.trim())) return (x, y) => [y, x];
      if (/PROJCS/.test(t)) throw new Error('Shapefilen koordinaatisto ei ole tuettu (vain ETRS-TM35FIN, UTM tai WGS84).');
    }
    // ei .prj: päättely
    if (Math.abs(sampleX) <= 180 && Math.abs(sampleY) <= 90) return (x, y) => [y, x];
    if (sampleX > 0 && sampleX < 1000000 && sampleY > 6500000 && sampleY < 7900000) return (x, y) => C.utm2ll(x, y, 35, false);
    throw new Error('Koordinaatistoa ei voitu päätellä (.prj-tiedosto puuttuu).');
  }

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

  /* files: FileList / taulukko (ZIP tai .shp/.dbf/.prj/.cpg).
     Palauttaa [{name, coords:[[lat,lon],...], holes:[[[lat,lon],...],...]}] */
  async function readShapefile(files) {
    const sets = {}; // perusnimi -> {shp, dbf, prj, cpg}
    const put = (fname, data) => {
      const m = /^(.*)\.(shp|dbf|prj|cpg)$/i.exec(fname.split('/').pop());
      if (!m) return;
      const base = m[1].toLowerCase();
      (sets[base] = sets[base] || {})[m[2].toLowerCase()] = data;
    };
    for (const f of files) {
      if (/\.zip$/i.test(f.name)) {
        if (!root.JSZip) throw new Error('ZIP-kirjasto puuttuu');
        const z = await root.JSZip.loadAsync(await f.arrayBuffer());
        for (const name of Object.keys(z.files)) {
          if (z.files[name].dir || /__MACOSX/.test(name)) continue;
          if (/\.(prj|cpg)$/i.test(name)) put(name, await z.files[name].async('string'));
          else if (/\.(shp|dbf)$/i.test(name)) put(name, await z.files[name].async('arraybuffer'));
        }
      } else if (/\.(prj|cpg)$/i.test(f.name)) put(f.name, await f.text());
      else if (/\.(shp|dbf)$/i.test(f.name)) put(f.name, await f.arrayBuffer());
    }
    const out = [];
    const bases = Object.keys(sets).filter(b => sets[b].shp);
    if (!bases.length) throw new Error('Valinnassa ei ollut .shp-tiedostoa. Valitse ZIP tai .shp + .dbf + .prj -tiedostot yhdessä.');
    for (const b of bases) {
      const s = sets[b];
      const recs = parseShp(s.shp);
      const rows = s.dbf ? parseDbf(s.dbf, s.cpg) : [];
      let first = null;
      for (const r of recs) if (r && r[0] && r[0][0]) { first = r[0][0]; break; }
      if (!first) continue;
      const toLL = makeToLatLon(s.prj, first[0], first[1]);
      recs.forEach((rings, i) => {
        if (!rings) return;
        // Ulkoreunat (myötäpäivään) ja reiät (vastapäivään) -> reiät saarekkeiksi
        const valid = rings.filter(r => r.length >= 4);
        let outers = valid.filter(r => ringSignedArea(r) < 0);
        let inners = valid.filter(r => ringSignedArea(r) > 0);
        if (!outers.length) { outers = valid.slice(0, 1); inners = valid.slice(1); }
        const nm = pickName(rows[i]) || ('Tuotu ' + (i + 1));
        const open = r => { const q = r.slice(); const a = q[0], z = q[q.length - 1]; if (a[0] === z[0] && a[1] === z[1]) q.pop(); return q; };
        const toCoords = r => open(r).map(p => toLL(p[0], p[1])).map(c => [+c[0].toFixed(7), +c[1].toFixed(7)]);
        const inPoly = (x, y, r) => {
          let ins = false;
          for (let a = 0, b = r.length - 1; a < r.length; b = a++) {
            if (((r[a][1] > y) !== (r[b][1] > y)) && (x < (r[b][0] - r[a][0]) * (y - r[a][1]) / (r[b][1] - r[a][1]) + r[a][0])) ins = !ins;
          }
          return ins;
        };
        outers.forEach((r, pi) => {
          if (open(r).length < 3) return;
          const holes = inners.filter(h => inPoly(h[0][0], h[0][1], r)).filter(h => open(h).length >= 3).map(toCoords);
          out.push({ name: nm + (outers.length > 1 ? ` (${pi + 1})` : ''), coords: toCoords(r), holes });
        });
      });
    }
    return out;
  }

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

  root.PeltoShp = { readShapefile, writeShapefile, parseShp, parseDbf, makeToLatLon };
})(typeof self !== 'undefined' ? self : this);
