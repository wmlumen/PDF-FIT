/**
 * Cartera de cuentas corrientes catastrales con mora FICTICIA (data/morosidad_ficticia.json).
 *
 * El archivo lo arma scripts/morosidad-ficticia.mjs sobre cuentas e impuestos reales de la DNIT y
 * geometría real del SNC, pero el contribuyente, las fechas de pago y la deuda son inventados.
 * Todo lo que devuelve este módulo va rotulado con `ficticio: true` y con el aviso del archivo, para
 * que ninguna pantalla lo muestre como si fuera la situación tributaria de una persona real.
 *
 * Solo lectura, en memoria. Módulo de backend (Node).
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BANDAS, ACCIONES, urgencia, ANIOS_PRESCRIPCION, estadoDeCuenta, historialCompleto, categoriasDe, CATEGORIAS_LEY, EXENCIONES_LEY } from './morosidadEscala.js';

const RAIZ = dirname(fileURLToPath(import.meta.url));
const RUTA = process.env.MOROSIDAD_JSON || join(RAIZ, 'data', 'morosidad_ficticia.json');
const LIMITE_MAX = 2000;

class ErrorMorosidad extends Error { constructor(m, status = 400) { super(m); this.status = status; } }

let cache = null;
function datos() {
  if (!existsSync(RUTA)) {
    throw new ErrorMorosidad('La cartera ficticia todavía no fue generada (node scripts/morosidad-ficticia.mjs)', 503);
  }
  const mtime = statSync(RUTA).mtimeMs;
  if (cache && cache.mtime === mtime) return cache.json;
  const json = JSON.parse(readFileSync(RUTA, 'utf8'));
  // El archivo guarda la cuenta, no su estado: la deuda y la banda se calculan acá con
  // morosidadEscala.js, para que cambiar la escala no obligue a regenerar el distrito entero.
  // Se calcula una sola vez por cuenta y queda memorizado junto al JSON en caché.
  const hoy = new Date(`${json.fecha_corte}T00:00:00Z`);
  for (const c of json.cuentas) {
    if (!c.estado) c.estado = estadoDeCuenta(c, { hoy, ejercicioActual: json.ejercicio });
  }
  cache = { mtime, json };
  return json;
}

/** Recarga en la próxima consulta (lo usan las pruebas). */
export function olvidar() { cache = null; }

const norm = v => String(v ?? '').trim().toUpperCase();

function enAmbito(c, { dpto, dist }) {
  if (dpto && norm(c.dpto) !== norm(dpto)) return false;
  if (dist != null && dist !== '' && Number(c.dist) !== Number(dist)) return false;
  return true;
}

/**
 * Referencia que entiende el informe municipal del lote (mismo formato que catastroOficialUI.refInforme):
 * urbano por dpto-dist-zona-manzana-lote; rural por finca y padrón, que juntos sí identifican la parcela.
 */
function refInforme(c) {
  if (c.zona != null && c.manzana != null && c.lote != null) return `${c.dpto}-${c.dist}-${c.zona}-${c.manzana}-${c.lote}`;
  if (c.finca != null) return `finca ${c.finca} dist ${c.dist}${c.padron != null ? ` padrón ${c.padron}` : ''}`;
  if (c.padron != null) return `padrón ${c.padron}`;
  return null;
}

/** Fila corta para las tablas de control: sin el detalle ejercicio por ejercicio. */
function fila(c) {
  const e = c.estado;
  return {
    ficticio: true,
    id: c.id,
    tipo: c.tipo,
    cuenta: c.ctacte || (c.padron != null ? `Padrón ${c.padron}` : '—'),
    ctacte: c.ctacte,
    padron: c.padron,
    finca: c.finca,
    id_parcela: c.id_parcela,
    ref_informe: refInforme(c),
    dpto: c.dpto,
    dist: c.dist,
    contribuyente: c.contribuyente.nombre,
    documento: c.contribuyente.documento,
    telefono: c.contribuyente.telefono,
    tipo_contribuyente: c.contribuyente.tipo,
    valor_fiscal: c.valor_fiscal,
    impuesto_anual: c.impuesto_anual,
    ultimo_pago_fecha: c.ultimo_pago.fecha,
    ultimo_pago_monto: c.ultimo_pago.monto_abonado,
    ultimo_pago_debia: c.ultimo_pago.monto_que_debia_abonar,
    ultimo_pago_parcial: c.ultimo_pago.parcial,
    ultimo_ejercicio_pagado: c.ultimo_ejercicio_pagado,
    anios_atraso: e.anios_atraso,
    banda: e.banda,
    banda_etiqueta: e.banda_etiqueta,
    color: e.color,
    accion_sugerida: e.accion_sugerida,
    deuda_total: e.deuda_total,
    deuda_exigible: e.deuda_exigible,
    deuda_prescripta: e.deuda_prescripta,
    ejercicios_prescriptos: e.ejercicios_prescriptos,
    prescribe_el: e.prescribe_el,
    dias_para_prescribir: e.dias_para_prescribir,
    perdida_municipal: e.perdida_municipal,
    en_riesgo_municipal: e.en_riesgo_municipal,
    lat: c.lat,
    lng: c.lng
  };
}

