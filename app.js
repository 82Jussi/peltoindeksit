/* Peltoindeksit – käyttöliittymä */
(function () {
  'use strict';
  const C = window.PeltoCore;
  const STAC = 'https://earth-search.aws.element84.com/v1';
  const BAND_KEYS = {
    red: ['red', 'B04'], green: ['green', 'B03'], blue: ['blue', 'B02'], nir: ['nir', 'B08'],
    rededge1: ['rededge1', 'B05'], swir16: ['swir16', 'B11'], swir22: ['swir22', 'B12'], scl: ['scl', 'SCL']
  };
  const MIN_COVER = 80; // % pellosta oltava kuvan data-alueella

  const $ = id => document.getElementById(id);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDate = d => { const [y, m, dd] = d.split('-'); return `${+dd}.${+m}.${y}`; };
  const isoDay = dt => dt.toISOString().slice(0, 10);
  // Suomalainen päivämäärä pp.kk.vvvv <-> ISO vvvv-kk-pp
  const parseFi = s => {
    const m = /^\s*(\d{1,2})\.(\d{1,2})\.(\d{4})\s*$/.exec(s || '');
    if (!m) return null;
    const d = +m[1], mo = +m[2], y = +m[3];
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    return dt.toISOString().slice(0, 10);
  };
  const fmt = (v, d = 2) => (v === null || v === undefined || Number.isNaN(v)) ? '–' : v.toFixed(d);
  const fmtSigned = (v, d = 2) => (Number.isNaN(v) || v === null || v === undefined) ? '–' : (v > 0 ? '+' : '') + v.toFixed(d);

  // ---------- Tallennus ----------
  const store = {
    get(k, def) { try { const v = localStorage.getItem('pelto.' + k); return v ? JSON.parse(v) : def; } catch (e) { return def; } },
    set(k, v) {
      try { localStorage.setItem('pelto.' + k, JSON.stringify(v)); return true; }
      catch (e) { console.warn('Tallennus epäonnistui', e); return false; }
    }
  };
  const today = new Date();
  // Oletusväli: 12 kuukautta taaksepäin tästä päivästä
  const minusMonths = (d, m) => { const x = new Date(d); x.setMonth(x.getMonth() - m); return x; };
  const defStart = minusMonths(today, 12);
  const S = Object.assign({
      start: isoDay(defStart), end: isoDay(today), fieldCloud: 10, sceneCloud: 90, mask: true, opacity: 0.9,
    collection: 'sentinel-2-l2a', endToday: true, index: 'NDVI', scale: 'fixed', basemap: 'Ilmakuva'
  }, store.get('settings', {}));
  const saveSettings = () => store.set('settings', S);
  // Kertaluonteinen siirtymä uuteen oletukseen: aikaväli 12 kuukautta
  if (!S.v4) { S.start = isoDay(minusMonths(new Date(S.end), 12)); S.v3 = S.v4 = true; saveSettings(); }

  let fields = store.get('fields', []); // {id, name, coords:[[lat,lng],...], holes:[[[lat,lng],...],...]}
  fields.forEach(f => { if (!Array.isArray(f.holes)) f.holes = []; });
  const saveFields = () => store.set('fields', fields.map(f => ({ id: f.id, name: f.name, coords: f.coords, holes: f.holes || [] })));
  /* Pilvisyysvälimuisti: yksi merkintä = pelto × kuvauspäivä (~60 tavua).
     Raja 25 000 merkintää (~1,5 Mt) riittää esim. 40 pellolle koko vuoden ajalta.
     Jos selaimen tallennustila loppuu, vanhimmat merkinnät poistetaan ja yritetään uudelleen. */
  const CLOUD_MAX = 25000;
  let cloudCache = store.get('cloud', {});
  const saveCloud = () => {
    let keys = Object.keys(cloudCache);
    if (keys.length > CLOUD_MAX) keys.slice(0, keys.length - CLOUD_MAX).forEach(k => delete cloudCache[k]);
    for (let tries = 0; tries < 4; tries++) {
      if (store.set('cloud', cloudCache)) return;
      keys = Object.keys(cloudCache);
      keys.slice(0, Math.ceil(keys.length / 3)).forEach(k => delete cloudCache[k]);
    }
  };

  function hashCoords(coords) {
    const s = coords.map(c => c[0].toFixed(6) + ',' + c[1].toFixed(6)).join(';');
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }

  // Ajonaikainen tila
  const RT = {
    scenes: {},       // fieldId -> [{date, item, cloudPct, coverPct}]
    dates: [],        // [{date, clear, total, avgCloud}]
    date: '', cmpDate: '', compare: false,
    results: {},      // fieldId -> tulos
    searchToken: 0, viewToken: 0,
    sel: null         // kartalta valittu pelto (id) – päivävalikossa vain sen pilvettömät päivät
  };
  fields.forEach(prepField);

  function prepField(f) {
    if (!Array.isArray(f.holes)) f.holes = [];
    f.grid = C.buildGrid(f.coords, f.holes);
    f.hash = hashCoords(f.coords); // vain ulkoraja: saarekkeiden muokkaus ei vaadi uutta pilvisyyshakua
    return f;
  }

  // ---------- Kartta ----------
  const map = L.map('map', { zoomControl: true, doubleClickZoom: true });
  map.createPane('indexPane'); map.getPane('indexPane').style.zIndex = 350;
  const bases = {
    'Ilmakuva': L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 19, maxNativeZoom: 18, attribution: 'Ilmakuva © Esri' }),
    'Peruskartta (OSM)': L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
      { maxZoom: 19, attribution: '© OpenStreetMap' })
  };
  (bases[S.basemap] || bases['Ilmakuva']).addTo(map);
  L.control.layers(bases, null, { position: 'topright' }).addTo(map);
  map.on('baselayerchange', e => { S.basemap = e.name; saveSettings(); });
  map.attributionControl.addAttribution('Copernicus Sentinel -data (ESA) · Earth Search');
  const overlayGroup = L.layerGroup().addTo(map);
  const fieldGroup = L.featureGroup().addTo(map);
  // Kartan koko päivitetään, jos otsikkopalkin korkeus muuttuu (esim. puhelimen kääntö)
  new ResizeObserver(() => map.invalidateSize()).observe($('map'));

  function fieldStyle(f) {
    return f && RT.sel === f.id
      ? { color: '#ffeb3b', weight: 4, opacity: 1, fillOpacity: 0.04, fillColor: '#fff' }   // valittu pelto
      : { color: '#ffffff', weight: 2, opacity: 0.95, fillOpacity: 0.04, fillColor: '#fff' };
  }
  function holeStyle() { return { color: '#ffb74d', weight: 2, opacity: 1, dashArray: '5 5', fillColor: '#000', fillOpacity: 0.12 }; }
  const fieldLatLngs = f => [f.coords].concat(f.holes || []);
  function addFieldLayer(f) {
    f.layer = L.polygon(fieldLatLngs(f), fieldStyle(f)).addTo(fieldGroup);
    f.layer.bindTooltip(esc(f.name), { permanent: true, direction: 'center', className: 'flabel' });
    f.layer.on('click', e => { if (draw) return; L.DomEvent.stopPropagation(e); selectField(f, e.latlng); });
    drawHoleLayers(f);
  }
  // Saarekkeet omina kerroksinaan (katkoviiva), jotta niitä voi napauttaa, muokata ja poistaa
  function drawHoleLayers(f) {
    (f.holeLayers || []).forEach(l => fieldGroup.removeLayer(l));
    f.holeLayers = (f.holes || []).map((h, i) => {
      const l = L.polygon(h, holeStyle()).addTo(fieldGroup);
      l.on('click', e => { if (draw) return; L.DomEvent.stopPropagation(e); selectField(f, e.latlng); });
      return l;
    });
  }
  function updateFieldLayer(f) { f.layer.setLatLngs(fieldLatLngs(f)); drawHoleLayers(f); }
  fields.forEach(addFieldLayer);
  if (fields.length) map.fitBounds(fieldGroup.getBounds(), { padding: [30, 30], maxZoom: 16 });
  else map.setView([63.08, 21.65], 11);

  // ---------- Käyttöliittymän perusosat ----------
  const selIndex = $('selIndex'), selDate = $('selDate'), selScale = $('selScale'), selCmpDate = $('selCmpDate');
  // Indeksit ja kuvat omina ryhminään valikossa
  [['Indeksit', false], ['Satelliittikuvat', true]].forEach(([label, img]) => {
    const g = document.createElement('optgroup'); g.label = label;
    Object.entries(C.INDICES).filter(([, d]) => !!d.image === img).forEach(([k, d]) => g.appendChild(new Option(d.name, k)));
    selIndex.appendChild(g);
  });
  if (!C.INDICES[S.index]) S.index = 'NDVI';
  selIndex.value = S.index; selScale.value = S.scale;
  const isImage = () => !!(C.INDICES[S.index] && C.INDICES[S.index].image);

  function setStatus(msg) { $('status').textContent = msg; if (typeof updateSummary === 'function') updateSummary(); }
  function setProgress(frac) {
    const p = $('progress');
    if (frac === null) { p.style.display = 'none'; return; }
    p.style.display = 'block'; p.firstElementChild.style.width = Math.round(frac * 100) + '%';
  }
  function placeLegend() {
    const ph = $('panel').getBoundingClientRect().height;
    $('legend').style.bottom = (ph + 20) + 'px';
  }
  new ResizeObserver(placeLegend).observe($('panel'));

  /* ---------- Ohjauspaneelin pienennys ----------
     Kahvasta: pyyhkäisy alas pienentää, pyyhkäisy ylös avaa, napautus (tai Enter) vaihtaa tilaa.
     Pienennettynä näkyy vain kahva ja yhteenveto (indeksi ja päivä). Tila muistetaan. */
  const panel = $('panel'), handle = $('panelHandle');
  function updateSummary() {
    const d = RT.date ? fmtDate(RT.date) : '–';
    const cmp = !isImage() && RT.compare && RT.cmpDate && RT.cmpDate !== RT.date ? ` vs. ${fmtDate(RT.cmpDate)}` : '';
    const sf = selField();
    $('panelSummary').textContent = `▲ ${sf ? sf.name + ' · ' : ''}${S.index} · ${d}${cmp}`;
  }
  function setCollapsed(c) {
    panel.classList.toggle('collapsed', c);
    handle.setAttribute('aria-expanded', String(!c));
    handle.setAttribute('aria-label', c ? 'Avaa ohjauspaneeli' : 'Pienennä ohjauspaneeli');
    S.panelCollapsed = c; saveSettings();
    updateSummary();
    requestAnimationFrame(placeLegend);
  }
  let drag = null, suppressClick = false;
  handle.addEventListener('pointerdown', e => {
    if (e.button !== undefined && e.button !== 0) return;
    drag = { y: e.clientY, dy: 0, id: e.pointerId };
    try { handle.setPointerCapture(e.pointerId); } catch (err) { /* ohitetaan */ }
  });
  handle.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.dy = e.clientY - drag.y;
    const collapsed = panel.classList.contains('collapsed');
    // seuraa sormea vain sallittuun suuntaan
    const dy = collapsed ? Math.max(-80, Math.min(0, drag.dy)) : Math.max(0, Math.min(200, drag.dy));
    if (Math.abs(drag.dy) > 4) { panel.classList.add('dragging'); panel.style.setProperty('--dy', dy + 'px'); }
  });
  const endDrag = e => {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    const dy = drag.dy; drag = null;
    panel.classList.remove('dragging'); panel.style.removeProperty('--dy');
    const collapsed = panel.classList.contains('collapsed');
    if (Math.abs(dy) > 6) {
      suppressClick = true; setTimeout(() => { suppressClick = false; }, 150);
      if (!collapsed && dy > 30) setCollapsed(true);
      else if (collapsed && dy < -20) setCollapsed(false);
    }
  };
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
  handle.addEventListener('click', () => { if (suppressClick) return; setCollapsed(!panel.classList.contains('collapsed')); });
  if (S.panelCollapsed) setCollapsed(true); else updateSummary();

  /* Väriskaalan valikkotekstit valitun indeksin mukaan:
     kiinteä = indeksin tyypillinen alue (sama kaikille päiville), venytetty = valitun päivän arvot. */
  function updateScaleLabels() {
      const d = C.INDICES[S.index];
      // Kuvilla ei ole väriskaalaa eikä vertailua: niiden tilalla kirkkaussäädin
      const img = !!d.image;
      $('scaleWrap').style.display = img ? 'none' : '';
      $('cmpChkWrap').style.display = img ? 'none' : '';
      $('cmpWrap').style.display = !img && RT.compare ? '' : 'none';
      $('gainWrap').style.display = img ? '' : 'none';
          if (img) return;
    const n = v => String(v).replace('.', ',');
    selScale.options[0].text = `Kiinteä ${n(d.range[0])}…${n(d.range[1])} (vertailukelpoinen päivien välillä)`;
    selScale.options[1].text = 'Venytetty päivän arvoihin (sama kaikille pelloille)';
    selScale.options[2].text = 'Peltokohtainen (erot pellon sisällä)';
  }
  updateScaleLabels();
  selIndex.addEventListener('change', () => { S.index = selIndex.value; saveSettings(); updateScaleLabels(); gainTxt(); refreshView(); });
  selScale.addEventListener('change', () => { S.scale = selScale.value; saveSettings(); renderAll(); });
    // Kuvan kirkkaus: piirretään uudelleen ilman uutta latausta
    // Kirkkaus muistetaan erikseen RGB- ja väärävärikuvalle
      if (!S.gains || typeof S.gains !== 'object') S.gains = { RGB: 1, FCIR: 1 };
      const gainEl = $('selGain');
      const curGain = () => S.gains[S.index] || 1;
      const gainTxt = () => { gainEl.value = curGain(); $('gainVal').textContent = Math.round(curGain() * 100) + ' %'; };
      gainTxt();
      gainEl.addEventListener('input', () => { S.gains[S.index] = Math.min(3, Math.max(0.4, Number(gainEl.value) || 1)); gainTxt(); renderAll(); });
    gainEl.addEventListener('change', saveSettings);
  selDate.addEventListener('change', () => { if (!selDate.value) return; RT.date = selDate.value; map.closePopup(); refreshView(); });
  selCmpDate.addEventListener('change', () => { if (!selCmpDate.value) return; RT.cmpDate = selCmpDate.value; map.closePopup(); refreshView(); });
  $('selClear').addEventListener('click', () => selectField(null));
  $('chkCompare').addEventListener('change', e => {
    RT.compare = e.target.checked; $('cmpWrap').style.display = RT.compare ? '' : 'none';
    if (RT.compare && (!RT.cmpDate || RT.cmpDate === RT.date)) {
      const list = menuDates().map(d => d.date);
      const cur = selDate.value || RT.date;
      const i = list.indexOf(cur);
      const other = list[i + 1] || list[i - 1];
      if (other) { RT.cmpDate = other; selCmpDate.value = other; }
    }
    refreshView();
  });

  // ---------- GeoTIFF ----------
  let GT = null;
  async function geotiffLib() {
    if (GT) return GT;
    if (window.GeoTIFF && window.GeoTIFF.fromUrl) return (GT = window.GeoTIFF);
    GT = await import('https://esm.sh/geotiff@2.1.3');
    return GT;
  }
  const imgCache = new Map();
  function getImage(url) {
    if (imgCache.has(url)) { const p = imgCache.get(url); imgCache.delete(url); imgCache.set(url, p); return p; }
    const p = (async () => { const lib = await geotiffLib(); const t = await lib.fromUrl(url, { cache: true }); return t.getImage(); })();
    imgCache.set(url, p);
    p.catch(() => imgCache.delete(url));
    while (imgCache.size > 80) imgCache.delete(imgCache.keys().next().value);
    return p;
  }

  function hrefOf(asset) {
    const h = asset.href;
    const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(h);
    return m ? `https://${m[1]}.s3.us-west-2.amazonaws.com/${m[2]}` : h;
  }
  function assetFor(item, band) {
    for (const k of BAND_KEYS[band]) if (item.assets[k] && /\.tiff?$/i.test(item.assets[k].href.split('?')[0])) return item.assets[k];
    return null;
  }
  function itemEpsg(item) {
    const p = item.properties;
    if (p['proj:epsg']) return p['proj:epsg'];
    if (p['proj:code']) return Number(String(p['proj:code']).split(':').pop());
    return null;
  }

  /* Offset (BOA_ADD_OFFSET) -korjaus.
     - Collection 1: data on alkuperäistä, käytetään metatiedon scale/offset-arvoja.
     - Vanha sentinel-2-l2a: osassa tiedostoista offset on jo poistettu, eikä metatietoon voi luottaa.
       Tarkistetaan kuvan karkeimmasta yleiskuvasta, onko NIR-kaistalla tummia (vesi) arvoja alle 800:
       jos on, offset on jo poistettu (0); muuten käytetään -0.1. Tulos tallennetaan välimuistiin. */
  const offsetCache = store.get('offs', {});
  const offsetPending = new Map();
  function itemOffset(item, declared) {
    if (item.collection !== 'sentinel-2-l2a') return Promise.resolve(declared);
    const p = item.properties;
    const pb = parseFloat(p['s2:processing_baseline'] || '0');
    if (pb && pb < 4) return Promise.resolve(0);
    if (p['earthsearch:boa_offset_applied'] === true) return Promise.resolve(0);
    if (item.id in offsetCache) return Promise.resolve(offsetCache[item.id]);
    if (offsetPending.has(item.id)) return offsetPending.get(item.id);
    const pr = (async () => {
      const asset = assetFor(item, 'nir');
      const lib = await geotiffLib();
      const t = await lib.fromUrl(hrefOf(asset));
      const n = await t.getImageCount();
      const img = await t.getImage(n - 1);
      const [band] = await img.readRasters({ samples: [0], interleave: false });
      let valid = 0, low = 0;
      for (let k = 0; k < band.length; k++) { const v = band[k]; if (!v) continue; valid++; if (v < 800) low++; }
      const off = (valid && low / valid > 0.002) ? 0 : -0.1;
      offsetCache[item.id] = off;
      const keys = Object.keys(offsetCache); if (keys.length > 3000) keys.slice(0, 1000).forEach(k => delete offsetCache[k]);
      store.set('offs', offsetCache);
      return off;
    })();
    offsetPending.set(item.id, pr);
    pr.catch(() => {}).finally(() => offsetPending.delete(item.id));
    return pr;
  }
  async function convFor(item, asset, band) {
    if (band === 'scl') return { conv: v => v, nodata: 0 };
    const rb = (asset['raster:bands'] || asset.bands || [])[0] || {};
    const scale = rb.scale ?? 0.0001;
    const offset = await itemOffset(item, rb.offset ?? 0);
    return { conv: v => v * scale + offset, nodata: rb.nodata ?? 0 };
  }

  const bandCache = new Map();
  async function loadBand(f, item, band) {
    const key = f.hash + '|' + item.id + '|' + band;
    if (bandCache.has(key)) return bandCache.get(key);
    const asset = assetFor(item, band);
    if (!asset) throw new Error('Kaistaa ' + band + ' ei löydy kuvasta');
    const p = (async () => {
      const image = await getImage(hrefOf(asset));
      const { conv, nodata } = await convFor(item, asset, band);
      return C.sampleImage(image, f.grid, { conv, nodata, fallbackEpsg: itemEpsg(item) });
    })();
    bandCache.set(key, p);
    p.catch(() => bandCache.delete(key));
    while (bandCache.size > 400) bandCache.delete(bandCache.keys().next().value);
    return p;
  }

  async function pool(tasks, n, onDone) {
    let i = 0, done = 0;
    const worker = async () => {
      while (i < tasks.length) { const t = tasks[i++]; try { await t(); } catch (e) { console.warn(e); } done++; onDone && onDone(done, tasks.length); }
    };
    await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, worker));
  }

  // ---------- STAC-haku ----------
  async function stacSearch(f) {
    const ring = f.coords.map(c => [c[1], c[0]]); ring.push(ring[0]);
    const base = {
      collections: [S.collection], intersects: { type: 'Polygon', coordinates: [ring] },
      datetime: `${S.start}T00:00:00Z/${S.end}T23:59:59Z`, limit: 100,
      query: { 'eo:cloud_cover': { lte: Number(S.sceneCloud) } }
    };
    const run = async (body) => {
      let url = STAC + '/search', method = 'POST', req = body, items = [], guard = 0;
      while (url && guard++ < 20) {
        const r = await fetch(url, method === 'POST'
          ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req) } : {});
        if (!r.ok) throw new Error('STAC-haku epäonnistui (' + r.status + ')');
        const j = await r.json();
        items.push(...(j.features || []));
        const nx = (j.links || []).find(l => l.rel === 'next');
        if (!nx || !(j.features || []).length) break;
        url = nx.href; method = (nx.method || 'GET').toUpperCase();
        if (nx.body) req = nx.merge ? Object.assign({}, req, nx.body) : nx.body;
      }
      return items;
    };
    try { return await run(Object.assign({ sortby: [{ field: 'properties.datetime', direction: 'desc' }] }, base)); }
    catch (e) { return await run(base); }
  }

  function fieldBBox(f) {
    const lats = f.coords.map(c => c[0]), lons = f.coords.map(c => c[1]);
    return [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
  }

  async function sceneCloud(f, item) {
    const key = 'g2|' + f.hash + '|' + item.id;
    if (cloudCache[key]) return cloudCache[key];
    const scl = await loadBand(f, item, 'scl');
    const st = C.cloudStats(scl);
    const r = { c: st.cloudPct === null ? null : Math.round(st.cloudPct * 10) / 10, v: Math.round(st.coverPct) };
    cloudCache[key] = r;
    return r;
  }

  // Hakee kuvat ja pilvisyydet annetuille pelloille
  async function searchFields(list) {
    if (!list.length) { buildDates(); return; }
    const token = ++RT.searchToken;
    setStatus('Haetaan kuvaluetteloa…'); setProgress(0);
    const perField = {};
    try {
      await Promise.all(list.map(async f => { perField[f.id] = await stacSearch(f); }));
    } catch (e) {
      setProgress(null); setStatus('Virhe kuvahaussa: ' + e.message + ' (tarkista verkkoyhteys)'); return;
    }
    if (token !== RT.searchToken) return;
    // Päiväkohtaiset ehdokkaat
    const tasks = [];
    const plan = {};
    list.forEach(f => {
      const bb = fieldBBox(f);
      const byDate = {};
      perField[f.id].forEach(it => {
        const d = (it.properties.datetime || '').slice(0, 10); if (!d) return;
        (byDate[d] = byDate[d] || []).push(it);
      });
      plan[f.id] = [];
      Object.entries(byDate).forEach(([d, items]) => {
        items.sort((a, b) => {
          const ca = a.bbox && a.bbox[0] <= bb[0] && a.bbox[1] <= bb[1] && a.bbox[2] >= bb[2] && a.bbox[3] >= bb[3] ? 0 : 1;
          const cb = b.bbox && b.bbox[0] <= bb[0] && b.bbox[1] <= bb[1] && b.bbox[2] >= bb[2] && b.bbox[3] >= bb[3] ? 0 : 1;
          return ca - cb || (a.properties['eo:cloud_cover'] ?? 100) - (b.properties['eo:cloud_cover'] ?? 100);
        });
        const entry = { date: d, item: null, cloudPct: null, coverPct: 0, candidates: items };
        plan[f.id].push(entry);
        tasks.push(async () => {
          for (const it of items) {
            const r = await sceneCloud(f, it);
            if (!entry.item || r.v > entry.coverPct) { entry.item = it; entry.cloudPct = r.c; entry.coverPct = r.v; }
            if (r.v >= 95) break;
          }
        });
      });
    });
    const totalDates = tasks.length;
    setStatus(`Lasketaan pilvisyys ${totalDates} kuvalle…`);
    await pool(tasks, 6, (d, n) => {
      if (token !== RT.searchToken) return;
      setProgress(d / n); setStatus(`Lasketaan pellon pilvisyys: ${d}/${n}`);
    });
    saveCloud();
    if (token !== RT.searchToken) return;
    list.forEach(f => {
      RT.scenes[f.id] = plan[f.id].filter(e => e.item).map(e => ({ date: e.date, item: e.item, cloudPct: e.cloudPct, coverPct: e.coverPct }))
        .sort((a, b) => b.date.localeCompare(a.date));
    });
    setProgress(null);
    buildDates();
  }

  function isClear(sc) { return sc && sc.coverPct >= MIN_COVER && sc.cloudPct !== null && sc.cloudPct <= Number(S.fieldCloud); }
  function sceneFor(f, date) { return (RT.scenes[f.id] || []).find(s => s.date === date) || null; }

  function selField() { return fields.find(f => f.id === RT.sel) || null; }
  const clearScenes = f => (RT.scenes[f.id] || []).filter(isClear); // uusin ensin
  /* Pellolla näytettävä päivä: valittu päivä, jos se on pellolle pilvetön, muuten
     viimeisin pilvetön päivä ennen sitä. Näin jokainen pelto näyttää aina tuoreimman
     käyttökelpoisen kuvan, ja päivä näkyy pellon kohdalla kartalla. */
  function effDate(f, date) {
    if (!date) return null;
    const sc = clearScenes(f).find(s => s.date <= date);
    return sc ? sc.date : null;
  }
  // Päivävalikon sisältö: valitun pellon pilvettömät päivät, muuten kaikkien peltojen pilvettömät päivät
  function menuDates() {
    const sf = selField();
    if (sf) return clearScenes(sf).map(s => ({ date: s.date, cloud: s.cloudPct }));
    return RT.dates.map(d => ({ date: d.date }));
  }

  function buildDates() {
    const set = new Set();
    fields.forEach(f => clearScenes(f).forEach(sc => set.add(sc.date)));
    RT.dates = [...set].sort((a, b) => b.localeCompare(a)).map(date => ({ date }));
    if (RT.sel && !selField()) RT.sel = null;
    if (!RT.dates.length) {
      fillDateMenus();
      RT.date = ''; clearView();
      if (fields.length) setStatus(`Ei pilvettömiä kuvia välillä ${fmtDate(S.start)}–${fmtDate(S.end)} (raja ${S.fieldCloud} %). Pidennä aikaväliä tai nosta pilvisyysrajaa asetuksista.`);
      return;
    }
    if (!RT.dates.some(d => d.date === RT.date)) RT.date = RT.dates[0].date; // oletuksena viimeisin
    if (!RT.dates.some(d => d.date === RT.cmpDate) || RT.cmpDate === RT.date) RT.cmpDate = (RT.dates[1] || RT.dates[0]).date;
    fillDateMenus();
    refreshView();
  }

  /* Täyttää päivävalikot. Valitulla pellolla valikko näyttää pellon oman päivän
     (sen, jolta pellon kuva on), mutta ei muuta muiden peltojen näkymää ennen kuin
     käyttäjä valitsee päivän itse. */
  function fillDateMenus() {
    const sf = selField();
    const list = menuDates();
    const lbl = d => fmtDate(d.date) + (d.cloud !== undefined && d.cloud !== null ? ` · pilvi ${Math.round(d.cloud)} %` : '');
    [selDate, selCmpDate].forEach((sel, k) => {
      const cur = k === 0 ? RT.date : RT.cmpDate;
      sel.innerHTML = '';
      if (!list.length) { sel.add(new Option(sf ? 'Ei pilvettömiä päiviä tälle pellolle' : 'Ei pilvettömiä päiviä', '')); return; }
      list.forEach(d => sel.add(new Option(lbl(d), d.date)));
      const want = sf ? effDate(sf, cur) : cur;
      if (want && list.some(d => d.date === want)) sel.value = want;
      else {
        const ph = new Option(`– valitse (${cur ? 'ei pilvetöntä ≤ ' + fmtDate(cur) : 'ei päivää'}) –`, '');
        ph.disabled = true; sel.insertBefore(ph, sel.firstChild); sel.value = '';
      }
    });
    $('selInfo').style.display = sf ? '' : 'none';
    if (sf) $('selName').textContent = `${sf.name}: ${list.length} pilvetöntä päivää`;
    updateSummary();
  }

  // Pellon valinta kartalta (null = poista valinta)
  function selectField(f, latlng) {
    const prev = selField();
    RT.sel = f ? f.id : null;
    if (prev && prev.layer) prev.layer.setStyle(fieldStyle(prev));
    if (f && f.layer) { f.layer.setStyle(fieldStyle(f)); f.layer.bringToFront(); (f.holeLayers || []).forEach(l => l.bringToFront()); }
    if (!f) map.closePopup();
    fillDateMenus();
    if (f) openFieldPopup(f, latlng);
  }
  map.on('click', () => { if (!draw && RT.sel) selectField(null); });

  // ---------- Indeksien lataus ja näyttö ----------
  async function computeFor(f, date) {
    if (!date) return { state: 'none' };
    const sc = sceneFor(f, date);
    if (!sc) return { state: 'none' };
    if (!isClear(sc)) return { state: 'cloudy', cloud: sc.cloudPct, cover: sc.coverPct };
    const def = C.INDICES[S.index];
        const scl = await loadBand(f, sc.item, 'scl');
        const bands = {};
        await Promise.all(def.bands.map(async b => { bands[b] = await loadBand(f, sc.item, b); }));
        const bad = new Uint8Array(f.grid.n);
        for (let k = 0; k < bad.length; k++) bad[k] = C.SCL_BAD.has(scl[k]) ? 1 : 0;
        if (def.image) {
          // RGB / vääräväri: kaistat sellaisenaan, ei tilastoja
          return { state: 'ok', date, image: true, rgb: def.bands.map(b => bands[b]), bad: S.mask ? bad : null, stats: null, cloud: sc.cloudPct, item: sc.item };
        }
    const mask = S.mask ? Uint8Array.from(bad, b => b ? 0 : 1) : null;
    const values = C.computeIndex(S.index, bands, mask);
    return { state: 'ok', date, values, bad: S.mask ? bad : null, stats: C.stats(values, f.grid.inner), cloud: sc.cloudPct, item: sc.item };
  }

  function clearView() {
    overlayGroup.clearLayers(); RT.results = {};
    fields.forEach(f => f.layer && f.layer.setTooltipContent(esc(f.name)));
    $('legend').style.display = 'none';
  }

  async function refreshView() {
    const token = ++RT.viewToken;
    if (!RT.date || !fields.length) { clearView(); return; }
    const cmp = !isImage() && RT.compare && RT.cmpDate && RT.cmpDate !== RT.date;
        setStatus(`Ladataan ${S.index} ${fmtDate(RT.date)}${cmp ? ' ja ' + fmtDate(RT.cmpDate) : ''}…`);
    setProgress(0);
    const res = {};
    await pool(fields.map(f => async () => {
      try {
        const a = await computeFor(f, effDate(f, RT.date));
        const r = { a };
        if (cmp) {
          const db = effDate(f, RT.cmpDate);
          r.b = db && db === a.date ? { state: 'same' } : await computeFor(f, db);
          if (a.state === 'ok' && r.b.state === 'ok') {
            const d = new Float32Array(a.values.length);
            for (let k = 0; k < d.length; k++) d[k] = a.values[k] - r.b.values[k];
            r.diff = d; r.diffStats = C.stats(d, f.grid.inner);
            if (a.bad || r.b.bad) { r.diffBad = new Uint8Array(d.length); for (let k = 0; k < d.length; k++) r.diffBad[k] = (a.bad && a.bad[k]) || (r.b.bad && r.b.bad[k]) ? 1 : 0; }
          }
        }
        res[f.id] = r;
      } catch (e) { console.error(e); res[f.id] = { a: { state: 'error', msg: e.message } }; }
    }), 3, (d, n) => { if (token === RT.viewToken) setProgress(d / n); });
    if (token !== RT.viewToken) return;
    setProgress(null);
    RT.results = res;
    RT.resultCmp = cmp;
    renderAll();
  }

  function rangesFor() {
    const def = C.INDICES[S.index], cmp = RT.resultCmp;
    const out = {};
    const okFields = fields.filter(f => { const r = RT.results[f.id]; return r && (cmp ? r.diffStats : r.a.stats); });
    if (S.scale === 'fixed') {
      const rg = cmp ? [-def.diff, def.diff] : def.range;
      okFields.forEach(f => out[f.id] = rg); out._global = rg;
    } else if (S.scale === 'common') {
      let lo = Infinity, hi = -Infinity;
      okFields.forEach(f => { const st = cmp ? RT.results[f.id].diffStats : RT.results[f.id].a.stats; lo = Math.min(lo, st.p2); hi = Math.max(hi, st.p98); });
      let rg;
      if (!okFields.length) rg = def.range;
      else if (cmp) { const m = Math.max(Math.abs(lo), Math.abs(hi), 0.01); rg = [-m, m]; }
      else { if (hi - lo < 0.02) { const c = (hi + lo) / 2; lo = c - 0.01; hi = c + 0.01; } rg = [lo, hi]; }
      okFields.forEach(f => out[f.id] = rg); out._global = rg;
    } else {
      okFields.forEach(f => {
        const st = cmp ? RT.results[f.id].diffStats : RT.results[f.id].a.stats;
        let lo = st.p2, hi = st.p98;
        if (cmp) { const m = Math.max(Math.abs(lo), Math.abs(hi), 0.01); lo = -m; hi = m; }
        else if (hi - lo < 0.02) { const c = (hi + lo) / 2; lo = c - 0.01; hi = c + 0.01; }
        out[f.id] = [lo, hi];
      });
      out._global = null;
    }
    return out;
  }

  const shortDate = d => { const [y, m, dd] = d.split('-'); return `${+dd}.${+m}.`; };
  function renderAll() {
      overlayGroup.clearLayers();
      if (!RT.date) return;
      if (isImage()) { renderImages(); return; }
    const def = C.INDICES[S.index], cmp = RT.resultCmp;
    const ranges = rangesFor();
    const cmap = cmp ? 'diff' : def.cmap;
    let shown = 0, none = 0, errors = 0;
    const usedA = new Set(), usedB = new Set();
    fields.forEach(f => {
      const r = RT.results[f.id];
      if (!r) { f.layer.setTooltipContent(esc(f.name)); return; }
      let label;
      if (r.a.state !== 'ok') {
        if (r.a.state === 'error') { errors++; label = 'latausvirhe'; }
        else { none++; label = `ei pilvetöntä kuvaa ≤ ${fmtDate(RT.date)}`; }
      } else if (cmp && !r.diffStats) {
        label = `${S.index} ${fmt(r.a.stats ? r.a.stats.mean : NaN)} · ${fmtDate(r.a.date)}<br>` +
          (r.b && r.b.state === 'same' ? 'ei aiempaa vertailukuvaa' : 'ei vertailukuvaa');
        none++;
      } else {
        const vals = cmp ? r.diff : r.a.values, st = cmp ? r.diffStats : r.a.stats;
        const bad = cmp ? r.diffBad : r.a.bad;
        if (st) {
          const img = C.renderField(f.grid, vals, bad, ranges[f.id], cmap);
          const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height;
          cv.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
          L.imageOverlay(cv.toDataURL(), img.bounds, { opacity: Number(S.opacity), pane: 'indexPane', interactive: false }).addTo(overlayGroup);
          shown++;
          usedA.add(r.a.date); if (cmp) usedB.add(r.b.date);
          label = cmp
            ? `Δ${S.index} ${fmtSigned(st.mean)} · ${shortDate(r.a.date)}–${fmtDate(r.b.date)}`
            : `${S.index} ${fmt(st.mean)} · ${fmtDate(r.a.date)}`;
        } else { label = 'ei kelvollisia pikseleitä'; }
      }
      f.layer.setTooltipContent(`<b>${esc(f.name)}</b><br>${label}`);
    });
    RT.usedA = usedA; RT.usedB = usedB;
    renderLegend(ranges._global, cmap, cmp);
    const sameDay = usedA.size <= 1 && [...usedA][0] === RT.date;
    let msg = `${shown}/${fields.length} peltoa näytetty`;
    msg += sameDay ? ` (${fmtDate(RT.date)}${cmp ? ' vs. ' + fmtDate(RT.cmpDate) : ''})` : ` – kukin pelto viimeisimmällä pilvettömällä kuvalla ≤ ${fmtDate(RT.date)}`;
    if (none) msg += ` · ${none} ilman kuvaa`;
    if (errors) msg += ` · ${errors} virhettä`;
    setStatus(msg + '. Napauta peltoa nähdäksesi sen päivät ja tiedot.');
  }

  // RGB- ja väärävärikuvien piirto
  function renderImages() {
    const def = C.INDICES[S.index];
    let shown = 0, none = 0, errors = 0;
    const used = new Set();
    fields.forEach(f => {
      const r = RT.results[f.id];
      if (!r) { f.layer.setTooltipContent(esc(f.name)); return; }
      let label;
      if (r.a.state === 'ok' && r.a.image) {
        const [R, G, B] = r.a.rgb;
        const img = C.renderRGB(f.grid, R, G, B, r.a.bad, def.max, curGain());
        const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height;
        cv.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
        L.imageOverlay(cv.toDataURL(), img.bounds, { opacity: Number(S.opacity), pane: 'indexPane', interactive: false }).addTo(overlayGroup);
        shown++; used.add(r.a.date);
        label = `${S.index === 'RGB' ? 'RGB' : 'Vääräväri'} · ${fmtDate(r.a.date)}`;
      } else if (r.a.state === 'error') { errors++; label = 'latausvirhe'; }
      else { none++; label = `ei pilvetöntä kuvaa ≤ ${fmtDate(RT.date)}`; }
      f.layer.setTooltipContent(`<b>${esc(f.name)}</b><br>${label}`);
    });
    RT.usedA = used; RT.usedB = new Set();
    const lg = $('legend');
    const d1 = used.size === 1 ? ` ${fmtDate([...used][0])}` : ' (päivä pellon kohdalla)';
    const info = S.index === 'RGB'
      ? 'Luonnolliset värit (10 m). Säädä kirkkautta paneelista.'
      : 'Kirkkaanpunainen = elinvoimainen kasvusto, tummanpunainen = heikompi, sinertävä/harmaa = paljas maa, tumma = vesi.';
    lg.innerHTML = `<div><b>${esc(def.name.split(' – ')[0])}${d1}</b></div><div class="hint" style="margin:2px 0 0">${info}</div>
      ${S.mask ? '<div class="hint" style="margin:2px 0 0">Harmaa raidoitus = pilvi, varjo tai lumi</div>' : ''}`;
    lg.style.display = 'block';
    placeLegend();
    let msg = `${shown}/${fields.length} peltoa näytetty`;
    if (none) msg += ` · ${none} ilman kuvaa`;
    if (errors) msg += ` · ${errors} virhettä`;
    setStatus(msg + '.');
  }

  function renderLegend(range, cmap, cmp) {
    const lg = $('legend');
    const one = s => s && s.size === 1 ? [...s][0] : null;
    const da = one(RT.usedA), dbb = one(RT.usedB);
    const title = cmp
      ? `Muutos Δ${S.index}` + (da && dbb ? ` (${fmtDate(da)} − ${fmtDate(dbb)})` : ' (päivät pellon kohdalla)')
      : `${S.index}` + (da ? ` ${fmtDate(da)}` : ' (päivä pellon kohdalla)');
    let lo, hi;
    if (range) { lo = cmp ? fmtSigned(range[0]) : fmt(range[0]); hi = cmp ? fmtSigned(range[1]) : fmt(range[1]); }
    else { lo = cmp ? 'lasku' : 'matala'; hi = cmp ? 'nousu' : 'korkea'; }
    lg.innerHTML = `<div><b>${esc(title)}</b></div><div class="bar" style="background:${C.cssGradient(cmap)}"></div>
      <div class="lbl"><span>${lo}</span>${cmp ? '<span>0</span>' : ''}<span>${hi}</span></div>
      ${range ? '' : '<div class="hint" style="margin:2px 0 0">Peltokohtainen skaala: värit = pellon oma vaihteluväli (2–98 %).</div>'}
      ${S.mask ? '<div class="hint" style="margin:2px 0 0">Harmaa raidoitus = pilvi, varjo tai lumi</div>' : ''}`;
    lg.style.display = 'block';
    placeLegend();
  }

  // ---------- Peltojen tiedot (ponnahdusikkuna) ----------
  /* Pellon ponnahdusikkuna: pinta-ala, indeksin keskiarvo ja vaihteluväli (2–98 %).
     Vertailutilassa keskiarvo ja vaihteluväli ovat muutoksen arvoja. Päivä näkyy pellon
     karttatekstissä, joten sitä ei toisteta tässä. */
  function openFieldPopup(f, latlng) {
    const r = RT.results[f.id], cmp = RT.resultCmp;
    let rows = `<tr><td>Pinta-ala</td><td>${fmt(f.grid.areaHa, 2)} ha</td></tr>`;
    if (r && cmp && r.diffStats) {
      rows += `<tr><td>Δ${S.index} keskiarvo</td><td><b>${fmtSigned(r.diffStats.mean)}</b></td></tr>
        <tr><td>Vaihteluväli</td><td>${fmtSigned(r.diffStats.p2)} … ${fmtSigned(r.diffStats.p98)}</td></tr>`;
    } else if (r && r.a.state === 'ok' && r.a.stats && !r.a.image) {
          rows += `<tr><td>${S.index} keskiarvo</td><td><b>${fmt(r.a.stats.mean)}</b></td></tr>
        <tr><td>Vaihteluväli</td><td>${fmt(r.a.stats.p2)} … ${fmt(r.a.stats.p98)}</td></tr>`;
    }
    const html = `<div class="pop"><b>${esc(f.name)}</b><table>${rows}</table></div>`;
    L.popup({ maxWidth: 260, autoPan: true }).setLatLng(latlng || f.layer.getBounds().getCenter()).setContent(html).openOn(map);
  }

  // Saarekkeiden muutos: ruudukko uusiksi, näkymä päivitetään (ei uutta kuvahakua)
  function holesChanged(f) {
    prepField(f); updateFieldLayer(f); saveFields(); renderFieldList(); refreshView();
  }

  function fieldAction(f, act) {
    if (act === 'edit') startDraw(f);
    else if (act === 'island') startDraw(f, { mode: 'hole' });
    else if (act === 'rename') {
      const n = prompt('Pellon nimi', f.name);
      if (n && n.trim()) { f.name = n.trim(); saveFields(); renderAll(); if (!RT.date) f.layer.setTooltipContent(esc(f.name)); renderFieldList(); fillDateMenus(); }
    } else if (act === 'delete') {
      if (!confirm(`Poistetaanko pelto "${f.name}"?`)) return;
      fieldGroup.removeLayer(f.layer);
      (f.holeLayers || []).forEach(l => fieldGroup.removeLayer(l));
      fields = fields.filter(x => x !== f);
      if (RT.sel === f.id) RT.sel = null;
      delete RT.scenes[f.id]; delete RT.results[f.id];
      saveFields(); renderFieldList(); buildDates();
    } else if (act === 'zoom') {
      map.fitBounds(f.layer.getBounds(), { padding: [40, 40], maxZoom: 17 });
    }
  }

  // ---------- Piirto ja muokkaus ----------
  let draw = null;
  const vtxIcon = (cls) => L.divIcon({ className: 'vtx' + (cls ? ' ' + cls : ''), iconSize: null });
  const midIcon = L.divIcon({ className: 'mid', iconSize: null });

  /* startDraw(null)                        uusi pelto
     startDraw(f)                           pellon rajan muokkaus
     startDraw(f, {mode:'hole'})            uusi saareke pellolle f
     startDraw(f, {mode:'hole', holeIdx:i}) saarekkeen i muokkaus */
  function startDraw(target, opts) {
    if (draw) stopDraw();
    map.closePopup();
    const mode = (opts && opts.mode) || 'field';
    const holeIdx = opts && Number.isInteger(opts.holeIdx) ? opts.holeIdx : -1;
    const editing = mode === 'field' ? !!target : holeIdx >= 0;
    const src = !editing ? [] : mode === 'field' ? target.coords : target.holes[holeIdx];
    draw = { pts: src.map(c => L.latLng(c[0], c[1])), mode, target: target || null, holeIdx, editing, sel: -1, group: L.layerGroup().addTo(map) };
    if (target) {
      if (mode === 'field') target.layer.setStyle({ opacity: 0.3 });
      else if (holeIdx >= 0 && target.holeLayers[holeIdx]) target.holeLayers[holeIdx].setStyle({ opacity: 0.2, fillOpacity: 0 });
    }
    const what = mode === 'hole' ? 'saarekkeen' : 'pellon';
    $('drawMsg').textContent = editing
      ? `Raahaa ${what} kulmapisteitä. Uusi piste: raahaa sivun keskellä olevaa katkoviivaympyrää. Poista piste: napauta sitä ja paina Poista valittu piste.`
      : mode === 'hole'
        ? `Saareke pellolle "${target.name}": napauta kulmapisteet pellon sisälle (esim. kivikko, lato, märkä painanne). Napauta ensimmäistä pistettä tai paina Valmis.`
        : 'Napauta kartalle pellon kulmapisteet. Pisteitä voi raahata. Napauta ensimmäistä pistettä tai paina Valmis.';
    $('drawbar').style.display = 'block';
    $('drawUndo').style.display = editing ? 'none' : '';
    map.doubleClickZoom.disable();
    map.on('click', onDrawClick);
    redrawDraw();
  }
  function stopDraw() {
    if (!draw) return;
    map.off('click', onDrawClick);
    map.removeLayer(draw.group);
    if (draw.target) {
      draw.target.layer.setStyle(fieldStyle(draw.target));
      (draw.target.holeLayers || []).forEach(l => l.setStyle(holeStyle()));
    }
    draw = null;
    $('drawbar').style.display = 'none';
    map.doubleClickZoom.enable();
  }
  function onDrawClick(e) {
    if (!draw || draw.editing) return;
    draw.pts.push(e.latlng); draw.sel = -1; redrawDraw();
  }
  function redrawDraw() {
    const g = draw.group; g.clearLayers();
    const pts = draw.pts;
    const closed = draw.editing || pts.length >= 3;
    draw.shape = (closed && pts.length >= 3)
      ? L.polygon(pts, { color: '#e0661b', weight: 3, dashArray: draw.editing ? null : '6 6', fillOpacity: 0.15, interactive: false })
      : L.polyline(pts, { color: '#e0661b', weight: 3, dashArray: '6 6', interactive: false });
    draw.shape.addTo(g);
    pts.forEach((p, i) => {
      const m = L.marker(p, { icon: vtxIcon((i === 0 && !draw.editing ? 'first' : '') + (i === draw.sel ? ' sel' : '')), draggable: true, autoPan: true }).addTo(g);
      m.on('drag', ev => { pts[i] = ev.target.getLatLng(); draw.shape.setLatLngs(pts); });
      m.on('dragend', () => redrawDraw());
      m.on('click', () => {
        if (i === 0 && !draw.editing && pts.length >= 3) { finishDraw(); return; }
        draw.sel = draw.sel === i ? -1 : i; redrawDraw();
      });
    });
    if (closed && pts.length >= 3) {
      pts.forEach((p, i) => {
        const q = pts[(i + 1) % pts.length];
        const mid = L.latLng((p.lat + q.lat) / 2, (p.lng + q.lng) / 2);
        const mm = L.marker(mid, { icon: midIcon, draggable: true }).addTo(g);
        let inserted = false;
        mm.on('dragstart', () => { pts.splice(i + 1, 0, mm.getLatLng()); inserted = true; });
        mm.on('drag', ev => { if (inserted) { pts[i + 1] = ev.target.getLatLng(); draw.shape.setLatLngs(pts); } });
        mm.on('dragend', () => redrawDraw());
        mm.on('click', () => { pts.splice(i + 1, 0, mid); redrawDraw(); });
      });
    }
    $('drawDelVtx').disabled = draw.sel < 0 || pts.length <= 3;
    $('drawDone').disabled = pts.length < 3;
  }
  function finishDraw() {
    if (!draw || draw.pts.length < 3) return;
    const coords = draw.pts.map(p => [+p.lat.toFixed(7), +p.lng.toFixed(7)]);
    const { mode, target, holeIdx, editing } = draw;
    if (mode === 'hole') {
      // Saarekkeen pisteiden on oltava pellon sisällä
      const g = target.grid;
      const outside = coords.filter(c => { const p = C.ll2utm(c[0], c[1], g.zone, g.south); return !C.pointInRing(p[0], p[1], g.polyX, g.polyY); }).length;
      if (outside) { alert(`${outside} saarekkeen pisteistä on pellon rajan ulkopuolella. Siirrä pisteet pellon sisälle.`); return; }
      stopDraw();
      if (editing) target.holes[holeIdx] = coords; else target.holes.push(coords);
      holesChanged(target);
      return;
    }
    stopDraw();
    if (editing) {
      target.coords = coords; prepField(target); updateFieldLayer(target);
      delete RT.scenes[target.id]; saveFields(); renderFieldList(); searchFields([target]);
    } else {
      const name = (prompt('Pellon nimi', 'Pelto ' + (fields.length + 1)) || '').trim() || ('Pelto ' + (fields.length + 1));
      const f = prepField({ id: 'f' + Date.now().toString(36), name, coords, holes: [] });
      fields.push(f); addFieldLayer(f); saveFields(); renderFieldList();
      searchFields([f]);
    }
  }
  $('btnDraw').addEventListener('click', () => startDraw(null));
  $('drawUndo').addEventListener('click', () => { if (draw && !draw.editing) { draw.pts.pop(); draw.sel = -1; redrawDraw(); } });
  $('drawDelVtx').addEventListener('click', () => { if (draw && draw.sel >= 0 && draw.pts.length > 3) { draw.pts.splice(draw.sel, 1); draw.sel = -1; redrawDraw(); } });
  $('drawDone').addEventListener('click', finishDraw);
  $('drawCancel').addEventListener('click', stopDraw);

  // ---------- Peltolista, vienti ja tuonti ----------
  function renderFieldList() {
    const ul = $('fieldList');
    if (!fields.length) { ul.innerHTML = '<li>Ei peltoja. Piirrä pelto kartalle tai tuo Shapefile.</li>'; return; }
    ul.innerHTML = fields.map(f => {
      const r = RT.results[f.id];
      const v = r && r.a.stats ? ` · ${S.index} ${fmt(r.a.stats.mean)}` : '';
      const isl = f.holes && f.holes.length ? ` · ${f.holes.length} saareke${f.holes.length > 1 ? 'tta' : ''}` : '';
      return `<li data-id="${esc(f.id)}"><b>${esc(f.name)}</b> <span class="hint">${fmt(f.grid.areaHa, 2)} ha${isl}${v}</span>
        <div class="acts"><button class="btn" type="button" data-act="zoom">🔍 Näytä</button><button class="btn" type="button" data-act="edit">✏️ Muokkaa</button>
        <button class="btn" type="button" data-act="island">🏝 Lisää saareke</button>
        <button class="btn" type="button" data-act="rename">Nimeä</button><button class="btn danger" type="button" data-act="delete">Poista</button></div>
        ${(f.holes || []).map((h, i) => `<div class="isl">🏝 Saareke ${i + 1} · ${fmt(C.buildGrid(h).areaHa, 2)} ha
          <button class="btn" type="button" data-act="hedit" data-h="${i}">Muokkaa</button><button class="btn" type="button" data-act="hdel" data-h="${i}">Poista</button></div>`).join('')}</li>`;
    }).join('');
  }
  $('fieldList').addEventListener('click', e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const f = fields.find(x => x.id === b.closest('li').dataset.id); if (!f) return;
    const act = b.dataset.act;
    if (act === 'hdel') {
      if (confirm('Poistetaanko saareke?')) { f.holes.splice(Number(b.dataset.h), 1); holesChanged(f); }
      return;
    }
    if (['zoom', 'edit', 'island', 'hedit'].includes(act)) $('dlgFields').close();
    if (['island', 'hedit', 'edit'].includes(act)) map.fitBounds(f.layer.getBounds(), { padding: [40, 40], maxZoom: 17 });
    if (act === 'hedit') { startDraw(f, { mode: 'hole', holeIdx: Number(b.dataset.h) }); return; }
    fieldAction(f, act);
  });
  $('btnFields').addEventListener('click', () => { renderFieldList(); $('dlgFields').showModal(); });

  $('btnExport').addEventListener('click', async () => {
    if (!fields.length) { alert('Ei vietäviä peltoja.'); return; }
    try {
      const blob = await window.PeltoShp.writeShapefile(fields, 'pellot');
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'pellot_shp.zip';
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (err) { alert('Vienti epäonnistui: ' + err.message); }
  });
  /* ---------- Shapefile-tuonti ----------
     1. Käyttäjä valitsee yhden tai useamman tiedoston (esim. pelkkä pelto.shp) tai ZIP-paketin.
     2. Jos samannimisiä osia (.dbf nimille, .prj koordinaatistolle) puuttuu, kysytään kansio:
        selain ei anna verkkosovellukselle pääsyä saman kansion muihin tiedostoihin ilman lupaa.
        Kansiosta haetaan vain valitun tiedoston nimiset osat.
     3. Ilman .dbf-tiedostoa pellot nimetään tiedoston mukaan, ilman .prj-tiedostoa
        koordinaatisto päätellään luvuista. */
  const canPickDir = typeof window.showDirectoryPicker === 'function' || ('webkitdirectory' in document.createElement('input'));
  let importSets = null;

  function describeMissing(miss) {
    const names = { shp: '.shp (rajat)', dbf: '.dbf (nimet)', prj: '.prj (koordinaatisto)' };
    return miss.map(m => `<li><b>${esc(m.label)}</b>: puuttuu ${m.missing.map(x => names[x]).join(', ')}</li>`).join('');
  }

  async function finishImport(sets) {
    const { fields: list, info } = window.PeltoShp.parseSets(sets);
    if (!list.length) { alert('Tiedostosta ei löytynyt polygoneja.'); return; }
    const t = Date.now().toString(36);
    const added = list.map((g, i) => prepField({ id: 'f' + t + '_' + i, name: g.name, coords: g.coords, holes: g.holes || [] }));
    added.forEach(f => { fields.push(f); addFieldLayer(f); });
    saveFields(); renderFieldList();
    map.fitBounds(fieldGroup.getBounds(), { padding: [30, 30], maxZoom: 16 });
    const nh = added.reduce((s, f) => s + f.holes.length, 0);
    const crs = [...new Set(info.map(x => x.crs))].join(', ');
    setStatus(`Tuotiin ${added.length} peltoa` + (nh ? ` ja ${nh} saareketta` : '') + ` (koordinaatisto: ${crs}).`);
    searchFields(added);
  }

  async function startImport(files) {
    try {
      const sets = await window.PeltoShp.collectFiles(files);
      if (!Object.keys(sets).length) {
        alert('Valituissa tiedostoissa ei ollut Shapefile-tiedostoja (.shp, .dbf, .prj, .shx) eikä niitä sisältävää ZIP-pakettia.');
        return;
      }
      const miss = window.PeltoShp.missingParts(sets);
      if (!miss.length) { await finishImport(sets); return; }
      // kysytään kansiota
      importSets = sets;
      const required = miss.some(m => m.required);
      $('folderList').innerHTML = describeMissing(miss);
      $('btnFolderPick').style.display = canPickDir ? '' : 'none';
      $('btnFolderSkip').style.display = required && !Object.values(sets).some(s => s.shp !== undefined) ? 'none' : '';
      $('folderNoDir').style.display = canPickDir ? 'none' : '';
      $('folderMsg').textContent = '';
      $('dlgFolder').showModal();
    } catch (err) { alert('Tuonti epäonnistui: ' + err.message); }
  }

  async function addFromDirectory(files) {
    // vain tarvittavat tiedostot: samannimiset osat
    const want = new Set(Object.keys(importSets));
    const picked = Array.from(files).filter(f => {
      const s = window.PeltoShp.splitName(f.webkitRelativePath || f.name);
      return s && want.has(s.base);
    });
    await window.PeltoShp.collectFiles(picked, importSets);
  }

  async function readDirHandle(dir, depth) {
    const want = new Set(Object.keys(importSets));
    const out = [];
    for await (const entry of dir.values()) {
      if (entry.kind === 'file') {
        const s = window.PeltoShp.splitName(entry.name);
        if (s && want.has(s.base)) out.push(await entry.getFile());
      } else if (entry.kind === 'directory' && depth < 2) {
        out.push(...await readDirHandle(entry, depth + 1));
      }
    }
    return out;
  }

  async function afterFolder() {
    const miss = window.PeltoShp.missingParts(importSets);
    if (miss.some(m => m.required) && !Object.values(importSets).some(s => s.shp !== undefined)) {
      $('folderList').innerHTML = describeMissing(miss);
      $('folderMsg').textContent = 'Kansiosta ei löytynyt .shp-tiedostoa samalla nimellä. Valitse kansio, jossa tiedostot ovat.';
      return;
    }
    $('dlgFolder').close();
    const sets = importSets; importSets = null;
    try { await finishImport(sets); } catch (err) { alert('Tuonti epäonnistui: ' + err.message); }
  }

  $('fileImport').addEventListener('change', e => {
    const files = Array.from(e.target.files || []); e.target.value = '';
    if (files.length) startImport(files);
  });
  $('btnFolderPick').addEventListener('click', async () => {
    if (typeof window.showDirectoryPicker === 'function') {
      try {
        const dir = await window.showDirectoryPicker({ mode: 'read' });
        $('folderMsg').textContent = 'Haetaan tiedostoja…';
        await window.PeltoShp.collectFiles(await readDirHandle(dir, 0), importSets);
        await afterFolder();
      } catch (err) {
        if (err && err.name === 'AbortError') return; // käyttäjä perui
        $('folderMsg').textContent = 'Kansion lukeminen epäonnistui: ' + err.message;
      }
    } else {
      $('dirImport').click();
    }
  });
  $('dirImport').addEventListener('change', async e => {
    const files = Array.from(e.target.files || []); e.target.value = '';
    if (!files.length) return;
    try { await addFromDirectory(files); await afterFolder(); }
    catch (err) { $('folderMsg').textContent = 'Kansion lukeminen epäonnistui: ' + err.message; }
  });
  $('btnFolderSkip').addEventListener('click', async () => {
    $('dlgFolder').close();
    const sets = importSets; importSets = null;
    try { await finishImport(sets); } catch (err) { alert('Tuonti epäonnistui: ' + err.message); }
  });
  $('btnFolderCancel').addEventListener('click', () => { importSets = null; $('dlgFolder').close(); });


  // ---------- Asetukset ----------
  function fillSettings() {
    $('setStart').value = fmtDate(S.start); $('setEnd').value = fmtDate(S.end);
    $('setFieldCloud').value = S.fieldCloud; $('setSceneCloud').value = S.sceneCloud;
    $('setEndToday').checked = !!S.endToday;
    $('setMask').checked = !!S.mask; $('setOpacity').value = S.opacity; $('setCollection').value = S.collection;
    $('setMsg').textContent = '';
  }
  $('btnSettings').addEventListener('click', () => { fillSettings(); $('dlgSettings').showModal(); });
  // Kalenteripainike: avaa selaimen oman kalenterin, tulos kirjoitetaan suomalaisessa muodossa
  document.querySelectorAll('[data-pick]').forEach(btn => {
    const txt = $(btn.dataset.pick), cal = $(btn.dataset.pick + 'Cal');
    btn.addEventListener('click', () => {
      cal.value = parseFi(txt.value) || '';
      try { cal.showPicker(); } catch (e) { cal.focus(); cal.click(); }
    });
    cal.addEventListener('change', () => { if (cal.value) txt.value = fmtDate(cal.value); });
  });
  $('setOpacity').addEventListener('input', e => {
    S.opacity = Number(e.target.value); saveSettings();
    overlayGroup.eachLayer(l => l.setOpacity && l.setOpacity(S.opacity));
  });
  $('setApply').addEventListener('click', () => {
    const clamp = (v, a, b, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
    const st = parseFi($('setStart').value), en = parseFi($('setEnd').value);
    if (!st || !en) { $('setMsg').textContent = 'Tarkista päivämäärät – muoto pp.kk.vvvv, esim. 15.5.2026.'; return; }
    const n = {
      start: st, end: en,
      fieldCloud: clamp($('setFieldCloud').value, 0, 100, 10), sceneCloud: clamp($('setSceneCloud').value, 0, 100, 90),
      mask: $('setMask').checked, collection: $('setCollection').value, endToday: $('setEndToday').checked
    };
    if (n.start > n.end) { $('setMsg').textContent = 'Alkupäivä on loppupäivän jälkeen – korjaa päivämäärät.'; return; }
    const needSearch = n.start !== S.start || n.end !== S.end || n.sceneCloud !== S.sceneCloud || n.collection !== S.collection;
    const needDates = n.fieldCloud !== S.fieldCloud;
    const needView = n.mask !== S.mask;
    Object.assign(S, n); saveSettings();
    fillSettings();
    $('setMsg').textContent = 'Asetukset tallennettu.' + (needSearch ? ' Kuvat haetaan uudelleen.' : '');
    if (needSearch) { RT.scenes = {}; bandCache.clear(); searchFields(fields.slice()); }
    else if (needDates) buildDates();
    else if (needView) refreshView();
  });
  $('setClearCache').addEventListener('click', () => {
    cloudCache = {}; saveCloud(); bandCache.clear(); imgCache.clear();
    $('setMsg').textContent = 'Välimuisti tyhjennetty. Kuvat haetaan uudelleen.';
    RT.scenes = {}; autoRefresh();
  });
  // Ohjeet (?-painike asetuksissa). Avautuu asetusten päälle; sulkeminen palaa asetuksiin.
  $('btnHelp').addEventListener('click', () => { $('dlgHelp').showModal(); $('dlgHelp').querySelector('.dbody').scrollTop = 0; });
  $('dlgHelp').querySelectorAll('[data-goto]').forEach(b => b.addEventListener('click', () => {
    const t = $(b.dataset.goto); if (t) t.closest('.card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  document.querySelectorAll('dialog [data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));

  // ---------- Muut painikkeet ----------
  // Liukuva aikaväli: siirretään loppupäivä tähän päivään ja säilytetään välin pituus
  function slideWindow() {
    if (!S.endToday) return;
    const t = isoDay(new Date());
    if (S.end >= t) return;
    const span = Math.round((new Date(S.end) - new Date(S.start)) / 864e5);
    S.end = t; S.start = isoDay(new Date(Date.now() - span * 864e5)); saveSettings();
  }
  /* Kuvat haetaan automaattisesti: käynnistyksessä, pellon lisäyksessä/muokkauksessa,
     asetusten muutoksessa ja kun sovellus palaa näkyviin yli 3 tunnin tauon jälkeen
     (esim. puhelimessa auki jäänyt sovellus). Erillistä Hae kuvat -painiketta ei tarvita. */
  const REFRESH_MS = 3 * 3600 * 1000;
  let lastSearch = Date.now();
  function autoRefresh() {
    if (!fields.length || draw) return;
    slideWindow(); lastSearch = Date.now();
    searchFields(fields.slice());
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastSearch > REFRESH_MS) autoRefresh();
  });
  let locLayer = null;
  $('btnLocate').addEventListener('click', () => map.locate({ setView: true, maxZoom: 16, enableHighAccuracy: true }));
  // Sijaintimerkki kuten Lämpösummassa: Leafletin sininen karttaneula
  L.Icon.Default.imagePath = 'lib/images/';
  map.on('locationfound', e => {
    if (locLayer) locLayer.setLatLng(e.latlng);
    else locLayer = L.marker(e.latlng, { title: 'Oma sijainti', keyboard: false }).addTo(map);
  });
  map.on('locationerror', e => setStatus('Sijaintia ei saatu: ' + e.message));

  // ---------- Käynnistys ----------
  if (fields.length) { slideWindow(); searchFields(fields.slice()); }
  placeLegend();

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e));
  }
})();
