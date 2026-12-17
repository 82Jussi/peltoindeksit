/* Peltoindeksit – laskentaydin (ei käyttöliittymää).
   UTM-muunnokset, peltoruudukko, kaistojen näytteistys COG-tiedostoista,
   indeksit, tilastot ja väriskaalat. */
(function (root) {
  'use strict';

  // ---------- UTM (WGS84) ----------
  const A = 6378137.0, F = 1 / 298.257223563, K0 = 0.9996;
  const E2 = F * (2 - F), EP2 = E2 / (1 - E2);
  const E4 = E2 * E2, E6 = E4 * E2;
  const D2R = Math.PI / 180, R2D = 180 / Math.PI;

  function zoneForLon(lon) { return Math.max(1, Math.min(60, Math.floor((lon + 180) / 6) + 1)); }

  function ll2utm(lat, lon, zone, south) {
    const phi = lat * D2R;
    const lam0 = ((zone - 1) * 6 - 180 + 3) * D2R;
    const sp = Math.sin(phi), cp = Math.cos(phi), tp = Math.tan(phi);
    const N = A / Math.sqrt(1 - E2 * sp * sp);
    const T = tp * tp, C = EP2 * cp * cp, Aa = cp * (lon * D2R - lam0);
    const M = A * ((1 - E2 / 4 - 3 * E4 / 64 - 5 * E6 / 256) * phi
      - (3 * E2 / 8 + 3 * E4 / 32 + 45 * E6 / 1024) * Math.sin(2 * phi)
      + (15 * E4 / 256 + 45 * E6 / 1024) * Math.sin(4 * phi)
      - (35 * E6 / 3072) * Math.sin(6 * phi));
    const x = K0 * N * (Aa + (1 - T + C) * Aa ** 3 / 6 + (5 - 18 * T + T * T + 72 * C - 58 * EP2) * Aa ** 5 / 120) + 500000;
    let y = K0 * (M + N * tp * (Aa * Aa / 2 + (5 - T + 9 * C + 4 * C * C) * Aa ** 4 / 24
      + (61 - 58 * T + T * T + 600 * C - 330 * EP2) * Aa ** 6 / 720));
    if (south) y += 10000000;
    return [x, y];
  }

  function utm2ll(x, y, zone, south) {
    const lam0 = ((zone - 1) * 6 - 180 + 3) * D2R;
    x -= 500000; if (south) y -= 10000000;
    const M = y / K0;
    const mu = M / (A * (1 - E2 / 4 - 3 * E4 / 64 - 5 * E6 / 256));
    const e1 = (1 - Math.sqrt(1 - E2)) / (1 + Math.sqrt(1 - E2));
    const phi1 = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu)
      + (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
      + (151 * e1 ** 3 / 96) * Math.sin(6 * mu) + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
    const s1 = Math.sin(phi1), c1 = Math.cos(phi1), t1 = Math.tan(phi1);
    const N1 = A / Math.sqrt(1 - E2 * s1 * s1);
    const R1 = A * (1 - E2) / Math.pow(1 - E2 * s1 * s1, 1.5);
    const T1 = t1 * t1, C1 = EP2 * c1 * c1, D = x / (N1 * K0);
    const lat = phi1 - (N1 * t1 / R1) * (D * D / 2 - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * EP2) * D ** 4 / 24
      + (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * EP2 - 3 * C1 * C1) * D ** 6 / 720);
    const lon = lam0 + (D - (1 + 2 * T1 + C1) * D ** 3 / 6
      + (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * EP2 + 24 * T1 * T1) * D ** 5 / 120) / c1;
    return [lat * R2D, lon * R2D];
  }

  // EPSG 326xx / 327xx -> {zone, south}; 3067 (ETRS-TM35FIN) ~ UTM 35N
  function epsgInfo(epsg) {
    epsg = Number(epsg);
    if (epsg >= 32601 && epsg <= 32660) return { zone: epsg - 32600, south: false };
    if (epsg >= 32701 && epsg <= 32760) return { zone: epsg - 32700, south: true };
    if (epsg === 3067) return { zone: 35, south: false };
    if (epsg >= 25828 && epsg <= 25838) return { zone: epsg - 25800, south: false };
    throw new Error('Tuntematon projektio EPSG:' + epsg);
  }

  // ---------- Geometria ----------
  function pointInRing(x, y, xs, ys) {
    let inside = false;
    for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) {
      if (((ys[i] > y) !== (ys[j] > y)) && (x < (xs[j] - xs[i]) * (y - ys[i]) / (ys[j] - ys[i]) + xs[i])) inside = !inside;
    }
    return inside;
  }

  function segX(ax, ay, bx, by, cx, cy, dx, dy) {
    const d = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
    if (d === 0) return false;
    const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / d;
    const u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / d;
    return t >= 0 && t <= 1 && u >= 0 && u <= 1;
  }

  function ringAreaM2(xs, ys) {
    let s = 0;
    for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) s += (xs[j] + xs[i]) * (ys[j] - ys[i]);
    return Math.abs(s / 2);
  }

  /* Pellon analyysiruudukko: 10 m ruudut pellon oman UTM-vyöhykkeen
     Sentinel-2-ruudukossa (ruutujen reunat 10 m kerrannaisissa). */
  function inAnyHole(x, y, hx, hy) {
    for (let h = 0; h < hx.length; h++) if (pointInRing(x, y, hx[h], hy[h])) return true;
    return false;
  }

  /* holes: saarekkeet [[[lat,lng],...], ...]. Saarekkeet EIVÄT muuta ruutujoukkoa
     (vain pellon ulkoraja ratkaisee, mitkä ruudut haetaan), joten välimuistissa olevat
     kaistat pysyvät käyttökelpoisina saarekkeita muokattaessa. Saarekkeessa olevat ruudut
     merkitään inner = 0, jolloin ne eivät ole mukana keskiarvossa eikä muissa tilastoissa. */
  function buildGrid(coords /* [[lat,lng],...] */, holes) {
    let lonC = 0, latC = 0;
    coords.forEach(c => { latC += c[0]; lonC += c[1]; });
    latC /= coords.length; lonC /= coords.length;
    const zone = zoneForLon(lonC), south = latC < 0;
    const epsg = (south ? 32700 : 32600) + zone;
    const xs = [], ys = [];
    coords.forEach(c => { const p = ll2utm(c[0], c[1], zone, south); xs.push(p[0]); ys.push(p[1]); });
    const hx = [], hy = [];
    (holes || []).forEach(hr => {
      if (!hr || hr.length < 3) return;
      const ax = [], ay = [];
      hr.forEach(c => { const p = ll2utm(c[0], c[1], zone, south); ax.push(p[0]); ay.push(p[1]); });
      hx.push(ax); hy.push(ay);
    });
    const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    const R = 10;
    const x0 = Math.floor(minX / R) * R, y1 = Math.ceil(maxY / R) * R;
    const w = Math.max(1, Math.ceil((maxX - x0) / R)), h = Math.max(1, Math.ceil((y1 - minY) / R));
    /* Mukaan otetaan KAIKKI ruudut, jotka koskettavat peltoa (myös reunaruudut, joiden
       keskipiste on pellon ulkopuolella) -> ei aukkoja reunoille. inner = keskipiste pellolla;
       tilastot (keskiarvo ym.) lasketaan vain näistä, jotta tien/metsän sekapikselit eivät vääristä. */
    const idx = [], cx = [], cy = [], inner = [];
    const nv = xs.length;
    const cellTouches = (cx0, cy0) => {
      // 1) jokin pellon kärkipiste ruudun sisällä
      for (let v = 0; v < nv; v++) if (xs[v] >= cx0 && xs[v] <= cx0 + R && ys[v] >= cy0 && ys[v] <= cy0 + R) return true;
      // 2) jokin ruudun näytepiste pellon sisällä
      for (let a = 0; a <= 4; a++) for (let b = 0; b <= 4; b++)
        if (pointInRing(cx0 + R * a / 4, cy0 + R * b / 4, xs, ys)) return true;
      // 3) pellon reuna leikkaa ruudun reunan
      const sx = [cx0, cx0 + R, cx0 + R, cx0], sy = [cy0, cy0, cy0 + R, cy0 + R];
      for (let v = 0, u = nv - 1; v < nv; u = v++)
        for (let e = 0; e < 4; e++)
          if (segX(xs[u], ys[u], xs[v], ys[v], sx[e], sy[e], sx[(e + 1) % 4], sy[(e + 1) % 4])) return true;
      return false;
    };
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const x = x0 + i * R + R / 2, y = y1 - j * R - R / 2;
        const inC = pointInRing(x, y, xs, ys);
        if (inC || cellTouches(x - R / 2, y - R / 2)) {
          idx.push(j * w + i); cx.push(x); cy.push(y);
          inner.push(inC && !inAnyHole(x, y, hx, hy) ? 1 : 0);
        }
      }
    }
    // Hyvin kapea/pieni pelto: jos yhdenkään ruudun keskipiste ei osu, lasketaan kaikki saarekkeiden ulkopuoliset
    if (!inner.some(v => v)) for (let k = 0; k < inner.length; k++) inner[k] = inAnyHole(cx[k], cy[k], hx, hy) ? 0 : 1;
    if (!idx.length) {
      const x = (minX + maxX) / 2, y = (minY + maxY) / 2;
      const i = Math.min(w - 1, Math.floor((x - x0) / R)), j = Math.min(h - 1, Math.floor((y1 - y) / R));
      idx.push(j * w + i); cx.push(x0 + i * R + R / 2); cy.push(y1 - j * R - R / 2); inner.push(1);
    }
    return {
      zone, south, epsg, res: R, x0, y1, w, h,
      polyX: xs, polyY: ys, holeX: hx, holeY: hy,
      cellIndex: Int32Array.from(idx), cx: Float64Array.from(cx), cy: Float64Array.from(cy), inner: Uint8Array.from(inner),
      nInner: inner.reduce((a, b) => a + b, 0),
      n: idx.length,
      areaHa: Math.max(0, ringAreaM2(xs, ys) - hx.reduce((s, a, h) => s + ringAreaM2(a, hy[h]), 0)) / 10000,
      holeAreaHa: hx.reduce((s, a, h) => s + ringAreaM2(a, hy[h]), 0) / 10000,
      _coordCache: {}
    };
  }

  // Ruutujen keskipisteet halutussa UTM-projektiossa
  function gridCoordsIn(grid, epsg) {
    if (Number(epsg) === grid.epsg) return { x: grid.cx, y: grid.cy };
    if (grid._coordCache[epsg]) return grid._coordCache[epsg];
    const t = epsgInfo(epsg);
    const X = new Float64Array(grid.n), Y = new Float64Array(grid.n);
    for (let k = 0; k < grid.n; k++) {
      const ll = utm2ll(grid.cx[k], grid.cy[k], grid.zone, grid.south);
      const p = ll2utm(ll[0], ll[1], t.zone, t.south);
      X[k] = p[0]; Y[k] = p[1];
    }
    return (grid._coordCache[epsg] = { x: X, y: Y });
  }

  // ---------- GeoTIFF-näytteistys ----------
  function imageEpsg(image, fallback) {
    try {
      const gk = image.getGeoKeys ? image.getGeoKeys() : null;
      if (gk && gk.ProjectedCSTypeGeoKey && gk.ProjectedCSTypeGeoKey !== 32767) return gk.ProjectedCSTypeGeoKey;
    } catch (e) { /* ohitetaan */ }
    if (fallback) return fallback;
    throw new Error('Kuvan projektiota ei saatu selville');
  }

  /* Lukee yhden kaistan arvot pellon ruutuihin.
     Palauttaa Float32Array (NaN = ei dataa). conv(dn) muuntaa DN-arvon. */
  async function sampleImage(image, grid, opts) {
    const epsg = imageEpsg(image, opts.fallbackEpsg);
    const pts = gridCoordsIn(grid, epsg);
    const [ox, oy] = image.getOrigin();
    const [rx, ry] = image.getResolution(); // ry < 0
    const W = image.getWidth(), H = image.getHeight();
    const cols = new Int32Array(grid.n), rows = new Int32Array(grid.n);
    let c0 = Infinity, c1 = -Infinity, r0 = Infinity, r1 = -Infinity;
    for (let k = 0; k < grid.n; k++) {
      const c = Math.floor((pts.x[k] - ox) / rx), r = Math.floor((pts.y[k] - oy) / ry);
      cols[k] = c; rows[k] = r;
      if (c >= 0 && c < W && r >= 0 && r < H) {
        if (c < c0) c0 = c; if (c > c1) c1 = c; if (r < r0) r0 = r; if (r > r1) r1 = r;
      }
    }
    const out = new Float32Array(grid.n).fill(NaN);
    if (c0 === Infinity) return out; // pelto ei osu kuvaan
    const ww = c1 - c0 + 1;
    const ras = await image.readRasters({ window: [c0, r0, c1 + 1, r1 + 1], samples: [0], interleave: false });
    const band = ras[0];
    const nodata = opts.nodata;
    const conv = opts.conv || (v => v);
    for (let k = 0; k < grid.n; k++) {
      const c = cols[k], r = rows[k];
      if (c < c0 || c > c1 || r < r0 || r > r1) continue;
      const dn = band[(r - r0) * ww + (c - c0)];
      if (dn === nodata || dn === undefined) continue;
      out[k] = conv(dn);
    }
    return out;
  }

  // ---------- Pilvisyys SCL-luokista ----------
  // 1 viallinen, 3 pilven varjo, 8/9 pilvi, 10 ohut cirrus, 11 lumi/jää
  const SCL_BAD = new Set([1, 3, 8, 9, 10, 11]);
  function cloudStats(scl) {
    let valid = 0, bad = 0;
    for (let k = 0; k < scl.length; k++) {
      const v = scl[k];
      if (Number.isNaN(v) || v === 0) continue;
      valid++; if (SCL_BAD.has(v)) bad++;
    }
    return { valid, bad, cloudPct: valid ? 100 * bad / valid : null, coverPct: scl.length ? 100 * valid / scl.length : 0 };
  }

  // ---------- Indeksit ----------
  const INDICES = {
    NDVI: { name: 'NDVI – kasvillisuus', bands: ['nir', 'red'], range: [0, 1], cmap: 'veg', diff: 0.3,
      f: b => (b.nir - b.red) / (b.nir + b.red) },
    NDRE: { name: 'NDRE – punareuna (typpi, myöhäinen kasvu)', bands: ['nir', 'rededge1'], range: [0, 0.6], cmap: 'veg', diff: 0.2,
      f: b => (b.nir - b.rededge1) / (b.nir + b.rededge1) },
    GNDVI: { name: 'GNDVI – vihreä NDVI (klorofylli)', bands: ['nir', 'green'], range: [0, 0.9], cmap: 'veg', diff: 0.25,
      f: b => (b.nir - b.green) / (b.nir + b.green) },
    EVI: { name: 'EVI – tehostettu kasvillisuusindeksi', bands: ['nir', 'red', 'blue'], range: [0, 1], cmap: 'veg', diff: 0.3,
      f: b => 2.5 * (b.nir - b.red) / (b.nir + 6 * b.red - 7.5 * b.blue + 1) },
    SAVI: { name: 'SAVI – maaperäkorjattu', bands: ['nir', 'red'], range: [0, 0.8], cmap: 'veg', diff: 0.25,
      f: b => 1.5 * (b.nir - b.red) / (b.nir + b.red + 0.5) },
    NDMI: { name: 'NDMI – kasvuston kosteus', bands: ['nir', 'swir16'], range: [-0.3, 0.5], cmap: 'moist', diff: 0.25,
      f: b => (b.nir - b.swir16) / (b.nir + b.swir16) },
    NDWI: { name: 'NDWI – vesi / märkyys', bands: ['green', 'nir'], range: [-0.8, 0.2], cmap: 'moist', diff: 0.25,
      f: b => (b.green - b.nir) / (b.green + b.nir) },
    MSAVI2: { name: 'MSAVI2 – harva kasvusto (alkukesä)', bands: ['nir', 'red'], range: [0, 0.8], cmap: 'veg', diff: 0.25,
      f: b => (2 * b.nir + 1 - Math.sqrt(Math.max(0, (2 * b.nir + 1) ** 2 - 8 * (b.nir - b.red)))) / 2 },
    EVI2: { name: 'EVI2 – tiheä kasvusto', bands: ['nir', 'red'], range: [0, 1], cmap: 'veg', diff: 0.3,
      f: b => 2.5 * (b.nir - b.red) / (b.nir + 2.4 * b.red + 1) },
    CIRE: { name: 'CI Red Edge – lehtivihreä', bands: ['nir', 'rededge1'], range: [0, 4], cmap: 'veg', diff: 1,
      f: b => b.nir / b.rededge1 - 1 },
    BSI: { name: 'BSI – paljas maa', bands: ['swir16', 'red', 'nir', 'blue'], range: [-0.5, 0.3], cmap: 'soil', diff: 0.2,
      f: b => ((b.swir16 + b.red) - (b.nir + b.blue)) / ((b.swir16 + b.red) + (b.nir + b.blue)) },
    NBR: { name: 'NBR – kasvuston vauriot ja muutokset', bands: ['nir', 'swir22'], range: [-0.2, 0.8], cmap: 'veg', diff: 0.3,
      f: b => (b.nir - b.swir22) / (b.nir + b.swir22) },
    // Kuvat (ei indeksiarvoa): kaistat näytetään suoraan väreinä
    RGB: { name: 'RGB – luonnolliset värit', image: true, bands: ['red', 'green', 'blue'], max: 0.18 },
    FCIR: { name: 'Vääräväri – kasvillisuus (NIR-R-G)', image: true, bands: ['nir', 'red', 'green'], max: [0.45, 0.18, 0.18] }
  };

  function computeIndex(key, bands, mask) {
    const def = INDICES[key];
    const n = bands[def.bands[0]].length;
    const out = new Float32Array(n).fill(NaN);
    const b = {};
    for (let k = 0; k < n; k++) {
      if (mask && !mask[k]) continue;
      let ok = true;
      for (const nm of def.bands) { const v = bands[nm][k]; if (Number.isNaN(v)) { ok = false; break; } b[nm] = v; }
      if (!ok) continue;
      const v = def.f(b);
      if (Number.isFinite(v)) out[k] = v;
    }
    return out;
  }

  function stats(arr, only) {
    const v = [];
    for (let k = 0; k < arr.length; k++) if (!Number.isNaN(arr[k]) && (!only || only[k])) v.push(arr[k]);
    if (!v.length) return null;
    v.sort((a, b) => a - b);
    const q = p => v[Math.min(v.length - 1, Math.max(0, Math.round(p * (v.length - 1))))];
    let s = 0; v.forEach(x => s += x);
    return { n: v.length, mean: s / v.length, min: v[0], max: v[v.length - 1], p2: q(0.02), p98: q(0.98), median: q(0.5) };
  }

  // ---------- Väriskaalat ----------
  const CMAPS = {
    veg: [[0, [165, 0, 38]], [0.2, [244, 109, 67]], [0.4, [254, 224, 139]], [0.6, [166, 217, 106]], [0.8, [26, 152, 80]], [1, [0, 90, 40]]],
    moist: [[0, [140, 81, 10]], [0.25, [216, 179, 101]], [0.5, [246, 232, 195]], [0.75, [90, 180, 172]], [1, [1, 80, 140]]],
    soil: [[0, [0, 104, 55]], [0.35, [166, 217, 106]], [0.6, [254, 224, 139]], [0.8, [191, 129, 45]], [1, [120, 60, 20]]],
        diff: [[0, [178, 24, 43]], [0.25, [239, 138, 98]], [0.5, [247, 247, 247]], [0.75, [127, 191, 123]], [1, [27, 120, 55]]]
  };
  function colorAt(cmap, t) {
    const s = CMAPS[cmap];
    if (!(t >= 0)) t = 0; if (t > 1) t = 1;
    for (let i = 1; i < s.length; i++) {
      if (t <= s[i][0]) {
        const [t0, c0] = s[i - 1], [t1, c1] = s[i];
        const u = (t - t0) / (t1 - t0 || 1);
        return [c0[0] + (c1[0] - c0[0]) * u, c0[1] + (c1[1] - c0[1]) * u, c0[2] + (c1[2] - c0[2]) * u].map(Math.round);
      }
    }
    return s[s.length - 1][1];
  }
  function cssGradient(cmap) {
    return 'linear-gradient(to right,' + CMAPS[cmap].map(([t, c]) => `rgb(${c.join(',')}) ${Math.round(t * 100)}%`).join(',') + ')';
  }

  /* Piirtää pellon arvot lat/lon-kankaalle (Leafletin imageOverlay).
     values: Float32Array pellon ruuduille; bad: Uint8Array (1 = pilvi/varjo). */
  function renderField(grid, values, bad, range, cmap, opts) {
    const ll = grid.polyX.map((x, i) => utm2ll(x, grid.polyY[i], grid.zone, grid.south));
    const lats = ll.map(p => p[0]), lons = ll.map(p => p[1]);
    const S = Math.min(...lats), N = Math.max(...lats), Wl = Math.min(...lons), E = Math.max(...lons);
    const mPerDegLat = 111320, mPerDegLon = 111320 * Math.cos((S + N) / 2 * D2R);
    const px = opts && opts.pixelM || 2.5;
    let cw = Math.ceil((E - Wl) * mPerDegLon / px), ch = Math.ceil((N - S) * mPerDegLat / px);
    const maxSide = 1400, sc = Math.max(1, Math.max(cw, ch) / maxSide);
    cw = Math.max(2, Math.round(cw / sc)); ch = Math.max(2, Math.round(ch / sc));
    const full = new Float32Array(grid.w * grid.h).fill(NaN);
    const fullBad = new Uint8Array(grid.w * grid.h);
    const pos = new Int32Array(grid.w * grid.h).fill(-1); // ruutu -> pellon pikselin indeksi
    for (let k = 0; k < grid.n; k++) {
      const c = grid.cellIndex[k]; full[c] = values[k]; pos[c] = k; if (bad && bad[k]) fullBad[c] = 1;
    }
    const colorFn = opts && opts.color;
    const img = new Uint8ClampedArray(cw * ch * 4);
    const [lo, hi] = range, span = (hi - lo) || 1;
    for (let j = 0; j < ch; j++) {
      const lat = N - (j + 0.5) / ch * (N - S);
      for (let i = 0; i < cw; i++) {
        const lon = Wl + (i + 0.5) / cw * (E - Wl);
        const p = ll2utm(lat, lon, grid.zone, grid.south);
        if (!pointInRing(p[0], p[1], grid.polyX, grid.polyY)) continue;
        if (grid.holeX && grid.holeX.length && inAnyHole(p[0], p[1], grid.holeX, grid.holeY)) continue; // saareke: läpinäkyvä
        let gi = Math.floor((p[0] - grid.x0) / grid.res), gj = Math.floor((grid.y1 - p[1]) / grid.res);
        gi = Math.min(grid.w - 1, Math.max(0, gi)); gj = Math.min(grid.h - 1, Math.max(0, gj));
        const c = gj * grid.w + gi, o = (j * cw + i) * 4;
        const v = full[c];
        if (fullBad[c]) { // pilvi: harmaa raidoitus
          const stripe = ((i + j) >> 2) & 1;
          img[o] = img[o + 1] = img[o + 2] = stripe ? 120 : 200; img[o + 3] = 200;
        } else if (Number.isNaN(v)) {
          img[o] = img[o + 1] = img[o + 2] = 160; img[o + 3] = 90;
        } else {
          const col = colorFn ? colorFn(pos[c]) : colorAt(cmap, (v - lo) / span);
          img[o] = col[0]; img[o + 1] = col[1]; img[o + 2] = col[2]; img[o + 3] = 255;
        }
      }
    }
    return { width: cw, height: ch, data: img, bounds: [[S, Wl], [N, E]] };
  }

  /* RGB- ja väärävärikuva: kolme kaistaa (heijastus) -> värit.
     max = heijastus, joka näytetään täytenä värinä (kaistakohtainen tai yhteinen);
     gain = kirkkauskerroin; gamma 0.8 tuo tummat sävyt esiin. Sama venytys kaikille
     päiville, joten kuvat ovat vertailukelpoisia. */
  function renderRGB(grid, r, g, b, bad, max, gain) {
    const mx = Array.isArray(max) ? max : [max, max, max];
    const k = gain || 1, gam = 0.8;
    const tone = (v, m) => (v > 0 ? Math.round(255 * Math.min(1, Math.pow(v * k / m, gam))) : 0);
    const vals = new Float32Array(r.length);
    for (let i = 0; i < r.length; i++) vals[i] = Number.isNaN(r[i]) || Number.isNaN(g[i]) || Number.isNaN(b[i]) ? NaN : 0;
    return renderField(grid, vals, bad, [0, 1], null, {
      color: idx => [tone(r[idx], mx[0]), tone(g[idx], mx[1]), tone(b[idx], mx[2])]
    });
  }

  // Arvo yksittäisessä pisteessä
  function valueAt(grid, values, lat, lon) {
    const p = ll2utm(lat, lon, grid.zone, grid.south);
    if (grid.holeX && grid.holeX.length && inAnyHole(p[0], p[1], grid.holeX, grid.holeY)) return NaN;
    const gi = Math.floor((p[0] - grid.x0) / grid.res), gj = Math.floor((grid.y1 - p[1]) / grid.res);
    if (gi < 0 || gj < 0 || gi >= grid.w || gj >= grid.h) return NaN;
    const c = gj * grid.w + gi;
    // binäärihaku cellIndexistä (nouseva järjestys)
    let lo = 0, hi = grid.n - 1;
    while (lo <= hi) { const m = (lo + hi) >> 1; const v = grid.cellIndex[m]; if (v === c) return values[m]; if (v < c) lo = m + 1; else hi = m - 1; }
    return NaN;
  }

  const api = { zoneForLon, ll2utm, utm2ll, epsgInfo, pointInRing, inAnyHole, ringAreaM2, buildGrid, gridCoordsIn,
    imageEpsg, sampleImage, cloudStats, SCL_BAD, INDICES, computeIndex, stats, CMAPS, colorAt, cssGradient,
    renderField, renderRGB, valueAt };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.PeltoCore = api;
})(typeof self !== 'undefined' ? self : this);
