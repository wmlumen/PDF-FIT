#!/usr/bin/env node
/**
 * Genera un estado de cuenta FICTICIO para las cuentas corrientes catastrales de un distrito.
 *
 * Por qué hace falta inventarlo: las planillas que publica la DNIT traen la liquidación del ejercicio
 * (valor fiscal e impuesto) pero no el propietario ni el estado de pago. Para diseñar y probar el
 * circuito de cobro municipal hace falta ese dato, y acá se simula de forma declarada.
 *
 * Lo real que se usa: la Cta. Cte. / padrón, el impuesto del ejercicio y la geometría de la parcela
 * (data/parcelario/<DPTO>_<DIST>.geojson, ya vinculado a la DNIT por scripts/snc-parcelario.mjs).
 * Lo inventado: el contribuyente, la fecha y el monto del último pago, y por lo tanto la deuda.
 *
 * Uso:
 *   node scripts/morosidad-ficticia.mjs                                   # Piribebuy (D-12), todas las cuentas
 *   node scripts/morosidad-ficticia.mjs --dpto D --dist 12 --cantidad 900
 *   node scripts/morosidad-ficticia.mjs --semilla 7 --salida data/morosidad_ficticia.json
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import proj4 from 'proj4';
import { createRequire } from 'node:module';
import { estadoDeCuenta, BANDAS } from '../morosidadEscala.js';

const require = createRequire(import.meta.url);

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d; };

const DPTO = String(opt('dpto', 'D')).toUpperCase();
const DIST = Number(opt('dist', 12));
const CANTIDAD = opt('cantidad') ? Number(opt('cantidad')) : Infinity;   // por defecto, todas
const SEMILLA = Number(opt('semilla', 2026));
const EJERCICIO = Number(opt('ejercicio', 2026));
const HOY = new Date(opt('hoy', '2026-12-10') + 'T00:00:00Z');
const SALIDA = join(RAIZ, opt('salida', 'data/morosidad_ficticia.json'));
const UTM = '+proj=utm +zone=21 +south +datum=WGS84 +units=m +no_defs';

// ─── azar reproducible, sembrado POR CUENTA ─────────────────────────────────────────────────────
// La semilla sale de la clave catastral, no de la posición en el recorrido. Así una parcela saca
// siempre el mismo historial ficticio, se genere el distrito entero o una muestra de 600, y la
// ficha del terreno nunca cambia de estado entre una corrida y otra.
function semillaDe(clave) {
  let h = 2166136261 ^ SEMILLA;                       // FNV-1a
  const t = String(clave);
  for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function azar(clave) {
  let s = semillaDe(clave);
  return () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
let rnd = azar('inicial');
const entre = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const elegir = xs => xs[Math.floor(rnd() * xs.length)];

// ─── contribuyentes inventados ──────────────────────────────────────────────────────────────────
// Los documentos llevan el prefijo FIC- a propósito: ninguna cédula paraguaya real tiene esa forma,
// así que un dato de prueba no puede confundirse nunca con una persona de verdad.
const NOMBRES = ['Ana', 'Carlos', 'María', 'José', 'Lucía', 'Ramón', 'Gloria', 'Óscar', 'Mirta', 'Julio', 'Rosa', 'Hugo', 'Elsa', 'Víctor', 'Nidia', 'Blas', 'Teresa', 'Aníbal', 'Fátima', 'Derlis'];
const APELLIDOS = ['Giménez', 'Villalba', 'Ayala', 'Benítez', 'Ortiz', 'Riveros', 'Cáceres', 'Duarte', 'Espínola', 'Fretes', 'Galeano', 'Insfrán', 'Jara', 'López', 'Martínez', 'Núñez', 'Ocampos', 'Paredes', 'Quiñónez', 'Samaniego'];
const RAZONES = ['Agropecuaria {A} S.A.', 'Inmobiliaria {A} S.R.L.', 'Comercial {A} e Hijos', 'Estancia {A} S.A.', 'Constructora {A} S.R.L.'];

function contribuyente() {
  const juridica = rnd() < 0.12;
  if (juridica) {
    const nombre = elegir(RAZONES).replace('{A}', elegir(APELLIDOS));
    return { nombre, tipo: 'jurídica', documento: `FIC-RUC-${entre(80000000, 89999999)}-${entre(0, 9)}`, telefono: `FIC-09${entre(70, 99)}-${entre(100000, 999999)}` };
  }
  return {
    nombre: `${elegir(NOMBRES)} ${elegir(APELLIDOS)} ${elegir(APELLIDOS)}`,
    tipo: 'física',
    documento: `FIC-${String(1000000 + entre(0, 8999999)).padStart(7, '0')}`,
    telefono: `FIC-09${entre(70, 99)}-${entre(100000, 999999)}`
  };
}

// ─── reparto de la cartera (suma 100) ───────────────────────────────────────────────────────────
// Elegido para que las cuatro bandas de la escala tengan volumen suficiente como para probar
// las tablas de control; no pretende reflejar la morosidad real de ningún municipio.
const REPARTO = [
  { atraso: 0, peso: 38 },   // verde
  { atraso: 1, peso: 22 },   // azul
  { atraso: 2, peso: 10 },   // ámbar
  { atraso: 3, peso: 9 },
  { atraso: 4, peso: 7 },
  { atraso: 5, peso: 6 },
  { atraso: 6, peso: 4 },    // rojo: ya hay ejercicios en el límite
  { atraso: 7, peso: 2 },
  { atraso: 9, peso: 2 }
];
const TOTAL_PESO = REPARTO.reduce((a, x) => a + x.peso, 0);
function atrasoSorteado() {
  let r = rnd() * TOTAL_PESO;
  for (const x of REPARTO) { r -= x.peso; if (r <= 0) return x.atraso; }
  return 0;
}

/** Fecha irregular dentro de un año: cualquier día, no el cierre del ejercicio. */
function fechaIrregular(anio) {
  const mes = entre(0, 11), dia = entre(1, 28);
  return new Date(Date.UTC(anio, mes, dia)).toISOString().slice(0, 10);
}

