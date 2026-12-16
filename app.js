/* ============================================================================
   PANADERÍA MERLIOT — lógica de la app (JavaScript puro, sin frameworks)

   Flujo: navegador ⇄ fetch POST (text/plain) ⇄ Apps Script ⇄ Google Sheets
   - El PIN vive en sessionStorage y se envía en cada petición; el servidor lo valida.
   - Los borradores de Compras, Devoluciones y Cierre se guardan en localStorage.
   - Los totales se muestran en vivo aquí; el servidor los recalcula al guardar.
   ========================================================================== */
(function () {
  'use strict';

  const CFG = window.MERLIOT_CONFIG || {};
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const SS_PIN = 'merliot:pin';
  const LS_CATALOGO = 'merliot:catalogo';
  const LS_DRAFT = (k) => 'merliot:draft:' + k;

  /** Definición de los tres módulos con grilla multiproducto. */
  const MODS = {
    compras:      { campos: [{ k: 'pan', label: 'Envío Panadería' }, { k: 'apa', label: 'Envío Aparte' }] },
    devoluciones: { campos: [{ k: 'cant', label: 'Cantidad' }] },
    cierre:       { campos: [{ k: 'stock', label: 'Stock' }] }
  };

  const state = {
    pin: null,
    sesion: false,
    productos: [],
    porId: {},
    drafts: {},
    vista: 'compras',
    sub: 'ventas',
    saving: false,
    resumen: null,
    finConsultado: false
  };

  // ───────────────────────────────────────────────────────────────────────────
  //  Utilidades
  // ───────────────────────────────────────────────────────────────────────────

  /** Crea elementos sin innerHTML (los nombres de producto nunca se interpretan como HTML). */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v === false || v === null || v === undefined) return;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    });
    kids.flat().forEach((c) => {
      if (c === null || c === undefined || c === false) return;
      el.append(c);
    });
    return el;
  }

  const pad = (n) => String(n).padStart(2, '0');
  const toISO = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const hoy = () => toISO(new Date());
  const fmtFecha = (iso) => { const p = String(iso).split('-'); return p[2] + '/' + p[1] + '/' + p[0]; };

  function addDias(iso, n) {
    const p = iso.split('-').map(Number);
    return toISO(new Date(p[0], p[1] - 1, p[2] + n));
  }
  function mesAnterior(iso) {
    const p = iso.split('-').map(Number);
    return [toISO(new Date(p[0], p[1] - 2, 1)), toISO(new Date(p[0], p[1] - 1, 0))];
  }
  function pedidoIdAhora() {
    const d = new Date();
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
           pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  }

  const num = (v) => { const n = parseFloat(String(v === undefined || v === null ? '' : v).replace(',', '.')); return isFinite(n) ? n : 0; };
  const r4 = (x) => Math.round(x * 10000) / 10000;

  function money(n, maxDec) {
    const neg = n < 0;
    const txt = Math.abs(n).toLocaleString('es-SV', { minimumFractionDigits: 2, maximumFractionDigits: maxDec === undefined ? 2 : maxDec });
    return (neg ? '−' : '') + '$' + txt;
  }
  const plural = (n, uno, varios) => n + ' ' + (n === 1 ? uno : varios);
  const normalizar = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

  function debounce(fn, ms) {
    let t;
    return function () { const a = arguments; clearTimeout(t); t = setTimeout(() => fn.apply(null, a), ms); };
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Interfaz: avisos, cargando, ventana modal
  // ───────────────────────────────────────────────────────────────────────────

  function toast(msg, tipo, ms) {
    tipo = tipo || 'ok';
    const t = h('div', { class: 'toast toast-' + tipo, role: tipo === 'error' ? 'alert' : 'status' }, msg);
    $('#toasts').append(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 280); }, ms || (tipo === 'error' ? 6500 : 3500));
  }

  function setLoading(on, texto) {
    $('#loader').hidden = !on;
    if (texto) $('#loader-text').textContent = texto;
  }

  let cerrarModalActual = null;

  /** Muestra una ventana y devuelve una promesa con el valor del botón elegido (null si se cierra). */
  function modal(opts) {
    if (cerrarModalActual) cerrarModalActual(null);
    return new Promise((resolve) => {
      const previo = document.activeElement;
      const overlay = $('#modal');
      const panel = $('#modal-panel');

      const cuerpo = opts.cuerpo instanceof Node ? opts.cuerpo : h('p', {}, opts.cuerpo || '');
      panel.replaceChildren(
        h('h2', { id: 'modal-title' }, opts.titulo),
        cuerpo,
        h('div', { class: 'modal-actions' },
          opts.acciones.map((a) => h('button', {
            type: 'button', class: 'btn btn-' + (a.kind || 'ghost'),
            onclick: () => cerrar(a.value)
          }, a.label)))
      );
      panel.classList.toggle('ticket', !!opts.ticket);
      overlay.hidden = false;
      document.body.classList.add('modal-open');

      const onKey = (e) => { if (e.key === 'Escape') cerrar(null); };
      const onClickFuera = (e) => { if (e.target === overlay) cerrar(null); };
      document.addEventListener('keydown', onKey);
      overlay.addEventListener('click', onClickFuera);

      function cerrar(valor) {
        overlay.hidden = true;
        document.body.classList.remove('modal-open');
        document.removeEventListener('keydown', onKey);
        overlay.removeEventListener('click', onClickFuera);
        cerrarModalActual = null;
        if (previo && previo.focus) { try { previo.focus(); } catch (e) { /* nada */ } }
        resolve(valor);
      }
      cerrarModalActual = cerrar;
      const primero = panel.querySelector('button');
      if (primero) primero.focus();
    });
  }

  /** Recibo tipo ticket: lista de [etiqueta, valor, destacado?]. */
  function recibo(titulo, filas, nota) {
    const cuerpo = h('div', { class: 'recibo' },
      nota ? h('p', { class: 'recibo-nota' }, nota) : null,
      h('dl', {}, filas.flatMap((f) => [h('dt', {}, f[0]), h('dd', { class: f[2] ? 'fuerte' : '' }, f[1])])));
    return modal({ titulo: titulo, cuerpo: cuerpo, ticket: true, acciones: [{ label: 'Listo', kind: 'primary', value: true }] });
  }

  async function conBusy(btn, fn) {
    if (state.saving) return;
    state.saving = true;
    btn.setAttribute('aria-busy', 'true');
    btn.disabled = true;
    try { await fn(); }
    finally {
      state.saving = false;
      btn.removeAttribute('aria-busy');
      btn.disabled = false;
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Comunicación con Apps Script
  // ───────────────────────────────────────────────────────────────────────────

  class ApiError extends Error {
    constructor(msg, code, data) { super(msg); this.code = code; this.data = data; }
  }
  const CODIGOS_PIN = ['PIN_INVALIDO', 'PIN_BLOQUEADO', 'PIN_NO_CONFIGURADO'];

  async function api(action, payload) {
    if (!CFG.API_URL || CFG.API_URL.indexOf('PEGA_AQUI') !== -1) {
      throw new ApiError('Falta pegar la URL del servidor en config.js', 'SIN_CONFIG');
    }
    if (!navigator.onLine) throw new ApiError('Sin conexión a internet', 'OFFLINE');

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CFG.TIMEOUT_MS || 30000);
    let res;
    try {
      res = await fetch(CFG.API_URL, {
        method: 'POST',
        // text/plain evita el preflight CORS que Apps Script no responde.
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: action, pin: state.pin, payload: payload || {} }),
        signal: ctrl.signal,
        redirect: 'follow'
      });
    } catch (e) {
      throw new ApiError(e && e.name === 'AbortError'
        ? 'El servidor tardó demasiado en responder'
        : 'No se pudo conectar con el servidor', 'RED');
    } finally {
      clearTimeout(timer);
    }

    let json;
    try { json = await res.json(); }
    catch (e) { throw new ApiError('Respuesta inesperada del servidor', 'RESPUESTA'); }

    if (!json.ok) {
      if (CODIGOS_PIN.indexOf(json.code) !== -1 && state.sesion) forzarLogin(json.error);
      throw new ApiError(json.error || 'Error del servidor', json.code, json.data);
    }
    return json.data;
  }

  function errorDeRed(e) { return e && (e.code === 'RED' || e.code === 'OFFLINE'); }

  function manejarErrorGuardado(e) {
    if (errorDeRed(e)) {
      toast(e.message + '. Tu información sigue guardada en este teléfono; intenta de nuevo.', 'error');
    } else if (!(e && CODIGOS_PIN.indexOf(e.code) !== -1)) {
      toast((e && e.message) || 'No se pudo guardar', 'error');
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Acceso con PIN
  // ───────────────────────────────────────────────────────────────────────────

  function mostrarLogin(msg) {
    $('#app').hidden = true;
    $('#login').hidden = false;
    const err = $('#login-error');
    err.hidden = !msg;
    err.textContent = msg || '';
    $('#pin').value = '';
    setTimeout(() => $('#pin').focus(), 50);
  }

  function forzarLogin(msg) {
    state.pin = null;
    state.sesion = false;
    sessionStorage.removeItem(SS_PIN);
    setLoading(false);
    mostrarLogin(msg);
  }

  async function onLogin(e) {
    e.preventDefault();
    const pin = $('#pin').value.trim();
    if (!pin) return;
    const btn = $('#login-btn');
    btn.setAttribute('aria-busy', 'true');
    btn.disabled = true;
    state.pin = pin;
    try {
      await api('ping');
      sessionStorage.setItem(SS_PIN, pin);
      entrarApp();
    } catch (err) {
      state.pin = null;
      const el = $('#login-error');
      el.hidden = false;
      el.textContent = err.message;
      $('#pin').select();
    } finally {
      btn.removeAttribute('aria-busy');
      btn.disabled = false;
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Borradores (localStorage)
  // ───────────────────────────────────────────────────────────────────────────

  function hayCantidades(qty) {
    return Object.keys(qty).some((id) => Object.keys(qty[id]).some((f) => qty[id][f]));
  }

  function cargarDraft(key) {
    try {
      const d = JSON.parse(localStorage.getItem(LS_DRAFT(key)));
      if (d && typeof d === 'object') {
        return { fecha: d.fecha || hoy(), qty: d.qty || {}, pedidoId: d.pedidoId || null };
      }
    } catch (e) { /* borrador dañado: se ignora */ }
    return { fecha: hoy(), qty: {}, pedidoId: null };
  }

  function guardarDraftYa(key) {
    try {
      const d = state.drafts[key];
      if (!hayCantidades(d.qty) && !d.pedidoId) localStorage.removeItem(LS_DRAFT(key));
      else localStorage.setItem(LS_DRAFT(key), JSON.stringify({ fecha: d.fecha, qty: d.qty, pedidoId: d.pedidoId }));
    } catch (e) { /* almacenamiento lleno o bloqueado */ }
  }

  const guardadores = {};
  function programarDraft(key) {
    if (!guardadores[key]) guardadores[key] = debounce(() => guardarDraftYa(key), 300);
    guardadores[key]();
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Catálogo
  // ───────────────────────────────────────────────────────────────────────────

  function leerCacheCatalogo() {
    try { const c = JSON.parse(localStorage.getItem(LS_CATALOGO)); return Array.isArray(c) ? c : null; }
    catch (e) { return null; }
  }

  function aplicarCatalogo(lista) {
    state.productos = lista;
    state.porId = {};
    lista.forEach((p) => { state.porId[p.id] = p; });
    Object.keys(MODS).forEach((k) => { renderGrid(k); recalcTotales(k); });
  }

  async function cargarCatalogo() {
    const cache = leerCacheCatalogo();
    if (cache && cache.length) aplicarCatalogo(cache);
    else setLoading(true, 'Cargando productos…');
    try {
      const r = await api('getCatalogo');
      const lista = r.productos || [];
      const cambio = JSON.stringify(lista) !== JSON.stringify(cache);
      try { localStorage.setItem(LS_CATALOGO, JSON.stringify(lista)); } catch (e) { /* sin espacio */ }
      if (!cache || cambio) aplicarCatalogo(lista);
    } catch (e) {
      if (!cache) mostrarErrorCatalogo(e);
      else if (!(e && CODIGOS_PIN.indexOf(e.code) !== -1)) toast('Usando el catálogo guardado en el teléfono', 'info');
    } finally {
      setLoading(false);
    }
  }

  function mostrarErrorCatalogo(e) {
    Object.keys(MODS).forEach((k) => {
      $('#' + k + '-grid').replaceChildren(
        h('div', { class: 'notice warn' }, 'No se pudo cargar el catálogo: ' + e.message),
        h('button', { class: 'btn btn-primary btn-block', type: 'button', onclick: cargarCatalogo }, 'Reintentar'));
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Grillas multiproducto (Compras, Devoluciones, Cierre)
  // ───────────────────────────────────────────────────────────────────────────

  function calcFila(key, p, vals) {
    vals = vals || {};
    if (key === 'compras') {
      const u = r4(num(vals.pan) + num(vals.apa));
      return { unidades: u, dinero: r4(u * p.precioCompra), activo: u > 0 };
    }
    const c = num(key === 'devoluciones' ? vals.cant : vals.stock);
    return { unidades: c, dinero: r4(c * p.precioCompra), activo: c > 0 };
  }

  function textoSuma(key, r) {
    if (!r.activo) return '';
    return key === 'compras' ? r.unidades + ' u · ' + money(r.dinero, 3) : money(r.dinero, 3);
  }

  function renderGrid(key) {
    const mod = MODS[key];
    const cont = $('#' + key + '-grid');
    const single = mod.campos.length === 1;
    const draft = state.drafts[key];
    const frag = document.createDocumentFragment();

    state.productos.filter((p) => !p.esHistorico).forEach((p) => {
      const vals = (draft && draft.qty[p.id]) || {};
      const inputs = mod.campos.map((c) => h('label', { class: 'mini' },
        h('span', { class: single ? 'sr-only' : '' }, c.label),
        h('input', {
          type: 'text', inputmode: 'numeric', pattern: '[0-9]*', autocomplete: 'off',
          enterkeyhint: 'next', maxlength: '6', 'data-f': c.k,
          'aria-label': c.label + ' de ' + p.producto, value: vals[c.k] || ''
        })));

      const row = h('div', {
        class: 'row' + (single ? ' single' : ''), role: 'listitem',
        'data-id': p.id, 'data-q': normalizar(p.producto + ' ' + p.id)
      },
        h('div', { class: 'row-info' },
          h('span', { class: 'row-name' }, p.producto),
          h('span', { class: 'row-price' }, 'Costo ' + money(p.precioCompra, 3))),
        h('div', { class: 'row-sum' }),
        h('div', { class: 'row-inputs' }, inputs));

      pintarFila(key, row);
      frag.append(row);
    });

    cont.replaceChildren(frag);
    aplicarFiltro(key);
  }

  function pintarFila(key, row) {
    const p = state.porId[row.dataset.id];
    if (!p) return;
    const r = calcFila(key, p, state.drafts[key].qty[p.id]);
    row.classList.toggle('is-active', r.activo);
    $('.row-sum', row).textContent = textoSuma(key, r);
  }

  const ETIQUETAS_TOTAL = { compras: 'Pedido', devoluciones: 'Reintegro', cierre: 'Stock a costo' };

  function recalcTotales(key) {
    let lineas = 0, unidades = 0, dinero = 0;
    state.productos.forEach((p) => {
      if (p.esHistorico) return;
      const r = calcFila(key, p, state.drafts[key].qty[p.id]);
      if (r.activo) { lineas++; unidades += r.unidades; dinero += r.dinero; }
    });
    $('#' + key + '-total').textContent = money(dinero);
    $('#' + key + '-meta').textContent = lineas
      ? ETIQUETAS_TOTAL[key] + ' · ' + lineas + ' prod. · ' + r4(unidades) + ' u'
      : ETIQUETAS_TOTAL[key] + ' · sin productos';
    if (!state.saving) $('#' + key + '-guardar').disabled = lineas === 0;
    $('#' + key + '-aviso').hidden = $('#' + key + '-aviso').hidden || lineas === 0;
    return { lineas: lineas, unidades: unidades, dinero: dinero };
  }

  function aplicarFiltro(key) {
    const q = normalizar($('#' + key + '-buscar').value);
    let visibles = 0;
    $$('#' + key + '-grid .row').forEach((row) => {
      const ok = !q || row.dataset.q.indexOf(q) !== -1;
      row.hidden = !ok;
      if (ok) visibles++;
    });
    $('#' + key + '-vacio').hidden = visibles > 0 || !state.productos.length;
  }

  function enlazarGrid(key) {
    const cont = $('#' + key + '-grid');

    cont.addEventListener('input', (e) => {
      const inp = e.target;
      if (!inp.matches || !inp.matches('input[data-f]')) return;
      const limpio = inp.value.replace(/\D/g, '').slice(0, 6);
      if (limpio !== inp.value) inp.value = limpio;

      const row = inp.closest('.row');
      const id = row.dataset.id;
      const d = state.drafts[key];
      d.qty[id] = d.qty[id] || {};
      if (limpio) d.qty[id][inp.dataset.f] = limpio;
      else delete d.qty[id][inp.dataset.f];
      if (!Object.keys(d.qty[id]).length) delete d.qty[id];

      pintarFila(key, row);
      recalcTotales(key);
      programarDraft(key);
    });

    cont.addEventListener('focusin', (e) => {
      if (e.target.matches && e.target.matches('input[data-f]')) {
        const el = e.target;
        setTimeout(() => { try { el.select(); } catch (err) { /* nada */ } }, 0);
      }
    });

    cont.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !e.target.matches || !e.target.matches('input[data-f]')) return;
      e.preventDefault();
      const todos = $$('.row:not([hidden]) input[data-f]', cont);
      const i = todos.indexOf(e.target);
      if (todos[i + 1]) todos[i + 1].focus(); else e.target.blur();
    });

    $('#' + key + '-buscar').addEventListener('input', () => aplicarFiltro(key));

    $('#' + key + '-fecha').addEventListener('change', (e) => {
      state.drafts[key].fecha = e.target.value;
      guardarDraftYa(key);
    });

    $('#' + key + '-limpiar').addEventListener('click', async () => {
      if (!hayCantidades(state.drafts[key].qty)) return;
      const ok = await modal({
        titulo: '¿Limpiar todo?', cuerpo: 'Se borran las cantidades que escribiste y no has guardado.',
        acciones: [{ label: 'Sí, limpiar', kind: 'danger', value: true }, { label: 'Cancelar', kind: 'ghost', value: false }]
      });
      if (ok) vaciarDraft(key);
    });
  }

  function vaciarDraft(key) {
    const d = state.drafts[key];
    d.qty = {};
    d.pedidoId = null;
    guardarDraftYa(key);
    renderGrid(key);
    recalcTotales(key);
    $('#' + key + '-aviso').hidden = true;
  }

  /** Líneas con cantidad > 0, en el formato que espera el servidor. */
  function construirItems(key) {
    const items = [];
    state.productos.forEach((p) => {
      if (p.esHistorico) return;
      const v = state.drafts[key].qty[p.id];
      if (!calcFila(key, p, v).activo) return;
      if (key === 'compras') items.push({ id: p.id, envioPanaderia: num(v.pan), envioAparte: num(v.apa) });
      else if (key === 'devoluciones') items.push({ id: p.id, cantidad: num(v.cant) });
      else items.push({ id: p.id, stock: num(v.stock) });
    });
    return items;
  }

  function fechaValida(key) {
    const f = state.drafts[key].fecha;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f || '')) { toast('Elige una fecha válida', 'error'); return null; }
    return f;
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Guardar: Compras
  // ───────────────────────────────────────────────────────────────────────────

  async function guardarCompras() {
    const key = 'compras';
    const fecha = fechaValida(key);
    if (!fecha) return;
    const items = construirItems(key);
    if (!items.length) { toast('Agrega al menos un producto', 'error'); return; }

    await conBusy($('#compras-guardar'), async () => {
      const d = state.drafts[key];
      // El Pedido ID se fija en el primer intento: si hay que reintentar, el servidor no duplica.
      if (!d.pedidoId) { d.pedidoId = pedidoIdAhora(); guardarDraftYa(key); }
      try {
        const r = await api('guardarCompras', { fecha: fecha, pedidoId: d.pedidoId, items: items });
        vaciarDraft(key);
        recibo(r.duplicado ? 'Pedido ya guardado' : 'Pedido guardado', [
          ['Pedido ID', r.pedidoId],
          ['Fecha', fmtFecha(r.fecha || fecha)],
          ['Productos', String(r.lineas === undefined ? items.length : r.lineas)],
          ['Unidades', r.totalUnidades !== undefined ? String(r.totalUnidades) : '—'],
          ['Total', r.granTotal !== undefined ? money(r.granTotal) : '—', true]
        ], r.duplicado ? 'Este pedido ya estaba en la hoja; no se duplicó.' : null);
      } catch (e) {
        manejarErrorGuardado(e);
      }
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Guardar: Devoluciones
  // ───────────────────────────────────────────────────────────────────────────

  async function guardarDevoluciones() {
    const key = 'devoluciones';
    const fecha = fechaValida(key);
    if (!fecha) return;
    const items = construirItems(key);
    if (!items.length) { toast('Agrega al menos un producto', 'error'); return; }

    await conBusy($('#devoluciones-guardar'), async () => {
      async function enviar(modo) {
        try {
          const payload = { fecha: fecha, items: items };
          if (modo) payload.modo = modo;
          const r = await api('guardarDevoluciones', payload);
          vaciarDraft(key);
          recibo('Devoluciones guardadas', [
            ['Fecha', fmtFecha(r.fecha || fecha)],
            ['Productos', String(r.lineas)],
            ['Códigos', r.primerId === r.ultimoId ? r.primerId : r.primerId + ' a ' + r.ultimoId],
            ['Se reintegra', money(r.totalReintegrado), true]
          ], r.reemplazadas ? 'Se reemplazaron ' + plural(r.reemplazadas, 'línea anterior', 'líneas anteriores') + '.' : null);
        } catch (e) {
          if (e.code === 'YA_EXISTE') {
            const n = e.data && e.data.lineas;
            const op = await modal({
              titulo: 'Ya hay devoluciones de esa fecha',
              cuerpo: 'El ' + fmtFecha(fecha) + ' tiene ' + (n ? plural(n, 'línea registrada', 'líneas registradas') : 'líneas registradas') +
                '. Si tu envío anterior se cortó por la señal, puede que sí se haya guardado.',
              acciones: [
                { label: 'Agregar estas al día', kind: 'primary', value: 'agregar' },
                { label: 'Reemplazar las anteriores', kind: 'danger', value: 'reemplazar' },
                { label: 'Cancelar', kind: 'ghost', value: null }
              ]
            });
            if (op) return enviar(op);
          } else {
            manejarErrorGuardado(e);
          }
        }
      }
      await enviar(null);
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Guardar: Cierre (solo productos con stock > 0)
  // ───────────────────────────────────────────────────────────────────────────

  async function guardarCierre() {
    const key = 'cierre';
    const fecha = fechaValida(key);
    if (!fecha) return;
    const items = construirItems(key); // ya excluye stock 0
    if (!items.length) { toast('Agrega al menos un producto con stock', 'error'); return; }

    await conBusy($('#cierre-guardar'), async () => {
      async function enviar(modo) {
        try {
          const payload = { fecha: fecha, items: items };
          if (modo) payload.modo = modo;
          const r = await api('guardarCierre', payload);
          vaciarDraft(key);
          recibo('Cierre guardado', [
            ['Cierre', r.idCierre],
            ['Fecha', fmtFecha(r.fecha || fecha)],
            ['Productos con stock', String(r.lineas)],
            ['Valor del stock', money(r.totalStock), true]
          ], r.reemplazadas ? 'Se reemplazó el conteo anterior de ese día.' : null);
        } catch (e) {
          if (e.code === 'YA_EXISTE') {
            const op = await modal({
              titulo: 'Ya existe un cierre de esa fecha',
              cuerpo: 'Si lo reemplazas, el conteo nuevo sustituye al anterior del ' + fmtFecha(fecha) + '.',
              acciones: [
                { label: 'Reemplazar conteo', kind: 'danger', value: 'reemplazar' },
                { label: 'Cancelar', kind: 'ghost', value: null }
              ]
            });
            if (op) return enviar(op);
          } else {
            manejarErrorGuardado(e);
          }
        }
      }
      await enviar(null);
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Ventas del día
  // ───────────────────────────────────────────────────────────────────────────

  let ventaReq = 0;
  let ventaDia = { compra: 0, devolucion: 0 };
  let ventaFechaCargada = null;

  function pintarVenta() {
    const monto = num($('#ventas-monto').value);
    const gan = r4(monto - ventaDia.compra + ventaDia.devolucion);
    $('#ventas-compra').textContent = money(ventaDia.compra);
    $('#ventas-devol').textContent = money(ventaDia.devolucion);
    const el = $('#ventas-ganancia');
    el.textContent = money(gan);
    el.classList.toggle('neg', gan < 0);
  }

  async function cargarVentaDia() {
    const fecha = $('#ventas-fecha').value;
    if (!fecha) return;
    const req = ++ventaReq;
    const estado = $('#ventas-estado');
    estado.textContent = 'Consultando…';
    try {
      const r = await api('getVentaDia', { fecha: fecha });
      if (req !== ventaReq) return;
      ventaDia = r;
      const montoEl = $('#ventas-monto');
      const cambioFecha = ventaFechaCargada !== fecha;
      if (r.existe) {
        if (cambioFecha || !montoEl.value) montoEl.value = String(r.ventas);
        estado.textContent = 'Este día ya tiene una venta guardada. Al guardar, se actualiza.';
      } else {
        if (cambioFecha) montoEl.value = '';
        estado.textContent = 'Este día todavía no tiene venta guardada.';
      }
      ventaFechaCargada = fecha;
      pintarVenta();
    } catch (e) {
      if (req !== ventaReq) return;
      estado.textContent = 'No se pudo consultar el día: ' + e.message;
    }
  }

  async function guardarVenta() {
    const fecha = $('#ventas-fecha').value;
    const txt = $('#ventas-monto').value.trim();
    if (!fecha) { toast('Elige una fecha', 'error'); return; }
    if (!txt || !isFinite(parseFloat(txt.replace(',', '.'))) || num(txt) < 0) {
      toast('Escribe el monto de ventas del día', 'error');
      $('#ventas-monto').focus();
      return;
    }
    await conBusy($('#ventas-guardar'), async () => {
      try {
        const r = await api('guardarVenta', { fecha: fecha, ventas: num(txt) });
        ventaDia = { compra: r.compra, devolucion: r.devolucion };
        pintarVenta();
        recibo(r.accion === 'creada' ? 'Venta guardada' : 'Venta actualizada', [
          ['Fecha', fmtFecha(r.fecha)],
          ['Ventas', money(r.ventas)],
          ['Compra', money(r.compra)],
          ['Devolución', money(r.devolucion)],
          ['Ganancia', money(r.ganancia), true]
        ]);
        $('#ventas-estado').textContent = 'Este día ya tiene una venta guardada. Al guardar, se actualiza.';
      } catch (e) {
        manejarErrorGuardado(e);
      }
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Finanzas y liquidaciones
  // ───────────────────────────────────────────────────────────────────────────

  function rangoRapido(tipo) {
    const h0 = hoy();
    if (tipo === 'hoy') return [h0, h0];
    if (tipo === 'ayer') { const a = addDias(h0, -1); return [a, a]; }
    if (tipo === '7') return [addDias(h0, -6), h0];
    if (tipo === 'mes') return [h0.slice(0, 8) + '01', h0];
    if (tipo === 'mes-ant') return mesAnterior(h0);
    if (tipo === 'sem') {
      const p = h0.split('-').map(Number);
      const dow = new Date(p[0], p[1] - 1, p[2]).getDay(); // 0 = domingo
      return [addDias(h0, -((dow + 6) % 7)), h0];          // lunes de esta semana
    }
    return [h0, h0];
  }

  async function consultarFinanzas() {
    const ini = $('#fin-ini').value;
    const fin = $('#fin-fin').value;
    if (!ini || !fin) { toast('Elige las dos fechas', 'error'); return; }
    if (ini > fin) { toast('La fecha "Desde" no puede ser posterior a "Hasta"', 'error'); return; }
    setLoading(true, 'Calculando…');
    try {
      const r = await api('getResumenFinanciero', { fechaInicio: ini, fechaFin: fin });
      state.resumen = r;
      state.finConsultado = true;
      pintarResumen(r);
    } catch (e) {
      if (!(e && CODIGOS_PIN.indexOf(e.code) !== -1)) toast(e.message, 'error');
    } finally {
      setLoading(false);
    }
  }

  function pintarResumen(r) {
    $('#k-compras').textContent = money(r.totalCompras);
    $('#k-devol').textContent = money(r.totalDevoluciones);
    $('#k-ventas').textContent = money(r.totalVentas);
    const g = $('#k-ganancia');
    g.textContent = money(r.gananciaNeta);
    g.classList.toggle('neg', r.gananciaNeta < 0);
    $('#k-saldo').textContent = money(r.saldoAPagar);

    const margen = r.margenPorcentaje === null || r.margenPorcentaje === undefined ? null : r.margenPorcentaje;
    $('#fin-extra').textContent = (margen === null ? 'Sin ventas en el rango' : 'Margen ' + margen + '%') +
      ' · ' + plural(r.diasConVenta, 'día con venta', 'días con venta') +
      ' · ' + fmtFecha(r.fechaInicio) + ' al ' + fmtFecha(r.fechaFin);

    const cuerpo = $('#fin-tabla');
    cuerpo.replaceChildren();
    r.porDia.slice().reverse().forEach((d) => {
      cuerpo.append(h('tr', {},
        h('td', {}, fmtFecha(d.fecha)),
        h('td', {}, money(d.compra)),
        h('td', {}, money(d.devolucion)),
        h('td', {}, money(d.ventas)),
        h('td', { class: d.ganancia < 0 ? 'neg' : '' }, money(d.ganancia))));
    });
    if (!r.porDia.length) cuerpo.append(h('tr', {}, h('td', { colspan: '5' }, 'No hay movimientos en este rango.')));

    const aviso = $('#fin-aviso');
    const sol = r.liquidacionesSolapadas || [];
    aviso.hidden = !sol.length;
    aviso.textContent = sol.length ? 'Este rango se cruza con ' + sol.join(', ') + '. Revisa antes de liquidar.' : '';

    $('#fin-resultados').hidden = false;
    $('#fin-stale').hidden = true;
    $('#fin-resultados .stat-grid').style.opacity = '1';
    $('#fin-liquidar').disabled = false;
  }

  function marcarObsoleto() {
    if (!state.finConsultado) return;
    $('#fin-stale').hidden = false;
    $('#fin-resultados .stat-grid').style.opacity = '.45';
    $('#fin-liquidar').disabled = true;
  }

  async function liquidar() {
    const r = state.resumen;
    if (!r) return;
    const cuerpo = h('div', { class: 'recibo' },
      h('p', {}, 'Del ' + fmtFecha(r.fechaInicio) + ' al ' + fmtFecha(r.fechaFin) + '. Queda registrado en la hoja Liquidaciones.'),
      h('dl', {},
        h('dt', {}, 'Total compra'), h('dd', {}, money(r.totalCompras)),
        h('dt', {}, 'Total devolución'), h('dd', {}, money(r.totalDevoluciones)),
        h('dt', {}, 'Total a pagar'), h('dd', { class: 'fuerte' }, money(r.saldoAPagar))));
    const ok = await modal({
      titulo: 'Registrar liquidación', cuerpo: cuerpo, ticket: true,
      acciones: [{ label: 'Registrar liquidación', kind: 'danger', value: true }, { label: 'Cancelar', kind: 'ghost', value: false }]
    });
    if (!ok) return;

    await conBusy($('#fin-liquidar'), async () => {
      async function enviar(forzar) {
        try {
          const payload = { fechaInicio: r.fechaInicio, fechaFin: r.fechaFin };
          if (forzar) payload.forzar = true;
          const res = await api('guardarLiquidacion', payload);
          await recibo('Liquidación registrada', [
            ['Código', res.idLiq],
            ['Periodo', fmtFecha(res.fechaInicio) + ' al ' + fmtFecha(res.fechaFin)],
            ['Total compra', money(res.totalCompra)],
            ['Total devolución', money(res.totalDevolucion)],
            ['Total a pagar', money(res.totalPagar), true]
          ]);
          consultarFinanzas();
        } catch (e) {
          if (e.code === 'SOLAPADA') {
            const lista = (e.data && e.data.liquidaciones || []).join(', ');
            const op = await modal({
              titulo: 'El rango ya fue liquidado',
              cuerpo: 'Este rango se cruza con ' + lista + '. Si continúas, se pagaría dos veces ese periodo.',
              acciones: [
                { label: 'Cancelar', kind: 'primary', value: false },
                { label: 'Registrar de todos modos', kind: 'danger', value: true }
              ]
            });
            if (op) return enviar(true);
          } else {
            manejarErrorGuardado(e);
          }
        }
      }
      await enviar(false);
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Navegación
  // ───────────────────────────────────────────────────────────────────────────

  function irAVista(v) {
    state.vista = v;
    $$('.view').forEach((s) => { s.hidden = s.id !== 'view-' + v; });
    $$('.nav-btn').forEach((b) => {
      const on = b.dataset.view === v;
      b.classList.toggle('on', on);
      b.setAttribute('aria-current', on ? 'page' : 'false');
    });
    window.scrollTo(0, 0);
    if (v === 'operaciones') irASub(state.sub);
    if (v === 'finanzas' && !state.finConsultado) consultarFinanzas();
  }

  function irASub(s) {
    state.sub = s;
    $$('.subtab').forEach((b) => {
      const on = b.dataset.sub === s;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    ['ventas', 'devoluciones', 'cierre'].forEach((p) => { $('#panel-' + p).hidden = p !== s; });
    if (s === 'ventas') cargarVentaDia();
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  Arranque
  // ───────────────────────────────────────────────────────────────────────────

  function entrarApp() {
    state.sesion = true;
    $('#login').hidden = true;
    $('#app').hidden = false;

    Object.keys(MODS).forEach((k) => {
      state.drafts[k] = cargarDraft(k);
      $('#' + k + '-fecha').value = state.drafts[k].fecha;
      $('#' + k + '-aviso').hidden = !hayCantidades(state.drafts[k].qty);
    });

    $('#ventas-fecha').value = hoy();
    ventaFechaCargada = null;
    $('#fin-ini').value = hoy().slice(0, 8) + '01';
    $('#fin-fin').value = hoy();
    state.finConsultado = false;
    $('#fin-resultados').hidden = true;

    irAVista('compras');
    cargarCatalogo();
  }

  function enlazarEventos() {
    $('#login-form').addEventListener('submit', onLogin);
    $('#btn-salir').addEventListener('click', () => forzarLogin(''));

    $$('.nav-btn').forEach((b) => b.addEventListener('click', () => irAVista(b.dataset.view)));
    $$('.subtab').forEach((b) => b.addEventListener('click', () => irASub(b.dataset.sub)));

    Object.keys(MODS).forEach((k) => enlazarGrid(k));
    $('#compras-guardar').addEventListener('click', guardarCompras);
    $('#devoluciones-guardar').addEventListener('click', guardarDevoluciones);
    $('#cierre-guardar').addEventListener('click', guardarCierre);

    $('#ventas-fecha').addEventListener('change', cargarVentaDia);
    $('#ventas-monto').addEventListener('input', (e) => {
      const limpio = e.target.value.replace(',', '.').replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1');
      if (limpio !== e.target.value) e.target.value = limpio;
      pintarVenta();
    });
    $('#ventas-guardar').addEventListener('click', guardarVenta);

    $('#fin-ini').addEventListener('change', marcarObsoleto);
    $('#fin-fin').addEventListener('change', marcarObsoleto);
    $('#fin-consultar').addEventListener('click', consultarFinanzas);
    $('#fin-liquidar').addEventListener('click', liquidar);
    $$('.chip').forEach((c) => c.addEventListener('click', () => {
      const r = rangoRapido(c.dataset.rango);
      $('#fin-ini').value = r[0];
      $('#fin-fin').value = r[1];
      consultarFinanzas();
    }));

    const actualizarRed = () => { $('#offline').hidden = navigator.onLine; };
    window.addEventListener('online', actualizarRed);
    window.addEventListener('offline', actualizarRed);
    actualizarRed();
  }

  function iniciar() {
    enlazarEventos();
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('sw.js').catch(() => { /* la app funciona sin esto */ });
    }
    const pin = sessionStorage.getItem(SS_PIN);
    if (pin) { state.pin = pin; entrarApp(); }
    else mostrarLogin('');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar);
  else iniciar();
})();
