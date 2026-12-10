/**
 * Informe municipal de un lote según su actividad (municipal/informe-lote.html).
 * Reúne lo que el sistema ya tiene del lote: parcela oficial (SNC), liquidación 2026 (DNIT), edificios del mapa
 * (OpenStreetMap, vinculados por edificiosServicio.js), relevamientos dibujados en el visor y área urbana (cascos SNC).
 * Las verificaciones automáticas solo usan esos datos; lo demás queda como «Verificar» para el funcionario.
 * Navegador puro (ESM). Sin estilos en línea (la CSP no los admite).
 */
import { consultaDnit, etiquetaCtaCte, cargarAmbito } from './catastroOficialUI.js';

export const UTM21S = '+proj=utm +zone=21 +south +datum=WGS84 +units=m +no_defs';
export const LOTE_MINIMO_M2 = 360, FRENTE_MINIMO_M = 12;   // Ley 3966/2010, nuevos fraccionamientos urbanos

/** Área, perímetro y lados de un anillo en metros [[x,y],...]. */
export function medidasLote(anillo) {
  const r = anillo.length > 1 && anillo[0][0] === anillo[anillo.length - 1][0] && anillo[0][1] === anillo[anillo.length - 1][1] ? anillo.slice(0, -1) : anillo;
  let area = 0; const lados = [];
  for (let i = 0; i < r.length; i++) {
    const a = r[i], b = r[(i + 1) % r.length];
    area += a[0] * b[1] - b[0] * a[1];
    lados.push({ desde: a, largo: Math.hypot(b[0] - a[0], b[1] - a[1]) });
  }
  return { area: Math.abs(area / 2), perimetro: lados.reduce((s, l) => s + l.largo, 0), lados };
}

/** ¿Punto [lng,lat] dentro de un Polygon/MultiPolygon GeoJSON? (ray casting sobre el anillo exterior). */
export function puntoEnGeom([x, y], g) {
  const polys = g?.type === 'MultiPolygon' ? g.coordinates : g?.type === 'Polygon' ? [g.coordinates] : [];
  return polys.some(p => {
    let dentro = false; const r = p[0];
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i], [xj, yj] = r[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) dentro = !dentro;
    }
    return dentro;
  });
}

const ACTIVIDADES = {
  residencial: 'Residencial (vivienda)', comercial: 'Comercial / servicios', industrial: 'Industrial / depósito',
  agropecuaria: 'Agropecuaria / rural', fraccionamiento: 'Fraccionamiento / loteamiento'
};

/**
 * Verificaciones según la actividad. d: { urbano (bool|null), area, ladoMax, edifDnit, construido, faltante, tieneCuenta,
 * esRural, superficieDeclarada }.
 * Resultado: 'Conforme' | 'Observado' | 'Verificar'.
 */
export const TOLERANCIA_SUPERFICIE_M2 = 5, TOLERANCIA_SUPERFICIE_PCT = 0.02;   // mayor de ambas: margen de redondeo del trazado
export function verificaciones(actividad, d) {
  const v = [];
  const si = (cond, ok, mal, detalle) => v.push({ item: ok, resultado: cond === null ? 'Verificar' : cond ? 'Conforme' : 'Observado', detalle: cond === false ? mal : detalle });
  si(d.tieneCuenta, 'Inmueble con cuenta en la liquidación 2026', 'El lote no figura en la liquidación DNIT: actualizar el catastro municipal antes de habilitar.', 'Cuenta vigente en la planilla DNIT 2026.');
  if (d.superficieDeclarada != null) {
    const dif = Math.abs(d.area - d.superficieDeclarada), tol = Math.max(TOLERANCIA_SUPERFICIE_M2, d.superficieDeclarada * TOLERANCIA_SUPERFICIE_PCT);
    si(dif <= tol, 'Superficie del polígono acorde a la declarada en la liquidación DNIT',
      `El polígono catastral mide ${Math.round(d.area)} m² pero la liquidación DNIT declara ${Math.round(d.superficieDeclarada)} m²: revisar el trazado del lote o actualizar el catastro.`,
      `${Math.round(d.area)} m² medidos del polígono · ${Math.round(d.superficieDeclarada)} m² declarados en la liquidación DNIT.`);
  }
  if (actividad === 'agropecuaria') {
    si(d.urbano === null ? null : !d.urbano, 'Ubicación fuera del área urbana', 'El lote está dentro del área urbana aprobada: la actividad agropecuaria requiere autorización según la ordenanza.', 'Fuera del área urbana registrada en el SNC.');
  } else {
    si(d.urbano, 'Ubicación dentro del área urbana aprobada', 'El lote está fuera del área urbana registrada en el SNC (o el municipio no la tiene cargada).', 'Dentro del área urbana registrada en el SNC.');
  }
  if (actividad === 'fraccionamiento') {
    si(d.area >= LOTE_MINIMO_M2, `Superficie mínima de ${LOTE_MINIMO_M2} m² (Ley 3966/2010)`, `El lote mide ${Math.round(d.area)} m²: no alcanza el mínimo para nuevos fraccionamientos.`, `${Math.round(d.area)} m².`);
    si(d.ladoMax >= FRENTE_MINIMO_M ? null : false, `Frente mínimo de ${FRENTE_MINIMO_M} m`, `Ningún lado alcanza ${FRENTE_MINIMO_M} m.`, 'Confirmar cuál de los lados da a la calle (el catastro no identifica el frente).');
    v.push({ item: 'Plano de fraccionamiento aprobado por la municipalidad', resultado: 'Verificar', detalle: 'Presentar plano con mensura y aprobación municipal.' });
  } else if (actividad !== 'agropecuaria') {
    if (d.edifDnit == null) {
      v.push({ item: 'Edificación declarada acorde a lo construido', resultado: 'Verificar', detalle: d.construido > 0 ? 'Hay construcción medida, pero la liquidación no informa superficie edificada para esta parcela.' : 'Sin superficie edificada declarada en la liquidación para comparar.' });
    } else if (d.edifDnit <= 0 && d.construido <= 0) {
      v.push({ item: 'Edificación declarada acorde a lo construido', resultado: 'Conforme', detalle: 'Sin edificación declarada ni medida.' });
    } else if (d.construido <= 0) {
      v.push({ item: 'Edificación declarada acorde a lo construido', resultado: 'Verificar', detalle: 'Hay superficie declarada pero no hay construcción medida asignada a esta parcela; revisar edificios pendientes, divididos o sin huella.' });
    } else {
      si(d.faltante <= 0, 'Edificación declarada acorde a lo construido', `Se observan ${Math.round(d.faltante)} m² construidos sin declarar: actualizar la liquidación.`, `Construido ${Math.round(d.construido)} m² · declarado ${Math.round(d.edifDnit)} m².`);
    }
  }
  if (actividad === 'comercial') {
    si(d.construido > 0 || d.edifDnit > 0 ? true : null, 'Local construido', '', 'Hay edificación registrada o medida.');
    v.push({ item: 'Habilitación municipal del local y patente comercial', resultado: 'Verificar', detalle: 'Según ordenanza de habilitaciones del municipio.' });
    v.push({ item: 'Compatibilidad de uso con el plan de ordenamiento (POUT)', resultado: 'Verificar', detalle: 'Zona comercial o mixta según el POUT vigente.' });
  }
  if (actividad === 'industrial') {
    v.push({ item: 'Compatibilidad de uso con el plan de ordenamiento (POUT)', resultado: 'Verificar', detalle: 'Zona industrial o de servicios según el POUT vigente.' });
    v.push({ item: 'Licencia ambiental (Ley 294/1993 de Evaluación de Impacto Ambiental)', resultado: 'Verificar', detalle: 'Declaración de impacto ambiental del MADES según el tipo de industria.' });
  }
  if (actividad === 'residencial') {
    v.push({ item: 'Permiso de construcción y planos aprobados', resultado: 'Verificar', detalle: 'Contrastar con lo construido medido en este informe.' });
  }
  if (actividad === 'agropecuaria') {
    si(d.esRural ? true : null, 'Inmueble con padrón rural', '', 'Padrón rural en la liquidación.');
    v.push({ item: 'Franjas de protección de cauces hídricos', resultado: 'Verificar', detalle: 'Verificar en campo o con la cartografía hídrica si el lote linda con cursos de agua.' });
  }
  return v;
}