const centroide = coords => {
  let sx = 0, sy = 0, n = 0;
  const rec = c => { if (typeof c[0] === 'number') { sx += c[0]; sy += c[1]; n++; } else c.forEach(rec); };
  rec(coords);
  return n ? [sx / n, sy / n] : null;
};

// ─── generación ─────────────────────────────────────────────────────────────────────────────────
const archivo = join(RAIZ, 'data', 'parcelario', `${DPTO}_${DIST}.geojson`);
if (!existsSync(archivo)) {
  console.error(`No está el parcelario ${DPTO}_${DIST}.geojson. Bajalo con: node scripts/snc-parcelario.mjs --dpto ${DPTO} --dist ${DIST}`);
  process.exit(1);
}
console.log(`Leyendo ${archivo}…`);
const fc = JSON.parse(readFileSync(archivo, 'utf8'));

/**
 * Valor de la tierra y de lo edificado, desde la base DNIT. El parcelario del SNC trae esos campos
 * en cero para Piribebuy, y sin ellos no se puede decidir si la parcela es un baldío (ley 125/91,
 * art. 69: mejoras por debajo del 10 % del valor de la tierra). Si la base no está, se sigue sin la
 * categoría de baldío en vez de inventarla.
 */
async function valoresDnit() {
  const ruta = join(RAIZ, 'data', 'dnit_cuentas.sqlite');
  if (!existsSync(ruta)) { console.log('  (sin data/dnit_cuentas.sqlite: no se podrá clasificar baldíos)'); return new Map(); }
  const sqlite3 = require('sqlite3');
  const db = new sqlite3.Database(ruta, sqlite3.OPEN_READONLY);
  const filas = await new Promise((ok, mal) => db.all(
    'SELECT ctacte, valor_tierra, valor_edificado, superf_edif_total FROM cuentas_urbanas WHERE vigente = 1 AND cod_dpto = ? AND cod_distrito = ?',
    [DPTO, DIST], (e, r) => (e ? mal(e) : ok(r))));
  db.close();
  console.log(`  ${filas.length} cuentas urbanas de la DNIT con valor de tierra y edificado.`);
  return new Map(filas.map(f => [f.ctacte, f]));
}
const VALORES = await valoresDnit();

// Solo parcelas con geometría y con impuesto liquidado: sin eso no hay deuda que simular ni dónde pintarla.
const aptas = fc.features.filter(f => f.geometry && Number(f.properties?.dnit_impuesto) > 0);
console.log(`${fc.features.length} parcelas, ${aptas.length} con impuesto DNIT liquidado.`);

