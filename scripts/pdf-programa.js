/* ============================================================
   pdf-programa.js — Exportar programa de misa a PDF
   Motor: medición real + acomodado dinámico (html2canvas + jsPDF)
   ============================================================ */
(function () {
  'use strict';

  // ---------- Constantes ----------
  const PX_MM = 96 / 25.4;
  const PAPELES = {
    carta:  { w: 215.9, h: 279.4 },
    oficio: { w: 215.9, h: 330.2 }   // oficio chileno, NO legal
  };
  const MARGEN_MM = 12;
  const GUTTER_MM = 8;               // separación entre columnas
  const ESCALA = 3;                  // ~288 dpi
  const STORAGE_KEY = 'pdfConfigMisa';
  const EPS = 0.5;

  // ---------- Configuración persistente ----------
  let cfg = { modo: 'acordes', letraPt: 12, papel: 'carta', columnas: 1, notacion: 'solfeo' };
  try { Object.assign(cfg, JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')); } catch (e) {}
  const guardarCfg = () => localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));

  // ---------- Estado ----------
  let datos = [];
  let nombreMisa = 'Programa de Misa';
  let paginas = [];
  let stage = null, banco = null;
  let token = 0;
  let generando = false, cancelarGen = false;
  let libsOK = false, transpositorOK = false;

  const $id = (id) => document.getElementById(id);
  const mm = (v) => v * PX_MM;
  const pt = (v) => v * 96 / 72;
  const div = (cls) => { const d = document.createElement('div'); if (cls) d.className = cls; return d; };
  const isChordLine = (l) => /(\bDO|\bRE|\bMI|\bFA|\bSOL|\bLA|\bSI)[b#]?|\bCejillo\b|\bIntro\b|\bIntroducción\b/.test(l);

  // ---------- Estilos del PDF (escala fija, independiente del vw del sitio) ----------
  function inyectarEstilos() {
    if ($id('pdf-programa-styles')) return;
    const s = document.createElement('style');
    s.id = 'pdf-programa-styles';
    s.textContent = `
      .pdf-offscreen { position: absolute !important; left: -10000px !important; top: 0 !important; }
      .pdf-page { background:#fff; box-sizing:border-box; position:relative; overflow:hidden;
                  font-family:'Iosevka Term Web', monospace; color:#1f2328; }
      .pdf-banco { font-family:'Iosevka Term Web', monospace; color:#1f2328; }
      .pdf-header { font-family:'Montserrat',sans-serif; font-weight:700; text-align:center;
                    text-transform:uppercase; color:#004a99; margin:0; line-height:1.15; }
      .pdf-song-title { font-family:'Montserrat',sans-serif; font-weight:700; text-align:center;
                        color:#212529; margin:0; line-height:1.15; }
      .pdf-line { display:block; white-space:pre-wrap; line-height:1.18; margin:0; padding:0; }
      .pdf-line span.c { color:#0202a5; }
      .pdf-unit { margin:0; padding:0; }
      .pdf-oracion { font-family:'Montserrat',sans-serif; text-align:center; line-height:1.3; }
      .pdf-cols { display:flex; }
      .pdf-col { overflow:hidden; }
      .pdf-spacer { width:100%; }
    `;
    document.head.appendChild(s);
  }

  // ---------- Carga diferida de librerías ----------
  function cargarScript(src) {
    return new Promise((res, rej) => {
      if (document.querySelector('script[src="' + src + '"]')) return res();
      const s = document.createElement('script');
      s.src = src;
      s.onload = res;
      s.onerror = () => rej(new Error('No se pudo cargar ' + src));
      document.head.appendChild(s);
    });
  }

  async function asegurarLibs() {
    if (!libsOK) {
      await cargarScript('/scripts/html2canvas.min.js');
      await cargarScript('/scripts/jspdf.umd.min.js');
      libsOK = true;
    }
    if (!transpositorOK) {
      await cargarScript('/scripts/transpositor.js');
      transpositorOK = true;
    }
    // refreshNotation() del transpositor lee este botón: debe existir (oculto)
    if (!$id('toggleNotationButton')) {
      const b = document.createElement('button');
      b.id = 'toggleNotationButton';
      b.type = 'button';
      b.style.display = 'none';
      b.setAttribute('data-format', 'Solfeo');
      document.body.appendChild(b);
    }
  }

  function setNotacion() {
    jQuery('#toggleNotationButton').data('format', cfg.notacion === 'abc' ? 'ABC' : 'Solfeo');
  }

  async function fuentesListas() {
    try {
      await document.fonts.load('700 16px Montserrat');
      await document.fonts.load('400 16px "Iosevka Term Web"');
      await document.fonts.ready;
    } catch (e) {}
  }

  // ---------- Cargar canciones del programa (fetch único por apertura) ----------
  async function cargarDatos(programa) {
    datos = [];
    nombreMisa = (localStorage.getItem('nombreMisaActual') || '').trim() || 'Programa de Misa';
    for (const item of programa) {
      try {
        const res = await fetch(item.cancion);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
        const title = ((doc.querySelector('title') || {}).textContent || item.nombre).trim();
        const pre = doc.querySelector('pre#letra');
        const oracion = doc.querySelector('#oracion');
        datos.push({
          item, title,
          esPre: !!pre,
          contenido: pre ? pre.innerHTML : (oracion ? oracion.innerHTML : ''),
          dataKey: pre ? (pre.getAttribute('data-key') || '') : '',
          dataCapo: pre ? pre.getAttribute('data-capo') : null
        });
      } catch (err) {
        datos.push({ item, title: item.nombre, esPre: false,
          contenido: '<p>No se pudo cargar esta canción.</p>', dataKey: '', dataCapo: null });
      }
    }
  }

  // ---------- Construir una canción como título + unidades atómicas ----------
  function construirCancion(d) {
    const wrap = div('pdf-song');
    const titleEl = document.createElement('h2');
    titleEl.className = 'pdf-song-title';
    titleEl.style.fontSize = pt(cfg.letraPt + 2) + 'px';
    titleEl.textContent = d.title;

    const contEl = document.createElement('h2');
    contEl.className = 'pdf-song-title';
    contEl.style.fontSize = pt(cfg.letraPt + 2) + 'px';
    contEl.textContent = d.title + ' (continuación)';

    const body = div('pdf-song-body');
    const units = [];
    const nuevaUnidad = () => { const u = div('pdf-unit'); body.appendChild(u); units.push(u); return u; };

    if (d.esPre && cfg.modo === 'acordes') {
      const pre = document.createElement('pre');
      pre.className = 'letra';
      pre.setAttribute('data-key', d.dataKey);
      const capo = (d.item.capo !== undefined && d.item.capo !== null)
        ? d.item.capo : (parseInt(d.dataCapo, 10) || 0);
      pre.setAttribute('data-capo', capo);
      pre.innerHTML = d.contenido;
      wrap.appendChild(pre);
      banco.appendChild(wrap);

      setNotacion();
      const $pre = jQuery(pre);
      $pre.transpose();

      const objetivo = (d.item.tono || '').replace(/m$/i, '').toUpperCase();
      const original = (d.dataKey || '').replace(/m$/i, '').toUpperCase();
      if (objetivo && objetivo !== original) {
        const $link = $pre.prev('.transpose-keys').find('a').filter(function () {
          return (jQuery(this).data('original-note') || '').toUpperCase() === objetivo;
        }).first();
        if ($link.length) $link.trigger('click');
      }
      $pre.prev('.transpose-keys').remove();   // fuera los cuadrados de tonalidad

      // Cada línea es un <span>; acorde + letra viajan juntos como unidad
      const spans = Array.from(pre.children);
      const info = spans.map(sp => ({
        el: sp,
        chord: !!sp.querySelector('span.c'),
        blank: sp.textContent.trim() === ''
      }));
      let i = 0;
      while (i < info.length) {
        const u = nuevaUnidad();
        const L = info[i];
        L.el.classList.add('pdf-line');
        if (L.blank) { L.el.innerHTML = '\u00a0'; u.dataset.blank = '1'; }
        u.appendChild(L.el);
        if (L.chord && i + 1 < info.length && !info[i + 1].blank && !info[i + 1].chord) {
          info[i + 1].el.classList.add('pdf-line');
          u.appendChild(info[i + 1].el);
          i += 2;
        } else i++;
      }
      pre.remove();

    } else if (d.esPre) {
      // Modo sólo texto: mismo filtro que programa-texto.html
      banco.appendChild(wrap);
      const lineas = d.contenido.split('\n').filter(l => !isChordLine(l));
      for (const l of lineas) {
        const u = nuevaUnidad();
        const ln = div('pdf-line');
        if (l.trim() === '') { ln.innerHTML = '\u00a0'; u.dataset.blank = '1'; }
        else ln.innerHTML = l;
        u.appendChild(ln);
      }

    } else {
      // Oración / texto libre: unidades = bloques (párrafos)
      banco.appendChild(wrap);
      body.innerHTML = d.contenido;
      const hijos = Array.from(body.children);
      if (hijos.length) {
        for (const h of hijos) { const u = nuevaUnidad(); u.classList.add('pdf-oracion'); u.appendChild(h); }
      } else {
        const u = nuevaUnidad(); u.classList.add('pdf-oracion'); u.innerHTML = d.contenido;
      }
    }

    wrap.appendChild(titleEl);
    wrap.appendChild(body);
    banco.appendChild(contEl);   // queda en el banco para medir; se moverá si se usa
    return { d, titleEl, contEl, units };
  }

  // ---------- Maquetación completa: medir → acomodar → construir páginas ----------
  async function remaquetar() {
    const miToken = ++token;
    $id('pdfDescargar').disabled = true;
    estado('Maquetando…', true);
    await fuentesListas();
    if (miToken !== token) return;

    inyectarEstilos();
    let holder = $id('pdf-holder');
    if (!holder) {
      holder = div(); holder.id = 'pdf-holder'; holder.className = 'pdf-offscreen';
      document.body.appendChild(holder);
    }
    if (stage) { jQuery(stage).remove(); stage = null; }
    jQuery(holder).empty();
    paginas = [];

    const P = PAPELES[cfg.papel];
    const pageW = mm(P.w), pageH = mm(P.h), pad = mm(MARGEN_MM);
    const cols = cfg.columnas;
    const gutter = cols === 2 ? mm(GUTTER_MM) : 0;
    const colW = (pageW - 2 * pad - gutter * (cols - 1)) / cols;
    const fullH = pageH - 2 * pad;
    const fontPx = pt(cfg.letraPt);
    const SONG_GAP = fontPx * 0.9;
    const TITLE_GAP = fontPx * 0.35;
    const HEADER_GAP = fontPx * 0.6;

    banco = div('pdf-banco');
    banco.style.width = colW + 'px';
    banco.style.fontSize = fontPx + 'px';
    holder.appendChild(banco);

    // Encabezado (título de la misa) SOLO página 1: medir su altura
    let headerEl = null, headerH = 0;
    if (nombreMisa) {
      headerEl = document.createElement('h1');
      headerEl.className = 'pdf-header';
      headerEl.style.fontSize = pt(cfg.letraPt + 5) + 'px';
      headerEl.textContent = nombreMisa;
      const med = div();
      med.style.width = (pageW - 2 * pad) + 'px';
      med.appendChild(headerEl);
      holder.appendChild(med);
      headerH = headerEl.offsetHeight;
    }

    // Construir todas las canciones
    const songs = [];
    for (const d of datos) {
      if (miToken !== token) return;
      songs.push(construirCancion(d));
    }
    if (cfg.modo === 'acordes' && window.refreshNotation) { setNotacion(); window.refreshNotation(); }

    // Medir alturas reales
    for (const s of songs) {
      s.titleH = s.titleEl.offsetHeight;
      s.contH = s.contEl.offsetHeight;
      s.unitH = s.units.map(u => u.offsetHeight);
      s.units.forEach((u, i) => { u._h = s.unitH[i]; });
      s.totalH = s.titleH + TITLE_GAP + s.unitH.reduce((a, b) => a + b, 0);
    }

    // ----- Acomodado dinámico -----
    const pages = [], bins = [];
    const nuevaPagina = () => {
      const idx = pages.length;
      const contentH = (idx === 0 && headerH) ? fullH - headerH - HEADER_GAP : fullH;
      const page = { idx, contentH, bins: [] };
      for (let c = 0; c < cols; c++) {
        const bin = { page, cap: contentH, used: 0, items: [] };
        page.bins.push(bin); bins.push(bin);
      }
      pages.push(page);
    };
    let bi = -1;
    const siguienteBin = () => { bi++; if (bi >= bins.length) nuevaPagina(); return bins[bi]; };
    siguienteBin();

    const esBlank = (u) => u.dataset.blank === '1';
    const alturaItem = (it) => it.tipo === 'completa'
      ? it.gap + it.s.totalH
      : it.gap + (it.cont ? it.s.contH : it.s.titleH) + TITLE_GAP +
        it.units.reduce((a, u) => a + u._h, 0);

    for (const s of songs) {
      let bin = bins[bi];
      const gap = bin.items.length ? SONG_GAP : 0;

      // 1) Cabe en lo que queda → se queda aquí
      if (s.totalH + gap <= bin.cap - bin.used + EPS) {
        bin.items.push({ tipo: 'completa', s, gap });
        bin.used += gap + s.totalH;
        continue;
      }
      // 2) No cabe aquí, pero sí completa en una hoja/columna nueva → salta entera
      if (s.totalH <= bin.cap + EPS) {
        bin = siguienteBin();
        bin.items.push({ tipo: 'completa', s, gap: 0 });
        bin.used = s.totalH;
        continue;
      }

      // 3) Más larga que una hoja/columna completa → parte en hoja nueva y fluye
      bin = siguienteBin();
      const chunks = [];
      let chunk = { tipo: 'chunk', s, cont: false, gap: 0, units: [], bin };
      bin.items.push(chunk); chunks.push(chunk);
      let used = s.titleH + TITLE_GAP;
      let idxU = 0;
      while (idxU < s.units.length && esBlank(s.units[idxU])) idxU++;
      while (idxU < s.units.length) {
        const u = s.units[idxU], h = s.unitH[idxU];
        if (used + h <= bin.cap + EPS) {
          chunk.units.push(u); used += h; idxU++;
        } else {
          while (chunk.units.length && esBlank(chunk.units[chunk.units.length - 1])) chunk.units.pop();
          bin = siguienteBin();
          chunk = { tipo: 'chunk', s, cont: true, gap: 0, units: [], bin };
          bin.items.push(chunk); chunks.push(chunk);
          used = s.contH + TITLE_GAP;
          if (esBlank(u)) { idxU++; continue; }
          chunk.units.push(u); used += h; idxU++;
        }
      }
      while (chunk.units.length && esBlank(chunk.units[chunk.units.length - 1])) chunk.units.pop();

      // Control de viudez: si el último trozo quedó con 1 unidad y el anterior tiene ≥3, reequilibrar
      if (chunks.length > 1) {
        const ult = chunks[chunks.length - 1], pen = chunks[chunks.length - 2];
        if (ult.units.length === 1 && pen.units.length >= 3) ult.units.unshift(pen.units.pop());
      }
      for (const ch of chunks) ch.bin.used = ch.bin.items.reduce((a, it) => a + alturaItem(it), 0);
    }

    // ----- Construir el DOM final de páginas -----
    stage = div('pdf-stage');
    for (const page of pages) {
      const el = div('pdf-page');
      el.style.width = pageW + 'px';
      el.style.height = pageH + 'px';
      el.style.padding = pad + 'px';
      el.style.fontSize = fontPx + 'px';
      if (page.idx === 0 && headerEl) {
        el.appendChild(headerEl);
        const sp = div('pdf-spacer'); sp.style.height = HEADER_GAP + 'px'; el.appendChild(sp);
      }
      const colsWrap = div('pdf-cols');
      colsWrap.style.gap = gutter + 'px';
      colsWrap.style.height = page.contentH + 'px';
      for (const bin of page.bins) {
        const colEl = div('pdf-col');
        colEl.style.width = colW + 'px';
        colEl.style.height = page.contentH + 'px';
        for (const it of bin.items) {
          if (it.gap) { const sp = div('pdf-spacer'); sp.style.height = it.gap + 'px'; colEl.appendChild(sp); }
          const t = (it.tipo === 'completa' || !it.cont) ? it.s.titleEl : it.s.contEl;
          colEl.appendChild(t);
          const sp2 = div('pdf-spacer'); sp2.style.height = TITLE_GAP + 'px'; colEl.appendChild(sp2);
          const us = it.tipo === 'completa' ? it.s.units : it.units;
          for (const u of us) colEl.appendChild(u);
        }
        colsWrap.appendChild(colEl);
      }
      el.appendChild(colsWrap);
      stage.appendChild(el);
      paginas.push(el);
    }

    montarPreview(pageW, pageH);
    $id('pdfPageCount').textContent = paginas.length + (paginas.length === 1 ? ' página' : ' páginas');
    estado('', false);
    $id('pdfDescargar').disabled = false;
  }

  // ---------- Vista previa (el mismo DOM que se estampa en el PDF) ----------
  function montarPreview(pageW, pageH) {
    if (!stage || !paginas.length) return;
    const visor = $id('pdfPreview');
    const scaler = $id('pdfScaler');
    scaler.innerHTML = '';
    stage.classList.remove('pdf-offscreen');
    stage.style.position = 'static';
    scaler.appendChild(stage);
    Array.from(stage.children).forEach(p => {
      p.style.marginBottom = '14px';
      p.style.boxShadow = '0 1px 6px rgba(0,0,0,.25)';
    });
    const s = Math.min(1, (visor.clientWidth - 8) / pageW);
    scaler.style.transform = 'scale(' + s + ')';
    scaler.style.transformOrigin = '0 0';
    scaler.style.width = pageW + 'px';
    const sizer = $id('pdfSizer');
    sizer.style.width = (pageW * s) + 'px';
    sizer.style.height = (paginas.length * (pageH + 14) * s) + 'px';
  }

  // ---------- Generar y descargar el PDF ----------
  async function descargar() {
    if (generando || !paginas.length) return;
    generando = true; cancelarGen = false;
    $id('pdfDescargar').disabled = true;
    $id('pdfControles').disabled = true;
    $id('pdfDetener').classList.remove('d-none');

    const P = PAPELES[cfg.papel];
    const holder = $id('pdf-holder');
    stage.classList.add('pdf-offscreen');
    stage.style.position = '';
    holder.appendChild(stage);

    try {
      const { jsPDF } = window.jspdf;
      const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: [P.w, P.h], compress: true });
      for (let i = 0; i < paginas.length; i++) {
        if (cancelarGen) break;
        estado('Generando página ' + (i + 1) + ' de ' + paginas.length + '…', true);
        await new Promise(r => setTimeout(r, 30));
        const canvas = await html2canvas(paginas[i], {
          scale: ESCALA, backgroundColor: '#ffffff', logging: false, useCORS: true
        });
        if (i > 0) pdf.addPage([P.w, P.h], 'portrait');
        pdf.addImage(canvas.toDataURL('image/jpeg', 0.95), 'JPEG', 0, 0, P.w, P.h, undefined, 'FAST');
      }
      if (!cancelarGen) {
        const limpio = nombreMisa.replace(/[\\/:*?"<>|]+/g, '').trim() || 'Programa de Misa';
        pdf.save(limpio + (cfg.modo === 'acordes' ? ' - acordes.pdf' : ' - texto.pdf'));
        estado('PDF descargado ✔', false);
      } else {
        estado('Generación cancelada', false);
      }
    } catch (err) {
      console.error(err);
      estado('Error al generar el PDF', false);
      alert('Error al generar el PDF: ' + err.message);
    } finally {
      generando = false;
      $id('pdfDetener').classList.add('d-none');
      $id('pdfControles').disabled = false;
      $id('pdfDescargar').disabled = false;
      montarPreview(mm(P.w), mm(P.h));
    }
  }

  // ---------- UI ----------
  function estado(txt, ocupado) {
    $id('pdfStatus').textContent = (ocupado ? '⏳ ' : '') + txt;
  }

  function escribirControles() {
    $id('pdfModoAcordes').checked = cfg.modo === 'acordes';
    $id('pdfModoTexto').checked = cfg.modo === 'texto';
    $id('pdfLetra').value = cfg.letraPt;
    $id('pdfLetraVal').textContent = cfg.letraPt + ' pt';
    $id('pdfPapelCarta').checked = cfg.papel === 'carta';
    $id('pdfPapelOficio').checked = cfg.papel === 'oficio';
    $id('pdfCols1').checked = cfg.columnas === 1;
    $id('pdfCols2').checked = cfg.columnas === 2;
    $id('pdfNotacion').value = cfg.notacion;
    $id('pdfNotacion').disabled = cfg.modo === 'texto';
  }

  let debounce = null;
  function programarRebuild() {
    guardarCfg();
    clearTimeout(debounce);
    debounce = setTimeout(remaquetar, 250);
  }

  async function abrirModal(modo) {
    const programa = JSON.parse(localStorage.getItem('programaMisa') || '[]');
    if (!programa.length) { alert('No hay canciones en el programa. Agrega canciones primero.'); return; }
    cfg.modo = modo;
    escribirControles();
    bootstrap.Modal.getOrCreateInstance($id('pdfModal')).show();
    $id('pdfDescargar').disabled = true;
    estado('Cargando canciones…', true);
    try {
      await asegurarLibs();
      await cargarDatos(programa);
      await remaquetar();
    } catch (err) {
      console.error(err);
      estado('Error: ' + err.message, false);
    }
  }

  function init() {
    const bA = $id('pdf-acordes'), bT = $id('pdf-texto');
    if (!bA || !bT) return;
    bA.addEventListener('click', () => abrirModal('acordes'));
    bT.addEventListener('click', () => abrirModal('texto'));

    ['pdfModoAcordes', 'pdfModoTexto'].forEach(id => $id(id).addEventListener('change', () => {
      cfg.modo = $id('pdfModoAcordes').checked ? 'acordes' : 'texto';
      $id('pdfNotacion').disabled = cfg.modo === 'texto';
      programarRebuild();
    }));
    $id('pdfLetra').addEventListener('input', () => {
      cfg.letraPt = parseFloat($id('pdfLetra').value);
      $id('pdfLetraVal').textContent = cfg.letraPt + ' pt';
      programarRebuild();
    });
    ['pdfPapelCarta', 'pdfPapelOficio'].forEach(id => $id(id).addEventListener('change', () => {
      cfg.papel = $id('pdfPapelCarta').checked ? 'carta' : 'oficio';
      programarRebuild();
    }));
    ['pdfCols1', 'pdfCols2'].forEach(id => $id(id).addEventListener('change', () => {
      cfg.columnas = $id('pdfCols1').checked ? 1 : 2;
      programarRebuild();
    }));
    $id('pdfNotacion').addEventListener('change', () => {
      cfg.notacion = $id('pdfNotacion').value;
      programarRebuild();
    });

    $id('pdfDescargar').addEventListener('click', descargar);
    $id('pdfDetener').addEventListener('click', () => { cancelarGen = true; });
    $id('pdfModal').addEventListener('hidden.bs.modal', () => { if (generando) cancelarGen = true; });
    $id('pdfModal').addEventListener('shown.bs.modal', () => {
      montarPreview(mm(PAPELES[cfg.papel].w), mm(PAPELES[cfg.papel].h));
    });
    window.addEventListener('resize', () => {
      if (!generando && $id('pdfModal').classList.contains('show')) {
        montarPreview(mm(PAPELES[cfg.papel].w), mm(PAPELES[cfg.papel].h));
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();