// ─── navegador ───────────────────────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const n1 = v => (v == null || Number.isNaN(Number(v)) ? '—' : Number(v).toLocaleString('es-PY', { maximumFractionDigits: 1 }));
const gs = v => (v == null ? '—' : `Gs ${Math.round(Number(v)).toLocaleString('es-PY')}`);
const celda = (l, v, mono = false) => `<div class="info-cell"><div class="label">${esc(l)}</div><div class="value${mono ? ' value-mono' : ''}">${v}</div></div>`;
const superficieDnitM2 = (c0, cs, p) => {
  if (c0?.tipo === 'rural') {
    const metros2 = Number(c0?.metros2);
    if (Number.isFinite(metros2) && metros2 > 0) return metros2;
    const hectareas = Number(c0?.hectareas);
    if (Number.isFinite(hectareas) && hectareas > 0) return hectareas * 10000;
  }
  if (Array.isArray(cs) && cs.length) {
    const suma = cs.reduce((a, x) => a + (Number(x.superf_tierra_total) || 0), 0);
    if (Number.isFinite(suma)) return suma;
  }
  return Number(p?.dnit_sup_tierra_m2) || null;
};
const fmtPct = v => v == null ? '—' : `${Math.abs(v) < 1 ? v.toFixed(2) : v.toFixed(1)} %`.replace('.', ',');
const pedir = async (u) => { const r = await fetch(u); const d = await r.json().catch(() => ({})); if (!r.ok || d.ok === false) throw Object.assign(new Error(d.error || `Error ${r.status}`), { status: r.status }); return d; };
// Token del funcionario (mismo criterio que usoInspector/municipioAdmin): snc_api_token || snc_token.
const tokenLote = () => { try { return localStorage.getItem('snc_api_token') || localStorage.getItem('snc_token') || ''; } catch { return ''; } };
const pedirAuth = async (u, opts = {}) => {
  const t = tokenLote();
  const r = await fetch(u, { ...opts, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}), ...(opts.headers || {}) } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.ok === false) throw Object.assign(new Error(d.error || `Error ${r.status}`), { status: r.status });
  return d;
};
let loteActual = null; // ficha completa: clave + identidad + crudo DNIT/SNC/geometría + procesados
// ── Persistencia completa: se arma el body de ficha (todo lo que el informe ya procesó) ──────
function bodyFichaCompleta(extra = {}) {
  if (!loteActual) return null;
  const L = loteActual;
  return {
    dpto: L.dpto, dist: L.dist, ref: L.ref,
    actividad: L.actividad || null,
    ctacte: L.ctacte || null, padron: L.padron || null, finca: L.finca || null, objectid: L.objectid || null,
    zona: L.zona || null, manzana: L.manzana || null, lote: L.lote || null,
    barrio: L.barrio || null, avenida: L.avenida || null, sentido: L.sentido || null,
    departamento: L.departamento || null, distrito: L.distrito || null,
    ccatastral: L.ccatastral || null, clave_snc: L.clave_snc || null, matricula: L.matricula || null,
    superficie_snc: L.superficie_snc ?? null, superficie_dnit: L.superficie_dnit ?? null,
    perimetro: L.perimetro ?? null, centro_e: L.centro_e ?? null, centro_n: L.centro_n ?? null,
    centro_lat: L.centro_lat ?? null, centro_lng: L.centro_lng ?? null,
    lado_max: L.lado_max ?? null, n_lados: L.n_lados ?? null, lados: L.lados || null,
    geometria: L.geometria || null, urbano: L.urbano ?? null,
    dnit_payload: L.dnit_payload || null, dnit_cuentas: L.dnit_cuentas || null,
    dnit_resumen_json: L.dnit_resumen_json || null, snc_props: L.snc_props || null,
    procesados: L.procesados || null,
    ...extra,
  };
}
async function guardarFichaCompleta(manual = false) {
  const msg = $('il-obs-msg');
  if (!loteActual) { if (msg) msg.textContent = 'Primero generá el informe del lote.'; return false; }
  if (msg) msg.textContent = manual ? 'Guardando ficha completa (DNIT crudo + SNC + procesados)…' : msg.textContent;
  const r = await pedirAuth('/api/v3/lotes/ficha', { method: 'POST', body: JSON.stringify(bodyFichaCompleta()) });
  const l = r.lote || {};
  if (msg) msg.textContent = `Ficha completa guardada en la base vinculada: ${l.dnit_cuentas_n ?? '—'} cuenta(s) DNIT · ${l.actualizado_en || ''}. Nada quedó fuera.`;
  await cargarVinculado();
  return true;
}
async function cargarVinculado() {
  const tbody = $('il-obs-lista'), box = $('il-notif-lista'), estado = $('il-vinc-estado'), msg = $('il-obs-msg');
  if (!tbody || !loteActual) return;
  tbody.innerHTML = '<tr><td colspan="4">Cargando observaciones vinculadas…</td></tr>';
  box.innerHTML = '';
  try {
    const q = new URLSearchParams({ dpto: loteActual.dpto, dist: String(loteActual.dist), ref: loteActual.ref });
    if (loteActual.ctacte) q.set('ctacte', loteActual.ctacte);
    const d = await pedirAuth(`/api/v3/lotes?${q}`);
    const obs = d.observaciones || [];
    const notifs = d.notificaciones || [];
    tbody.innerHTML = obs.length ? obs.map(o => `<tr><td>${esc(String(o.creado_en || '').slice(0, 16))}</td><td>${esc(o.autor_email || '—')}</td><td>${esc(o.tipo || 'general')}</td><td>${esc(o.texto || '')}${o.patente_nro ? `<br><span class="section-note">Patente ${esc(o.patente_nro)}${o.patente_estado ? ` · ${esc(o.patente_estado)}` : ''}</span>` : ''}</td></tr>`).join('')
      : '<tr><td colspan="4">Todavía no hay observaciones vinculadas a este terreno. La primera que guardes crea la ficha.</td></tr>';
    box.innerHTML = notifs.length ? `<p class="section-note"><strong>Notificaciones al inspector:</strong></p><ul>${notifs.slice(0, 20).map(n => `<li>${esc(String(n.creado_en || '').slice(0, 16))} → ${esc(n.inspector_email)} · ${esc(n.titulo || '')} <span class="section-note">(${esc(n.estado || 'enviada')})</span></li>`).join('')}</ul>` : '';
    if (estado) estado.textContent = d.lote ? `Ficha vinculada creada · ${d.lote.total_observaciones || 0} observación(es)` : 'Sin ficha vinculada todavía';
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="4">${esc(e.message || 'No se pudieron cargar las observaciones')}. Iniciá sesión como funcionario del municipio para ver y guardar.</td></tr>`;
    if (estado) estado.textContent = 'Requiere sesión de funcionario';
    if (msg) msg.textContent = '';
  }
}
async function guardarObsVinculada(ev) {
  ev.preventDefault();
  const msg = $('il-obs-msg'), btn = $('il-obs-guardar');
  if (!loteActual) { if (msg) msg.textContent = 'Primero generá el informe del lote.'; return; }
  const texto = $('il-obs-texto')?.value?.trim() || '';
  if (!texto) { if (msg) msg.textContent = 'Escribí la observación.'; return; }
  if (btn) btn.disabled = true;
  if (msg) msg.textContent = 'Guardando…';
  try {
    const body = bodyFichaCompleta({
      tipo: $('il-obs-tipo')?.value || 'general', texto,
      patente_nro: $('il-obs-patente')?.value?.trim() || null,
      patente_estado: $('il-obs-patente-estado')?.value || null,
      inspector_email: $('il-obs-inspector')?.value?.trim() || null,
    });
    const r = await pedirAuth('/api/v3/lotes/observaciones', { method: 'POST', body: JSON.stringify(body) });
    if (msg) msg.textContent = r.notificacion ? 'Observación guardada y inspector notificado.' : 'Observación guardada y vinculada al terreno.';
    const ta = $('il-obs-texto'); if (ta) ta.value = '';
    await cargarVinculado();
  } catch (e) {
    if (msg) msg.textContent = `No se pudo guardar: ${e.message || e}`;
  } finally { if (btn) btn.disabled = false; }
}
let mapa = null, cascos = null;

async function generar(f, actividad) {
  const p = f.properties || {};
  $('il-estado').textContent = 'Armando el informe…';
  // Medidas del lote en metros (UTM 21S).
  const g = f.geometry, anillo = (g.type === 'MultiPolygon' ? g.coordinates[0][0] : g.coordinates[0]).map(([lng, lat]) => window.proj4('EPSG:4326', UTM21S, [lng, lat]));
  const m = medidasLote(anillo);
  const centro = anillo.reduce((a, c) => [a[0] + c[0] / anillo.length, a[1] + c[1] / anillo.length], [0, 0]);
  const centroGeo = window.proj4(UTM21S, 'EPSG:4326', centro);
  // Datos en paralelo: liquidación, edificios del distrito, relevamientos y áreas urbanas.
  const q = consultaDnit(p);
  const [dnit, edif, relev, cascosFc, pout] = await Promise.all([
    q ? pedir(`/api/v3/dnit/cuenta?${q}`).catch(() => null) : null,
    pedir(`/api/v3/edificios?dpto=${p.dpto}&dist=${p.dist}`).catch(() => null),
    pedir(`/api/v3/relevamientos?dpto=${p.dpto}&dist=${p.dist}`).catch(() => null),
    cascos ? cascos : fetch('/data/casco_urbano_snc.geojson').then(r => (r.ok ? r.json() : null)).catch(() => null),
    pedir(`/api/v3/pout-ama/punto?lat=${centroGeo[1]}&lng=${centroGeo[0]}`).catch(() => null)
  ]);
  cascos = cascosFc;
  const cs = dnit?.cuentas || [];
  const c0 = cs[0] || null;
  const superficieSnc = Number(m.area);
  const superficieDnit = superficieDnitM2(c0, cs, p);
  const difSuperficie = superficieDnit != null ? Math.abs(superficieSnc - superficieDnit) : null;
  const tolSuperficie = superficieDnit != null ? Math.max(TOLERANCIA_SUPERFICIE_M2, superficieDnit * TOLERANCIA_SUPERFICIE_PCT) : null;
  const difPct = superficieDnit ? (difSuperficie / superficieDnit) * 100 : null;
  const estadoSuperficie = superficieDnit == null ? 'pending'
    : difSuperficie <= tolSuperficie ? 'ok'
    : difSuperficie <= Math.max(20, superficieDnit * 0.10) ? 'warning'
    : 'alert';
  const estadoMinimo = superficieSnc >= LOTE_MINIMO_M2 ? 'ok' : 'alert';
  const estadoGlobal = estadoMinimo === 'alert' ? 'alert'
    : estadoSuperficie === 'alert' ? 'alert'
    : estadoSuperficie === 'pending' ? 'pending'
    : 'ok';
  const claseGlobal = { ok: 'status-ok', warning: 'status-pending', alert: 'status-alert', pending: 'status-pending' }[estadoGlobal];
  const etiquetaGlobal = { ok: 'Cumple', warning: 'Revisar', alert: 'No coincide', pending: 'Sin dato' }[estadoGlobal];
  const claseKpi = { ok: 'kpi-success', warning: 'kpi-warning', alert: 'kpi-alert', pending: '' }[estadoSuperficie] || '';
  const urbano = cascos ? cascos.features.some(x => Number(x.properties?.dist) === Number(p.dist) && String(x.properties?.dpto) === String(p.dpto) && puntoEnGeom(centroGeo, x.geometry)) : null;
  const municipio = c0?.distrito ? `${c0.distrito}${c0.departamento ? ` (${c0.departamento})` : ''}` : `Departamento ${p.dpto} · Distrito ${p.dist}`;

  // Construcciones: edificios del distrito que tienen esta parcela entre sus intersecciones (porción) o están asignados enteros.
  const idp = Number(p.objectid ?? p.id);
  const ctacte = c0?.ctacte || etiquetaCtaCte(p);
  const relevs = (relev?.relevamientos || []).filter(r => r.ctacte === ctacte);

  // Una intersección por parcela: si el dato trae duplicados (mismo id/ctacte), se suman los porcentajes y se limita a 100.
  const dedupeIntersecciones = (cs = []) => {
    const byId = new Map();
    for (const c of cs) {
      const key = c.id_parcela != null ? `id:${Number(c.id_parcela)}` : `ct:${c.ctacte}`;
      if (!byId.has(key)) byId.set(key, []);
      byId.get(key).push(c);
    }
    return [...byId.values()].map(arr => {
      const first = arr[0];
      const pct = Math.min(100, arr.reduce((s, c) => s + (Number(c.pct) || 0), 0));
      return { ...first, pct };
    });
  };

  // Porción de un edificio en esta parcela. Si la parcela es una intersección, se usa su % (aunque el edificio esté auto/manual).
  // Si no es intersección pero está asignado entero a ella, se usa el edificio completo.
  const porcionDe = (e) => {
    const q = e.properties;
    // El dato trae `candidatas`; en el informe se muestran como intersecciones.
    const cs = dedupeIntersecciones(q.candidatas);
    const selected = cs.find(c => c.ctacte === ctacte || Number(c.id_parcela) === idp);
    const totalTecho = Number(q.m2) || 0;
    const base = Number(q.m2_cubierta ?? q.m2) || 0;
    const niveles = Number(q.niveles) || 1;
    if (selected) {
      const pct = Math.max(0, Math.min(100, Number(selected.pct) || 0));
      const f = pct / 100;
      const dividido = cs.length > 1 || pct < 99.99;
      const etiqueta = dividido
        ? q.estado === 'pendiente'
          ? `Parte de ${q.osm_id} (pendiente, ${fmtPct(pct)} en esta parcela)`
          : q.estado === 'auto'
            ? `Mapa (OSM ${q.osm_id}) — porción automática ${fmtPct(pct)}`
            : `Mapa (OSM ${q.osm_id}) — porción manual ${fmtPct(pct)}`
        : `Mapa (OSM ${q.osm_id})`;
      return {
        ...e,
        properties: {
          ...q,
          _origen: etiqueta,
          _techo: totalTecho * f,
          _cubierta: base * f,
          _construido: base * f * niveles,
          _pisos: niveles,
          _pct: pct,
          _intersecciones: cs,
          _porcion: dividido,
          _estado: q.estado,
          _id: q.id_parcela
        }
      };
    }
    if (['auto', 'manual'].includes(q.estado) && Number(q.id_parcela) === idp) {
      return {
        ...e,
        properties: {
          ...q,
          _origen: `Mapa (OSM ${q.osm_id})`,
          _techo: totalTecho,
          _cubierta: base,
          _construido: base * niveles,
          _pisos: niveles,
          _pct: 100,
          _intersecciones: [],
          _porcion: false,
          _estado: q.estado,
          _id: q.id_parcela
        }
      };
    }
    return null;
  };
  const edificiosParcela = (edif?.features || []).map(porcionDe).filter(Boolean);

  // Edificios sin parcela asignada que intersectan el polígono: no se asignan, pero deben verse para no perder superficie.
  const ptsDe = (g) => {
    if (g?.type === 'Polygon') return g.coordinates.flat();
    if (g?.type === 'MultiPolygon') return g.coordinates.flat().flat();
    return [];
  };
  const intersecta = (a, b) => {
    const pa = ptsDe(a), pb = ptsDe(b);
    return pa.some(pt => puntoEnGeom(pt, b)) || pb.some(pt => puntoEnGeom(pt, a));
  };
  const sinAsignar = (edif?.features || []).filter(e => {
    const q = e.properties;
    return q.estado === 'sin_parcela' && e.geometry && intersecta(e.geometry, f.geometry);
  });
  const sinAsignarTecho = sinAsignar.reduce((a, e) => a + (Number(e.properties.m2) || 0), 0);
  const sinAsignarCub = sinAsignar.reduce((a, e) => a + (Number(e.properties.m2_cubierta ?? e.properties.m2) || 0), 0);

  // Aviso: cualquier edificio con porción <100% (dividido o con resto no detallado), sin filtro de tamaño.
  const avisosDivision = [];
  for (const e of edificiosParcela) {
    const q = e.properties;
    if (q._porcion !== true) continue;
    const totalTecho = Number(q.m2) || 0;
    const base = Number(q.m2_cubierta ?? q.m2) || 0;
    if (!totalTecho) continue;
    const intersecciones = q._intersecciones || [];
    const sel = intersecciones.find(c => c.ctacte === ctacte || Number(c.id_parcela) === idp) || intersecciones[0];
    if (!sel) continue;
    const otros = intersecciones.filter(c => c !== sel).sort((a, b) => b.pct - a.pct);
    const sumaOtrosTecho = otros.reduce((a, c) => a + totalTecho * (Number(c.pct) || 0) / 100, 0);
    const sumaOtrosCub = otros.reduce((a, c) => a + base * (Number(c.pct) || 0) / 100, 0);
    const restoTecho = Math.max(0, totalTecho - (Number(q._techo) || 0) - sumaOtrosTecho);
    const restoCub = Math.max(0, base - (Number(q._cubierta) || 0) - sumaOtrosCub);
    const pctResto = totalTecho ? (restoTecho / totalTecho) * 100 : 0;
    avisosDivision.push({ osm: q.osm_id, niveles: Number(q.niveles) || 1, totalTecho, base, sel, otros, restoTecho, restoCub, pctResto, estado: q._estado });
  }
  const avisosEl = $('il-avisos');
  if (avisosEl) {
    avisosEl.innerHTML = avisosDivision.map(a => {
      const r1 = v => Math.round((Number(v) || 0) * 10) / 10;
      const selF = (Number(a.sel.pct) || 0) / 100;
      const selTecho = r1(a.totalTecho * selF), selCub = r1(a.base * selF), selCon = r1(a.base * selF * a.niveles);
      const otrosR = a.otros.map(c => {
        const f = (Number(c.pct) || 0) / 100;
        return { ...c, techo: r1(a.totalTecho * f), cubierta: r1(a.base * f), construido: r1(a.base * f * a.niveles) };
      });
      const restoTecho = Math.max(0, r1(a.totalTecho) - selTecho - otrosR.reduce((s, c) => s + c.techo, 0));
      const restoCub = Math.max(0, r1(a.base) - r1(selCub) - otrosR.reduce((s, c) => s + c.cubierta, 0));
      const pctResto = a.totalTecho ? (restoTecho / a.totalTecho) * 100 : 0;
      const otrosHtml = otrosR.map(c => `<li>${esc(c.ctacte || `Parcela ${c.id_parcela ?? '—'}`)}: ${fmtPct(c.pct)} → ${n1(c.techo)} techo / ${n1(c.cubierta)} cubierta / ${n1(c.construido)} construido</li>`).join('');
      const titulo = a.otros.length > 0
        ? a.estado === 'auto'
          ? `Aviso: edificio ${esc(a.osm)} asignado automáticamente a esta parcela pero dividido (${n1(a.totalTecho)} m² techo / ${n1(a.base)} m² cubierta, ${a.niveles} piso${a.niveles === 1 ? '' : 's'})`
          : a.estado === 'manual'
            ? `Aviso: edificio ${esc(a.osm)} asignado manualmente a esta parcela pero dividido (${n1(a.totalTecho)} m² techo / ${n1(a.base)} m² cubierta, ${a.niveles} piso${a.niveles === 1 ? '' : 's'})`
            : `Aviso: edificio ${esc(a.osm)} de ${n1(a.totalTecho)} m² techo / ${n1(a.base)} m² cubierta (${a.niveles} piso${a.niveles === 1 ? '' : 's'}) dividido en varias parcelas`
        : `Aviso: edificio ${esc(a.osm)} con porción en esta parcela (${n1(a.totalTecho)} m² techo / ${n1(a.base)} m² cubierta, ${a.niveles} piso${a.niveles === 1 ? '' : 's'}); el resto no está detallado en las intersecciones`;
      return `<div class="il-aviso il-aviso-warning">
        <div class="il-aviso-titulo">${titulo}</div>
        <div><strong>${esc(a.sel.ctacte || `Parcela ${a.sel.id_parcela ?? '—'}`)} (seleccionada):</strong> ${fmtPct(a.sel.pct)} → ${n1(selTecho)} techo / ${n1(selCub)} cubierta / ${n1(selCon)} construido.</div>
        <ul>${otrosHtml}${restoTecho > 0.05 ? `<li>Resto no detallado en las intersecciones: ${fmtPct(pctResto)} → ${n1(restoTecho)} techo / ${n1(restoCub)} cubierta</li>` : ''}</ul>
        <div class="il-aviso-pie">El total es la suma de todas las parcelas. La comparación de esta parcela usa solo su porción (${n1(selCon)} m² construidos), no el edificio completo.</div>
      </div>`;
    }).join('') + (sinAsignar.length ? `<div class="il-aviso il-aviso-alert">
        <div class="il-aviso-titulo">Aviso: ${sinAsignar.length} edificio(s) sin asignar (sin parcela) intersectan este polígono — ${n1(sinAsignarTecho)} m² techo / ${n1(sinAsignarCub)} m² cubierta</div>
        <div>No se incluyen en la comparación porque no tienen parcela asignada. Asignar o dividir en los datos para que entren al 100 %.</div>
        <details><summary>Ver los ${sinAsignar.length} edificios sin asignar</summary><ul>${sinAsignar.slice(0, 100).map(e => `<li>${esc(e.properties.osm_id || '—')} — ${n1(e.properties.m2)} m² techo</li>`).join('')}${sinAsignar.length > 100 ? `<li>… y ${sinAsignar.length - 100} más</li>` : ''}</ul></details>
      </div>` : '');
  }
  const filasC = [
    ...edificiosParcela.map(e => ({ origen: e.properties._origen, techo: e.properties._techo, cubierta: e.properties._cubierta, pisos: e.properties._pisos, construido: e.properties._construido })),
    ...relevs.map(r => ({ origen: `Relevamiento #${r.id} (${r.usuario || '—'}, ${String(r.fecha || '').slice(0, 10)})`, techo: r.m2_techo, cubierta: r.m2_cubierta, pisos: r.niveles, construido: r.construido_m2 }))
  ];
  // Si hay relevamientos, mandan sobre la estimación del mapa (son mediciones hechas por el municipio).
  const construido = relevs.length ? relevs.reduce((a, r) => a + (r.construido_m2 || 0), 0) : filasC.reduce((a, r) => a + (r.construido || 0), 0);
  const hayMedicion = filasC.length > 0 || construido > 0;
  const hayPorcion = edificiosParcela.some(e => e.properties._porcion);
  const fuenteMedicion = relevs.length ? ' (relevamiento)'
    : hayPorcion ? (edificiosParcela.some(e => !e.properties._porcion) ? ' (mapa + porciones)' : ' (porciones de edificio)')
    : filasC.length ? ' (estimado del mapa)' : '';
  const edifDnit = c0 && c0.tipo === 'urbano' ? cs.reduce((a, x) => a + (Number(x.superf_edif_total) || 0), 0) : null;
  const faltante = edifDnit == null ? 0 : Math.max(0, construido - edifDnit);

  // ── Volcar al documento
  $('il-municipio').textContent = `Municipalidad de ${municipio}`;
  $('il-id').textContent = ctacte;
  $('il-fecha').textContent = new Date().toLocaleDateString('es-PY', { day: '2-digit', month: 'long', year: 'numeric' });
  $('il-actividad').textContent = ACTIVIDADES[actividad];
  $('il-ident').innerHTML = [
    celda('Cta. Cte. DNIT (liquidación 2026)', esc(ctacte), true),
    celda('Cta. Cte. SNC (oficial)', esc(p.ccatastral ?? '—'), true),
    celda('Departamento / Distrito', `${esc(p.dpto)} / ${esc(p.dist)}${c0?.distrito ? ` · ${esc(c0.distrito)}` : ''}`),
    celda('Zona · Manzana · Lote', p.zona != null ? `${esc(p.zona)} · ${esc(p.mz)} · ${esc(p.lote)}` : '—', true), celda('Padrón', esc(p.padron ?? c0?.padron ?? '—'), true),
    celda('Finca', esc(p.finca ?? '—'), true), celda('Matrícula', esc(p.nro_matricula ?? '—'), true),
    celda('Clave SNC', esc(p.clave_comparacion ?? '—'), true),
    celda('Parcela oficial (objectid)', esc(p.objectid ?? '—'), true),
    celda('Situación urbana', urbano === null ? '<span class="status-badge status-pending">Sin dato</span>' : urbano ? '<span class="status-badge status-ok">Dentro del área urbana</span>' : '<span class="status-badge status-alert">Fuera del área urbana</span>')
  ].join('');
  // Estado de cuenta FICTICIO de la parcela. Si no hay cartera generada, no hay sesión municipal o
  // la parcela no figura, la sección queda oculta y el informe sale igual que antes.
  (async () => {
    try {
      const m = await import('/js/morosidadUI.js?v=3');
      const cuenta = await m.cuentaDeParcela({ id_parcela: p.id_parcela ?? p.objectid, ctacte, padron: p.padron ?? c0?.padron, finca: p.finca });
      if (!cuenta) return;
      $('il-mora').innerHTML = m.bloqueCuenta(cuenta);
      $('il-seccion-mora').hidden = false;
    } catch (_) { /* el informe no depende de este bloque */ }
  })();

  const kpiCard = (label, value, unit, footer, extra = '') =>
    `<div class="kpi-card ${extra}"><div class="kpi-top"><div class="kpi-label">${esc(label)}</div></div><div class="kpi-value-row"><span class="kpi-value">${esc(value)}</span>${unit ? `<span class="kpi-unit">${esc(unit)}</span>` : ''}</div><div class="kpi-footer">${footer}</div></div>`;
  $('il-kpis').innerHTML = [
    kpiCard('Superficie del lote (SNC)', n1(superficieSnc), 'm²', `${n1(superficieSnc / 10000)} ha · polígono oficial`),
    kpiCard('Perímetro', n1(m.perimetro), 'm', `${m.lados.length} lados`),
    kpiCard('Centro (Este, Norte)', `${Math.round(centro[0])}`, '', `${Math.round(centro[1])} N`),
    kpiCard('Superficie legal (DNIT)', superficieDnit == null ? '—' : n1(superficieDnit), 'm²',
      superficieDnit == null ? 'Sin superficie legal en la liquidación' : `${n1(superficieDnit / 10000)} ha · liquidación 2026`, claseKpi)
  ].join('');
  $('il-superficie-banda').innerHTML = `
    <div class="sb-item">
      <span class="sb-label">Lote mínimo</span>
      <span class="sb-value ${estadoMinimo === 'ok' ? 'text-ok' : 'text-alert'}">${estadoMinimo === 'ok' ? 'Cumple' : 'No cumple'}</span>
      <span class="sb-note">${n1(LOTE_MINIMO_M2)} m² (Ley 3966/2010)</span>
    </div>
    <div class="sb-item">
      <span class="sb-label">Superficie SNC vs DNIT</span>
      <span class="sb-value">${n1(superficieSnc)} vs ${superficieDnit == null ? '—' : n1(superficieDnit)} m²</span>
      <span class="sb-note">${superficieDnit == null ? 'Sin dato legal' : `${difSuperficie > 0 ? '+' : ''}${n1(difSuperficie)} m² (${fmtPct(difPct)})`}</span>
    </div>
    <div class="sb-status"><span class="status-badge ${claseGlobal}">${etiquetaGlobal}</span></div>`;
  const observacion = superficieDnit == null
    ? `Sin superficie legal DNIT para comparar con el polígono SNC (${n1(superficieSnc)} m²). Verificar la liquidación 2026.`
    : estadoSuperficie === 'ok'
      ? `La superficie legal DNIT (${n1(superficieDnit)} m²) coincide con el polígono SNC (${n1(superficieSnc)} m²) dentro de la tolerancia de ${n1(tolSuperficie)} m².`
      : estadoSuperficie === 'warning'
        ? `Diferencia de ${n1(difSuperficie)} m² (${fmtPct(difPct)}) entre la superficie legal DNIT (${n1(superficieDnit)} m²) y el polígono SNC (${n1(superficieSnc)} m²). Revisar el trazado antes de actualizar.`
        : `La superficie legal DNIT (${n1(superficieDnit)} m²) difiere ${n1(difSuperficie)} m² (${fmtPct(difPct)}) del polígono SNC (${n1(superficieSnc)} m²). Revisar el trazado del lote o actualizar el catastro.`;
  $('il-superficie-observacion').textContent = observacion;
  $('il-superficie-observacion').className = 'il-observacion il-observacion-' + (estadoSuperficie === 'ok' ? 'ok' : estadoSuperficie === 'alert' ? 'alert' : 'warning');
  $('il-lados').innerHTML = m.lados.map((l, i) => `<tr><td class="col-lead">${i + 1}</td><td class="col-num">${n1(l.largo)}</td><td class="il-lados">${Math.round(l.desde[0])}, ${Math.round(l.desde[1])}</td></tr>`).join('');
  $('il-dnit').innerHTML = c0 ? [
    celda('Cuentas en el lote', String(cs.length)),
    celda('Valor fiscal de la tierra', cs.every(x => x.valor_tierra == null && x.valor_edificado == null) ? '— (sin desglose)' : gs(cs.reduce((a, x) => a + (Number(x.valor_tierra) || 0), 0))),
    celda('Valor fiscal edificado', cs.every(x => x.valor_tierra == null && x.valor_edificado == null) ? '— (sin desglose)' : gs(cs.reduce((a, x) => a + (Number(x.valor_edificado) || 0), 0))),
    celda('Valor fiscal total', gs(cs.reduce((a, x) => a + (Number(x.valor_oficial) || 0), 0))),
    celda('Superficie edificada declarada', edifDnit == null ? '— (rural)' : `${n1(edifDnit)} m²`), celda('Impuesto 2026 (con adicionales)', gs(cs.reduce((a, x) => a + (Number(x.impuesto_total) || 0), 0))),
    celda('Corresponde al municipio (70 %)', gs(cs.reduce((a, x) => a + (Number(x.impuesto_municipal_70) || 0), 0)))
  ].join('') : celda('Liquidación', '<span class="status-badge status-alert">El lote no figura en la liquidación DNIT 2026</span>');
  $('il-construcciones').innerHTML = filasC.length ? filasC.map(r => `<tr><td class="col-lead">${esc(r.origen)}</td><td class="col-num">${n1(r.techo)}</td><td class="col-num">${n1(r.cubierta)}</td><td class="col-num">${esc(r.pisos)}</td><td class="col-num">${n1(r.construido)}</td></tr>`).join('')
    : '<tr><td colspan="5">Sin construcciones medidas (mapa ni relevamientos) para este lote.</td></tr>';
  $('il-comparacion').innerHTML = [
    celda('Construido medido', hayMedicion ? `${n1(construido)} m²${fuenteMedicion}` : 'Sin medida'),
    celda('Declarado en la liquidación', edifDnit == null ? '—' : `${n1(edifDnit)} m²`),
    celda('m² a completar', edifDnit == null ? '—' : !hayMedicion ? 'Sin medida' : faltante > 0 ? `<span class="il-mal">${n1(faltante)} m²</span>` : '<span class="il-ok">0 m²</span>')
  ].join('');

  // POUT (Área Metropolitana): zona, norma del catálogo y afectaciones. La sección solo aparece si el lote está en un POUT cargado.
  $('il-pout-sec').classList.toggle('il-oculto', !pout?.dentro_pout_ama);
  if (pout?.dentro_pout_ama) {
    const z = pout.zona, nm = pout.norma, lista = a => (a?.length ? a.map(esc).join(', ') : '—');
    $('il-pout').innerHTML = [
      celda('Municipio (POUT)', esc(z.municipio)), celda('Zona', `${esc(z.zona)}${pout.codigo ? ` (${esc(pout.codigo)})` : ''}`),
      celda('Categoría', `<span class="il-pout-color" data-color="${esc(z.color)}"></span>${esc(z.categoria)}`),
      ...(nm ? [celda('Altura máxima', esc(nm.altura || '—')), celda('FOS / FOT', `${esc(nm.tasa_ocupacion || '—')} / ${esc(nm.edificabilidad || '—')}`), celda('Retiros', esc(nm.retiros || '—')),
        celda('Usos permitidos', lista(nm.uso_permitido)), celda('Usos condicionados', lista(nm.uso_condicionado)), celda('Usos no permitidos', lista(nm.usos_no_permitidos))]
        : [celda('Norma', '<span class="status-badge status-pending">Ver ordenanza del municipio</span>')]),
      celda('Afectaciones', pout.afectaciones.length ? pout.afectaciones.map(a => `<span class="status-badge status-alert">${esc(a.tipo)}${a.distancia_m != null ? ` · ${a.distancia_m} m` : ''}</span>`).join(' ') : '<span class="status-badge status-ok">Sin afectaciones registradas</span>')
    ].join('');
    $('il-pout').querySelectorAll('.il-pout-color').forEach(e => { e.style.background = e.dataset.color; });
    $('il-pout-fuente').textContent = pout.fuente;
  }
  const checks = verificaciones(actividad, { urbano, area: m.area, ladoMax: Math.max(...m.lados.map(l => l.largo)), edifDnit, construido, faltante,
    tieneCuenta: cs.length > 0, esRural: c0?.tipo === 'rural', superficieDeclarada: superficieDnit });
  const clase = { Conforme: 'status-ok', Observado: 'status-alert', Verificar: 'status-pending' };
  $('il-checks').innerHTML = checks.map(c => `<tr><td class="col-lead">${esc(c.item)}</td><td class="col-center"><span class="status-badge ${clase[c.resultado]}">${c.resultado}</span></td><td>${esc(c.detalle)}</td></tr>`).join('');
  $('il-act-nota').textContent = `${checks.filter(c => c.resultado === 'Conforme').length} conformes · ${checks.filter(c => c.resultado === 'Observado').length} observadas · ${checks.filter(c => c.resultado === 'Verificar').length} a verificar`;
  $('il-pie').textContent = `Informe de referencia · ${ctacte} · generado ${new Date().toLocaleString('es-PY')} · Fuentes: SNC (catastro.gov.py), DNIT (liquidación 2026), © colaboradores de OpenStreetMap (ODbL).`;
  $('il-informe').classList.remove('il-oculto');
  document.title = `Informe ${ctacte} · ${ACTIVIDADES[actividad]}`;

  // Mapa: lote resaltado, parcelario SNC de fondo y edificios del lote.
  const L = window.L;
  if (!mapa) mapa = L.map('il-mapa', { zoomControl: true, attributionControl: true });
  mapa.eachLayer(l => mapa.removeLayer(l));
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(mapa);
  L.tileLayer.wms('https://www.catastro.gov.py/geoserver/ows', { layers: 'snc:parcelas_activas', format: 'image/png', transparent: true, version: '1.1.1',
    crs: L.extend({}, L.CRS.EPSG4326, { code: 'CRS:84' }), opacity: 0.6, maxZoom: 21, attribution: 'Catastro © SNC' }).addTo(mapa);
  const lote = L.geoJSON(f, { style: { color: '#b91c1c', weight: 3, fillOpacity: 0.12 } }).addTo(mapa);
  if (edificiosParcela.length) L.geoJSON({ type: 'FeatureCollection', features: edificiosParcela }, { style: f => f.properties._porcion ? (f.properties._estado === 'pendiente' ? { color: '#b45309', weight: 2, dashArray: '4 3', fillColor: '#f59e0b', fillOpacity: 0.25 } : { color: '#b45309', weight: 2, dashArray: '2 2', fillColor: '#f59e0b', fillOpacity: 0.35 }) : { color: '#b45309', weight: 1.5, fillColor: '#f59e0b', fillOpacity: 0.5 } }).addTo(mapa);
  mapa.fitBounds(lote.getBounds(), { maxZoom: 19, padding: [30, 30] });
  setTimeout(() => mapa.invalidateSize(), 50);
  $('il-estado').textContent = '';
  history.replaceState(null, '', `?ref=${encodeURIComponent($('il-ref').value)}&act=${actividad}${p.dpto ? `&dpto=${p.dpto}&dist=${p.dist}` : ''}`);
  // Base vinculada: fija la clave del terreno (ref tal cual se buscó) + TODO el crudo y lo procesado.
  // Nada queda fuera: payload DNIT completo (todas las cuentas con historial/fuente/actualizacion),
  // props SNC completas, geometría, edificios/relevamientos, POUT, verificaciones y diferencias.
  const refBusqueda = String($('il-ref').value || '').trim();
  const ladosMax = m.lados.length ? Math.max(...m.lados.map(l => l.largo)) : null;
  loteActual = {
    dpto: String(p.dpto || ''), dist: p.dist, ref: refBusqueda || ctacte,
    ctacte: ctacte || null, padron: p.padron ?? c0?.padron ?? null, finca: p.finca ?? null,
    objectid: p.objectid ?? null, zona: p.zona ?? null, manzana: p.mz ?? null, lote: p.lote ?? null,
    departamento: c0?.departamento ?? null, distrito: c0?.distrito ?? null,
    ccatastral: p.ccatastral ?? null, clave_snc: p.clave_comparacion ?? null, matricula: p.nro_matricula ?? null,
    actividad, superficie_snc: superficieSnc, superficie_dnit: superficieDnit,
    perimetro: m.perimetro, centro_e: centro[0], centro_n: centro[1],
    centro_lat: centroGeo[1], centro_lng: centroGeo[0],
    lado_max: ladosMax, n_lados: m.lados.length, lados: m.lados, urbano,
    geometria: f.geometry || null,
    // DNIT crudo completo, tal cual devolvió /api/v3/dnit/cuenta (cuentas + aviso + fuente).
    dnit_payload: dnit || null,
    dnit_cuentas: cs,
    dnit_resumen_json: {
      cuentas: cs.length, ctacte,
      impuesto_total: cs.reduce((a, x) => a + (Number(x.impuesto_total) || 0), 0),
      impuesto_municipal_70: cs.reduce((a, x) => a + (Number(x.impuesto_municipal_70) || 0), 0),
      valor_tierra: cs.every(x => x.valor_tierra == null && x.valor_edificado == null) ? null : cs.reduce((a, x) => a + (Number(x.valor_tierra) || 0), 0),
      valor_edificado: cs.every(x => x.valor_tierra == null && x.valor_edificado == null) ? null : cs.reduce((a, x) => a + (Number(x.valor_edificado) || 0), 0),
      valor_oficial: cs.reduce((a, x) => a + (Number(x.valor_oficial) || 0), 0),
      edif_m2: edifDnit, superficie_dnit_m2: superficieDnit,
    },
    // SNC: TODAS las properties de la parcela oficial (no solo las mostradas).
    snc_props: p,
    // Procesados: todo lo calculado por el informe para que quede en la base.
    procesados: {
      actividad, ctacte, municipio,
      superficie_snc: superficieSnc, superficie_dnit: superficieDnit,
      dif_superficie_m2: difSuperficie, dif_superficie_pct: difPct, tol_superficie_m2: tolSuperficie,
      estado_superficie: estadoSuperficie, estado_minimo: estadoMinimo, estado_global: estadoGlobal,
      etiqueta_global: etiquetaGlobal, observacion_superficie: observacion,
      perimetro: m.perimetro, lado_max: ladosMax, n_lados: m.lados.length,
      centro_utm: centro, centro_geo: centroGeo, urbano,
      impuesto_total: cs.reduce((a, x) => a + (Number(x.impuesto_total) || 0), 0),
      impuesto_municipal_70: cs.reduce((a, x) => a + (Number(x.impuesto_municipal_70) || 0), 0),
      valor_tierra: cs.every(x => x.valor_tierra == null && x.valor_edificado == null) ? null : cs.reduce((a, x) => a + (Number(x.valor_tierra) || 0), 0),
      valor_edificado: cs.every(x => x.valor_tierra == null && x.valor_edificado == null) ? null : cs.reduce((a, x) => a + (Number(x.valor_edificado) || 0), 0),
      valor_oficial: cs.reduce((a, x) => a + (Number(x.valor_oficial) || 0), 0),
      construido_m2: construido, faltante_m2: faltante, edif_dnit_m2: edifDnit,
      hay_medicion: hayMedicion, fuente_medicion: fuenteMedicion, hay_porcion: hayPorcion,
      construcciones: filasC,
      edificios_parcela: edificiosParcela.map(e => e.properties),
      edificios_sin_asignar: sinAsignar.map(e => e.properties),
      sin_asignar_techo_m2: sinAsignarTecho, sin_asignar_cubierta_m2: sinAsignarCub,
      avisos_division: avisosDivision,
      relevamientos: relevs,
      verificaciones: checks,
      pout: pout?.dentro_pout_ama ? pout : null,
      ...(cs.length ? {} : { dnit_sin_cuenta: 'El lote no figura en la liquidación DNIT 2026' }),
    },
  };
  cargarVinculado();
  // Auto-guardado de la ficha completa si hay sesión de funcionario (sin observación).
  if (tokenLote()) guardarFichaCompleta(false).catch(() => {});
}