// Por defecto van todas. Con --cantidad se recorta parejo a lo largo del archivo, para que la
// muestra quede repartida por todo el distrito y no concentrada en una esquina.
let muestra = aptas;
if (Number.isFinite(CANTIDAD) && CANTIDAD < aptas.length) {
  const paso = Math.max(1, Math.floor(aptas.length / CANTIDAD));
  muestra = [];
  for (let i = 0; i < aptas.length && muestra.length < CANTIDAD; i += paso) muestra.push(aptas[i]);
}

const cuentas = muestra.map((f, i) => {
  const p = f.properties;
  const urbano = p.zona != null && p.mz != null && p.lote != null;
  const ctacte = urbano
    ? `${String(p.zona).padStart(2, '0')}${String(p.mz).padStart(4, '0')}-${String(p.lote).padStart(2, '0')}/00-000`
    : null;
  // Clave estable de la parcela: de acá sale todo el historial inventado de esta cuenta.
  rnd = azar(`${DPTO}|${DIST}|${ctacte || `padron:${p.padron ?? p.dnit_padron}`}|${p.id_parcela}`);
  const dnit = ctacte ? VALORES.get(ctacte) : null;
  const anual = Math.round(Number(p.dnit_impuesto));
  const atraso = atrasoSorteado();
  const ultimoPagado = atraso === 0 ? EJERCICIO : EJERCICIO - atraso;

  // Último pago registrado. Si fue parcial se imputa al ejercicio siguiente al último cubierto, y
  // la fecha nunca puede ser anterior a ese ejercicio: no se paga un impuesto antes de que exista.
  const parcial = rnd() < 0.18;
  const imputado = ultimoPagado + (parcial ? 1 : 0);
  // Un pago a cuenta sobre deuda vieja se hace cuando el contribuyente pasa por la caja, no en el
  // año del ejercicio. Ese caso es el que de verdad interrumpe la prescripción (art. 165, inc. 4),
  // así que la mitad de los pagos parciales de cuentas atrasadas son recientes.
  const aCuentaReciente = parcial && atraso >= 2 && rnd() < 0.5;
  const anioPago = aCuentaReciente
    ? EJERCICIO - entre(0, 2)
    : Math.min(EJERCICIO, imputado + (rnd() < 0.55 ? 0 : 1));
  const debido = anual;
  const pagado = parcial ? Math.round(debido * (0.2 + rnd() * 0.5)) : debido;

  const fechaPago = fechaIrregular(anioPago);
  const persona = contribuyente();
  const utm = centroide(f.geometry.coordinates);
  const [lng, lat] = utm ? proj4(UTM, 'EPSG:4326', utm).map(v => Math.round(v * 1e6) / 1e6) : [null, null];

  const base = {
    id: `FIC-${DPTO}${DIST}-${String(i + 1).padStart(5, '0')}`,
    ficticio: true,
    dpto: DPTO,
    dist: DIST,
    distrito: p.distrito || 'PIRIBEBUY',
    id_parcela: p.id_parcela ?? null,
    tipo: urbano ? 'urbano' : 'rural',
    ctacte,
    padron: p.padron ?? p.dnit_padron ?? null,
    finca: p.finca ?? null,
    zona: p.zona ?? null,
    manzana: p.mz ?? null,
    lote: p.lote ?? null,
    superficie_m2: Number(p.snc_sup_m2 ?? p.superficie_tierra) || null,
    valor_fiscal: Math.round(Number(p.dnit_valor_oficial) || 0),
    // Para clasificar la parcela según la ley (baldío por el art. 69, gran extensión por el art. 71).
    valor_tierra: Math.round(Number(dnit?.valor_tierra ?? p.valor_tierra) || 0),
    valor_edificado: Math.round(Number(dnit?.valor_edificado ?? p.valor_edificado) || 0),
    edificado_m2: Number(dnit?.superf_edif_total ?? p.superficie_edificado) || 0,
    hectareas: Number(p.dnit_ha ?? p.hectareas) || 0,
    impuesto_anual: anual,
    contribuyente: persona,
    ultimo_pago: {
      fecha: fechaPago,
      ejercicio_cubierto: parcial ? null : ultimoPagado,
      ejercicio_imputado: imputado,
      monto_que_debia_abonar: debido,
      monto_abonado: parcial ? pagado : debido,
      parcial,
      // Art. 165, inc. 4: el pago parcial interrumpe la prescripción y hace correr un término nuevo.
      interrumpe_prescripcion: parcial
    },
    // La fecha de la interrupción entra en el cálculo: corre el vencimiento de todos los ejercicios
    // impagos a cinco años de ese día (morosidadEscala.js).
    interrumpe_prescripcion_el: parcial ? fechaPago : null,
    ultimo_ejercicio_pagado: atraso === 0 ? EJERCICIO : ultimoPagado,
    ejercicio_desde: EJERCICIO - 9,
    lat,
    lng
  };
  return base;
});