function cabecera(j) {
  return {
    ficticio: true,
    aviso: j.aviso,
    generado_en: j.generado_en,
    ejercicio: j.ejercicio,
    fecha_corte: j.fecha_corte,
    ambito: j.ambito,
    fuentes: j.fuentes,
    marco_legal: j.marco_legal
  };
}

/** Escala completa, para leyendas y para explicar el criterio en pantalla. */
export function escala() {
  return {
    ficticio: true,
    anios_prescripcion: ANIOS_PRESCRIPCION,
    bandas: BANDAS.map(b => ({
      clave: b.clave, etiqueta: b.etiqueta, color: b.color, nombre_color: b.nombreColor,
      desde: b.desde, hasta: Number.isFinite(b.hasta) ? b.hasta : null,
      accion: b.accion, accion_etiqueta: ACCIONES[b.accion]?.etiqueta ?? null,
      accion_detalle: ACCIONES[b.accion]?.detalle ?? null, descripcion: b.descripcion
    })),
    acciones: Object.entries(ACCIONES).map(([clave, a]) => ({ clave, ...a })),
    // Categorías del tributo según la ley: esto no es ficticio, es la ley 125/91.
    categorias_ley: CATEGORIAS_LEY,
    exenciones_ley: EXENCIONES_LEY
  };
}

/** Totales de la cartera por banda y por acción. */
export function resumen(q = {}) {
  const j = datos();
  const cs = j.cuentas.filter(c => enAmbito(c, q));
  const sum = (xs, k) => xs.reduce((a, x) => a + (x.estado[k] || 0), 0);
  const porBanda = BANDAS.map(b => {
    const g = cs.filter(c => c.estado.banda === b.clave);
    return {
      banda: b.clave, etiqueta: b.etiqueta, color: b.color, nombre_color: b.nombreColor, accion: b.accion,
      cuentas: g.length,
      pct: cs.length ? Math.round(g.length * 1000 / cs.length) / 10 : 0,
      deuda_total: sum(g, 'deuda_total'),
      deuda_exigible: sum(g, 'deuda_exigible'),
      deuda_prescripta: sum(g, 'deuda_prescripta')
    };
  });
  // Lo que se pierde si nadie acciona antes del 31 de diciembre: ejercicios que prescriben dentro del año.
  const porPrescribir = cs.filter(c => c.estado.dias_para_prescribir != null && c.estado.dias_para_prescribir <= 365);
  return {
    ...cabecera(j),
    cuentas: cs.length,
    por_banda: porBanda,
    deuda_total: sum(cs, 'deuda_total'),
    deuda_exigible: sum(cs, 'deuda_exigible'),
    deuda_prescripta: sum(cs, 'deuda_prescripta'),
    perdida_municipal: sum(cs, 'perdida_municipal'),
    por_prescribir_12m: {
      cuentas: porPrescribir.length,
      en_riesgo: porPrescribir.reduce((a, c) => a + (c.estado.en_riesgo_municipal || 0), 0)
    }
  };
}

/**
 * Tabla de control. Filtros: banda, accion, texto libre, y días hasta la prescripción.
 * Orden por defecto: urgencia (lo que está por perderse y vale más, primero).
 */