/**
 * @typedef {object} Parcela
 * @property {Record<string, any>} properties
 */

/**
 * Elige la parcela de una búsqueda. Solo se genera el informe cuando la referencia es única o cuando
 * un solo resultado cae en el distrito solicitado; con varias en ese distrito no se adivina el polígono.
 * @param {Parcela[]} fs
 * @param {{dpto?: string, dist?: number|string} | null} [preferido]
 * @returns {{estado: 'unico'|'varias'|'ninguno', feature?: Parcela, features?: Parcela[], enAmbito?: Parcela[]}}
 */
export function elegirParcela(fs = [], preferido = null) {
  if (!fs.length) return { estado: 'ninguno' };
  if (fs.length === 1) return { estado: 'unico', feature: /** @type {Parcela} */ (fs[0]) };
  if (preferido?.dpto && preferido.dist != null) {
    const enAmbito = fs.filter(f => String(f.properties?.dpto) === String(preferido.dpto) && String(f.properties?.dist) === String(preferido.dist));
    if (enAmbito.length === 1) return { estado: 'unico', feature: /** @type {Parcela} */ (enAmbito[0]) };
    return { estado: 'varias', features: fs, enAmbito };
  }
  return { estado: 'varias', features: fs, enAmbito: [] };
}

async function buscar(ref, actividad, preferido) {
  $('il-lista').innerHTML = ''; $('il-estado').textContent = 'Buscando el lote en el catastro oficial…';
  try {
    await cargarAmbito();
    // Sin ámbito de sesión, el distrito de la referencia pedida acota la búsqueda (así no se cruza con otra parcela).
    const ambito = window.SNCAmbito || (preferido?.dpto && preferido.dist != null ? { dpto: preferido.dpto, dist: preferido.dist } : null);
    const extra = ambito?.dpto && ambito.dist != null ? `&dpto=${encodeURIComponent(ambito.dpto)}&dist=${encodeURIComponent(ambito.dist)}` : '';
    const fc = await pedir(`/api/v3/oficial/buscar?q=${encodeURIComponent(ref)}${extra}`);
    const fs = fc.features || [];
    if (!fs.length) { $('il-estado').textContent = 'No se encontró esa referencia en el catastro oficial.'; return; }
    const { estado, feature } = elegirParcela(fs, preferido);
    if (estado === 'unico') return generar(feature, actividad);
    const total = Number.isFinite(fc.total) ? fc.total : fs.length;
    const vista = fs.slice(0, 20);
    const mas = total > vista.length ? ` (se muestran los primeros ${vista.length})` : '';
    $('il-estado').textContent = `${total} lotes coinciden con esa referencia${mas}: elija el suyo. Si es rural, escriba el padrón (ej.: «Padrón 16141»).`;
    // Al elegir, la referencia queda única para que el informe se pueda refrescar o compartir.
    const referenciaUnica = (f) => {
      const p = f.properties || {};
      if (p.padron) return `padrón ${p.padron}`;
      if (p.zona != null && p.mz != null && p.lote != null) return `${p.dpto}-${p.dist}-${p.zona}-${p.mz}-${p.lote}`;
      return null;
    };
    $('il-lista').innerHTML = vista.map((f, i) => {
      const p = f.properties;
      const base = etiquetaCtaCte(p);
      const extraPadron = p.padron && !base.includes(`Padrón ${p.padron}`) ? ` · Padrón ${esc(p.padron)}` : '';
      const enElDistrito = preferido && String(p.dpto) === String(preferido.dpto) && String(p.dist) === String(preferido.dist);
      return `<button type="button" data-i="${i}">Dpto. ${esc(p.dpto)} · Distrito ${esc(p.dist)} · ${esc(base)}${extraPadron}${p.finca ? ` · Finca ${esc(p.finca)}` : ''}${enElDistrito ? ' · <b>su distrito</b>' : ''}</button>`;
    }).join('');
    $('il-lista').querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
      const f = fs[Number(b.dataset.i)];
      const r = referenciaUnica(f);
      if (r) $('il-ref').value = r;
      $('il-lista').innerHTML = '';
      generar(f, actividad);
    }));
  } catch (e) { $('il-estado').textContent = e.message; }
}

if (typeof document !== 'undefined') {
  $('il-form').addEventListener('submit', (e) => { e.preventDefault(); buscar($('il-ref').value.trim(), $('il-act').value); });
  $('il-obs-form')?.addEventListener('submit', guardarObsVinculada);
  $('il-ficha-guardar')?.addEventListener('click', async () => {
    const btn = $('il-ficha-guardar');
    if (btn) btn.disabled = true;
    try { await guardarFichaCompleta(true); }
    catch (e) { const m = $('il-obs-msg'); if (m) m.textContent = `No se pudo guardar la ficha: ${e.message || e}. Iniciá sesión como funcionario del municipio.`; }
    finally { if (btn) btn.disabled = false; }
  });
  $('btn-imprimir').addEventListener('click', () => window.print());
  const u = new URLSearchParams(location.search);
  if (u.get('act') && ACTIVIDADES[u.get('act')]) $('il-act').value = u.get('act');
  if (u.get('ref')) { $('il-ref').value = u.get('ref'); buscar(u.get('ref'), $('il-act').value, u.get('dpto') ? { dpto: u.get('dpto'), dist: u.get('dist') } : null); }
}