// El estado (deuda, banda, prescripción) NO se guarda en el archivo: con el distrito entero lo
// triplicaría, y se recalcula en el servidor con morosidadEscala.js, que es la única fuente de la
// escala. Acá se calcula solo para el resumen y para el informe de consola.
const estados = cuentas.map(c => estadoDeCuenta(c, { hoy: HOY, ejercicioActual: EJERCICIO }));
const porBanda = Object.fromEntries(BANDAS.map(b => [b.clave, estados.filter(e => e.banda === b.clave).length]));
const suma = k => estados.reduce((a, e) => a + (e[k] || 0), 0);

const salida = {
  aviso: 'DATOS FICTICIOS. Las cuentas corrientes, el impuesto y la geometría provienen de fuentes públicas (DNIT y SNC); el contribuyente, las fechas de pago y la deuda son inventados para probar el circuito de cobro. No representan la situación tributaria de ninguna persona real.',
  generado_en: new Date().toISOString(),
  generado_por: 'scripts/morosidad-ficticia.mjs',
  semilla: SEMILLA,
  ejercicio: EJERCICIO,
  fecha_corte: HOY.toISOString().slice(0, 10),
  ambito: { dpto: DPTO, dist: DIST, distrito: cuentas[0]?.distrito || null },
  fuentes: {
    cuentas_y_liquidacion: 'DNIT — planillas de liquidación del Impuesto Inmobiliario (data/dnit_cuentas.sqlite)',
    geometria: `SNC — parcelario oficial (data/parcelario/${DPTO}_${DIST}.geojson)`,
    inventado: 'contribuyente, documento, teléfono, fecha y monto del último pago'
  },
  marco_legal: {
    prescripcion: 'Ley 125/91, art. 164: 5 años desde el 1° de enero del año siguiente al del vencimiento',
    interrupcion: 'Ley 125/91, art. 165',
    suspension: 'Ley 125/91, art. 166',
    mora: 'Ley 125/91, art. 171 (multa 4–14 % e interés mensual). Para el inmobiliario municipal rige la ordenanza tributaria del municipio: acá es estimación',
    reparto: 'Constitución Nacional, art. 169: 70 % para el municipio'
  },
  resumen: {
    cuentas: cuentas.length,
    por_banda: porBanda,
    deuda_total: suma('deuda_total'),
    deuda_exigible: suma('deuda_exigible'),
    deuda_prescripta: suma('deuda_prescripta'),
    perdida_municipal: suma('perdida_municipal')
  },
  escala: BANDAS.map(b => ({ clave: b.clave, etiqueta: b.etiqueta, color: b.color, nombre_color: b.nombreColor, accion: b.accion, descripcion: b.descripcion })),
  cuentas
};

mkdirSync(dirname(SALIDA), { recursive: true });
writeFileSync(SALIDA, JSON.stringify(salida));
const gs = v => Number(v).toLocaleString('es-PY');
console.log(`\n${SALIDA}`);
console.log(`  ${cuentas.length} cuentas ficticias · ejercicio ${EJERCICIO} · corte ${salida.fecha_corte}`);
for (const b of BANDAS) console.log(`  ${b.nombreColor.padEnd(6)} ${String(porBanda[b.clave]).padStart(4)}  ${b.etiqueta}`);
console.log(`  deuda total      Gs ${gs(salida.resumen.deuda_total)}`);
console.log(`  exigible         Gs ${gs(salida.resumen.deuda_exigible)}`);
console.log(`  ya prescripta    Gs ${gs(salida.resumen.deuda_prescripta)}  (perdido para el municipio: Gs ${gs(salida.resumen.perdida_municipal)})`);