export function cartera(q = {}) {
  const j = datos();
  let cs = j.cuentas.filter(c => enAmbito(c, q));
  if (q.banda) {
    const b = String(q.banda);
    if (!BANDAS.some(x => x.clave === b)) throw new ErrorMorosidad(`banda desconocida: ${b}`);
    cs = cs.filter(c => c.estado.banda === b);
  }
  if (q.accion) {
    const a = String(q.accion);
    if (!ACCIONES[a]) throw new ErrorMorosidad(`acción desconocida: ${a}`);
    // La promoción no es una banda: se ofrece a quien está al día o con un solo ejercicio atrasado.
    cs = a === 'promocion'
      ? cs.filter(c => c.estado.banda === 'al_dia' || c.estado.banda === 'atraso_leve')
      : cs.filter(c => c.estado.accion_sugerida === a);
  }
  if (q.prescribe_en_dias !== undefined && q.prescribe_en_dias !== '') {
    const d = Number(q.prescribe_en_dias);
    if (!Number.isFinite(d)) throw new ErrorMorosidad('prescribe_en_dias debe ser un número');
    cs = cs.filter(c => c.estado.dias_para_prescribir != null && c.estado.dias_para_prescribir <= d);
  }
  if (q.q) {
    const t = norm(q.q);
    cs = cs.filter(c => norm(c.contribuyente.nombre).includes(t) || norm(c.ctacte).includes(t)
      || norm(c.padron).includes(t) || norm(c.finca).includes(t) || norm(c.contribuyente.documento).includes(t));
  }
  const filas = cs.map(fila);
  const orden = String(q.orden || 'urgencia');
  const cmp = {
    urgencia: (a, b) => urgencia(b) - urgencia(a),
    deuda: (a, b) => b.deuda_exigible - a.deuda_exigible,
    prescripcion: (a, b) => (a.dias_para_prescribir ?? 1e9) - (b.dias_para_prescribir ?? 1e9),
    atraso: (a, b) => b.anios_atraso - a.anios_atraso,
    contribuyente: (a, b) => a.contribuyente.localeCompare(b.contribuyente, 'es')
  }[orden];
  if (!cmp) throw new ErrorMorosidad(`orden desconocido: ${orden}`);
  filas.sort(cmp);
  const limite = Math.min(Number(q.limite) || 200, LIMITE_MAX);
  return { ...cabecera(j), orden, total: filas.length, limite, cuentas: filas.slice(0, limite) };
}

/** Estado de cuenta completo de una parcela, para la ficha del terreno. */
export function porParcela(q = {}) {
  const j = datos();
  const claves = ['id_parcela', 'ctacte', 'padron', 'finca', 'id'];
  if (!claves.some(k => q[k] !== undefined && q[k] !== '')) {
    throw new ErrorMorosidad(`Indique alguno de: ${claves.join(', ')}`);
  }
  const c = j.cuentas.find(x => {
    if (q.id && x.id === q.id) return true;
    if (q.id_parcela && Number(x.id_parcela) === Number(q.id_parcela)) return true;
    if (q.ctacte && norm(x.ctacte) === norm(q.ctacte)) return true;
    if (q.padron && x.padron != null && Number(x.padron) === Number(q.padron) && enAmbito(x, q)) return true;
    if (q.finca && x.finca != null && Number(x.finca) === Number(q.finca) && enAmbito(x, q)) return true;
    return false;
  });
  if (!c) return { ...cabecera(j), encontrada: false, cuenta: null };
  // Las categorías del tributo (ley 125/91, Libro II) acompañan al estado de pago: la ficha del
  // terreno necesita las dos cosas, y de qué se le cobra a la parcela no hay nada ficticio.
  return {
    ...cabecera(j), encontrada: true,
    cuenta: {
      ...c, ficticio: true, categorias: categoriasDe(c), ref_informe: refInforme(c),
      historial: historialCompleto(c, { hoy: new Date(`${j.fecha_corte}T00:00:00Z`), ejercicioActual: j.ejercicio })
    }
  };
}

/** Puntos para la capa del visor, con el color de la banda ya resuelto. */
export function geojson(q = {}) {
  const j = datos();
  let cs = j.cuentas.filter(c => enAmbito(c, q) && c.lat != null && c.lng != null);
  if (q.banda) cs = cs.filter(c => c.estado.banda === String(q.banda));
  if (q.minX !== undefined) {
    const n = k => { const v = Number(q[k]); if (!Number.isFinite(v)) throw new ErrorMorosidad(`${k} debe ser un número`); return v; };
    const [minX, minY, maxX, maxY] = ['minX', 'minY', 'maxX', 'maxY'].map(n);
    cs = cs.filter(c => c.lng >= minX && c.lng <= maxX && c.lat >= minY && c.lat <= maxY);
  }
  const limite = Math.min(Number(q.limite) || LIMITE_MAX, LIMITE_MAX);
  return {
    type: 'FeatureCollection',
    ficticio: true,
    aviso: j.aviso,
    fecha_corte: j.fecha_corte,
    total: cs.length,
    features: cs.slice(0, limite).map(c => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [c.lng, c.lat] },
      properties: fila(c)
    }))
  };
}
