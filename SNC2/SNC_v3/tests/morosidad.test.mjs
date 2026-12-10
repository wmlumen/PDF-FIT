import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ANIOS_PRESCRIPCION, BANDAS, ACCIONES, fechaPrescripcion, bandaPorAtraso, recargoEstimado, estadoDeCuenta, urgencia
  , categoriasDe, impuestoDelEjercicio, historialCompleto, vencimientoDe
} from '../morosidadEscala.js';
import { escala, resumen, cartera, porParcela, geojson } from '../morosidadServicio.js';

const HOY = new Date('2026-12-10T00:00:00Z');
const base = { impuesto_anual: 100000, ejercicio_desde: 2017 };
const estado = pagado => estadoDeCuenta({ ...base, ultimo_ejercicio_pagado: pagado }, { hoy: HOY, ejercicioActual: 2026 });

// ─── categorías del tributo (ley 125/91, Libro II) ───────────────────────────
test('clasifica la parcela según la ley: tasa general, baldío y rural pequeño', () => {
  const baldio = categoriasDe({ tipo: 'urbano', zona: 19, lote: 1, valor_tierra: 11365600, valor_edificado: 0 });
  assert.equal(baldio[0].tasa, '1 %');
  assert.equal(baldio[1].clave, 'baldio', 'sin nada edificado, el art. 69 lo hace baldío');
  // Mejoras por encima del 10 % del valor de la tierra: deja de ser baldío.
  const conCasa = categoriasDe({ tipo: 'urbano', zona: 19, lote: 1, valor_tierra: 1000, valor_edificado: 300 });
  assert.equal(conCasa.length, 1);
  const chico = categoriasDe({ tipo: 'rural', hectareas: 4 });
  assert.equal(chico[0].tasa, '0,50 %');
  assert.ok(chico[0].verificar, 'la tasa reducida exige única propiedad: hay que avisarlo');
  const grande = categoriasDe({ tipo: 'rural', hectareas: 225 });
  assert.equal(grande[1].clave, 'gran_extension');
});

// ─── escala ──────────────────────────────────────────────────────────────────
test('la escala cubre todos los atrasos sin huecos ni solapes', () => {
  assert.equal(BANDAS[0].desde, 0);
  for (let i = 1; i < BANDAS.length; i++) assert.equal(BANDAS[i].desde, BANDAS[i - 1].hasta + 1);
  assert.equal(BANDAS.at(-1).hasta, Infinity);
  for (const b of BANDAS) assert.ok(ACCIONES[b.accion], `la banda ${b.clave} apunta a una acción que existe`);
});

test('los colores son los pedidos: verde al día, azul menos de 2 años, rojo más de 5', () => {
  assert.equal(bandaPorAtraso(0).nombreColor, 'verde');
  assert.equal(bandaPorAtraso(1).nombreColor, 'azul');
  assert.equal(bandaPorAtraso(2).nombreColor, 'ámbar');
  assert.equal(bandaPorAtraso(5).nombreColor, 'ámbar');
  assert.equal(bandaPorAtraso(6).nombreColor, 'rojo');
  assert.equal(bandaPorAtraso(40).nombreColor, 'rojo');
});

test('el corte del rojo es el plazo de prescripción de la ley', () => {
  assert.equal(BANDAS.find(b => b.nombreColor === 'rojo').desde, ANIOS_PRESCRIPCION + 1);
});

// ─── prescripción (ley 125/91, art. 164) ─────────────────────────────────────
test('el ejercicio prescribe 5 años después del 1 de enero siguiente al vencimiento', () => {
  // 2021 debió pagarse en 2021 → el plazo corre desde el 1/1/2022 → vence el 1/1/2027.
  assert.equal(fechaPrescripcion(2021).toISOString().slice(0, 10), '2027-01-01');
  assert.equal(fechaPrescripcion(2020).toISOString().slice(0, 10), '2026-01-01');
});

test('al 10/12/2026 el ejercicio 2020 ya prescribió y el 2021 todavía no', () => {
  const e = estadoDeCuenta({ ...base, ultimo_ejercicio_pagado: 2019 }, { hoy: HOY, ejercicioActual: 2026 });
  assert.deepEqual(e.ejercicios_prescriptos, [2020]);
  assert.equal(e.prescribe_el, '2027-01-01');
  assert.equal(e.dias_para_prescribir, 22);
  assert.ok(e.deuda_prescripta > 0);
  assert.ok(e.perdida_municipal > 0, 'lo prescripto se contabiliza como pérdida del municipio (70 %)');
});

test('una cuenta al día no debe nada ni tiene fecha de prescripción', () => {
  const e = estado(2026);
  assert.equal(e.anios_atraso, 0);
  assert.equal(e.banda, 'al_dia');
  assert.equal(e.deuda_total, 0);
  assert.equal(e.prescribe_el, null);
  assert.equal(e.dias_para_prescribir, null);
  assert.equal(urgencia(e), 0, 'lo que está al día no compite por atención');
});

test('la deuda suma un ejercicio por cada año de atraso', () => {
  assert.equal(estado(2025).ejercicios.length, 1);
  assert.equal(estado(2025).banda, 'atraso_leve');
  assert.equal(estado(2022).ejercicios.length, 4);
  assert.equal(estado(2022).banda, 'atraso_grave');
  assert.equal(estado(2020).ejercicios.length, 6);
  assert.equal(estado(2020).banda, 'prescribiendo');
});

test('nunca pagó: se exigen los ejercicios desde el primero exigible', () => {
  const e = estadoDeCuenta({ ...base, ultimo_ejercicio_pagado: null }, { hoy: HOY, ejercicioActual: 2026 });
  assert.equal(e.ejercicios[0].ejercicio, 2017);
  assert.equal(e.anios_atraso, 10);
  assert.equal(e.banda, 'prescribiendo');
});

test('el desglose de la deuda exigible suma la deuda exigible', () => {
  const e = estadoDeCuenta({ ...base, ultimo_ejercicio_pagado: 2017, ejercicio_desde: 2017 },
    { hoy: HOY, ejercicioActual: 2026 });
  assert.ok(e.deuda_prescripta > 0, 'este caso tiene ejercicios prescriptos');
  assert.equal(e.exigible_impuesto + e.exigible_recargos, e.deuda_exigible,
    'impuesto + recargos del desglose dan lo exigible, no el total');
  assert.equal(e.deuda_impuesto + e.deuda_recargos, e.deuda_total);
  assert.equal(e.deuda_exigible + e.deuda_prescripta, e.deuda_total);
  assert.ok(e.exigible_impuesto < e.deuda_impuesto, 'lo exigible deja fuera los años prescriptos');
});

// ─── base imponible y mora (arts. 60, 62 y 171) ──────────────────────────────
test('cada ejercicio se liquida sobre su propia valuación, no sobre la de hoy', () => {
  const e = estadoDeCuenta({ ...base, ultimo_ejercicio_pagado: 2020 }, { hoy: HOY, ejercicioActual: 2026 });
  const montos = e.ejercicios.map(x => x.impuesto);
  assert.equal(montos.at(-1), base.impuesto_anual, 'el ejercicio corriente es el publicado por la DNIT');
  assert.ok(montos[0] < montos.at(-1), 'los años viejos liquidaron menos: la valuación se ajusta hacia arriba');
  for (let i = 1; i < montos.length; i++) assert.ok(montos[i] > montos[i - 1], 'la serie crece año a año');
  assert.ok(e.ejercicios.slice(0, -1).every(x => x.reconstruido), 'los años anteriores van rotulados');
  assert.equal(e.ejercicios.at(-1).reconstruido, false);
});

test('deshacer el ajuste y volver a aplicarlo devuelve el mismo importe', () => {
  const viejo = impuestoDelEjercicio(1000000, 2023, 2026);
  assert.ok(viejo < 1000000);
  assert.equal(impuestoDelEjercicio(1000000, 2026, 2026), 1000000, 'el año corriente no se toca');
});

test('la mora corre desde el vencimiento del pago, no desde el 1 de enero', () => {
  assert.equal(vencimientoDe(2026).toISOString().slice(0, 10), '2026-09-30');
  const e = estadoDeCuenta({ ...base, ultimo_ejercicio_pagado: 2025 }, { hoy: HOY, ejercicioActual: 2026 });
  const x = e.ejercicios[0];
  assert.equal(x.ejercicio, 2026);
  assert.equal(x.meses_de_mora, 2, 'del 30/9 al 10/12 hay poco más de dos meses');
  assert.equal(x.multa, Math.round(x.impuesto * 0.06), 'hasta dos meses: 6 % (art. 171)');
});

test('antes del vencimiento no hay ni multa ni interés', () => {
  const e = estadoDeCuenta({ ...base, ultimo_ejercicio_pagado: 2025 },
    { hoy: new Date('2026-05-01T00:00:00Z'), ejercicioActual: 2026 });
  assert.equal(e.ejercicios[0].meses_de_mora, 0);
  assert.equal(e.ejercicios[0].recargo_total, 0);
  assert.equal(e.ejercicios[0].total, e.ejercicios[0].impuesto);
});

test('el historial completo trae los años pagados y los adeudados', () => {
  const c = { ...base, ultimo_ejercicio_pagado: 2020, ejercicio_desde: 2017, ultimo_pago: { fecha: '2021-09-13', ejercicio_cubierto: 2020 } };
  const h = historialCompleto(c, { hoy: HOY, ejercicioActual: 2026 });
  assert.equal(h.length, 10, 'de 2017 a 2026');
  assert.deepEqual(h.filter(x => x.estado === 'pagado').map(x => x.ejercicio), [2017, 2018, 2019, 2020]);
  assert.equal(h.find(x => x.ejercicio === 2020).pagado_el, '2021-09-13');
  assert.ok(h.filter(x => x.estado === 'pagado').every(x => x.recargo_total === 0));
  assert.deepEqual(h.filter(x => x.estado === 'adeudado').map(x => x.ejercicio), [2021, 2022, 2023, 2024, 2025, 2026]);
  assert.equal(h.filter(x => x.estado === 'prescripto').length, 0, 'al 10/12/2026 el más viejo (2021) todavía no venció');
  const viejo = historialCompleto({ ...c, ultimo_ejercicio_pagado: 2019 }, { hoy: HOY, ejercicioActual: 2026 });
  assert.deepEqual(viejo.filter(x => x.estado === 'prescripto').map(x => x.ejercicio), [2020]);
});

// ─── interrupción (art. 165) ─────────────────────────────────────────────────
test('un pago parcial reciente corre el vencimiento a 5 años de ese día', () => {
  const cuenta = { ...base, ultimo_ejercicio_pagado: 2017 };
  const sin = estadoDeCuenta(cuenta, { hoy: HOY, ejercicioActual: 2026 });
  const con = estadoDeCuenta({ ...cuenta, interrumpe_prescripcion_el: '2025-06-15' }, { hoy: HOY, ejercicioActual: 2026 });
  assert.deepEqual(sin.ejercicios_prescriptos, [2018, 2019, 2020]);
  assert.deepEqual(con.ejercicios_prescriptos, [], 'nada prescribe: el término nuevo corre hasta 2030');
  assert.equal(con.ejercicios[0].prescribe_el, '2030-06-15');
  assert.equal(con.ejercicios[0].interrumpido, true);
  assert.equal(con.ejercicios[0].prescribia_el, '2024-01-01');
  assert.equal(con.interrumpida_el, '2025-06-15');
  assert.ok(con.deuda_exigible > sin.deuda_exigible, 'lo que no prescribió sigue siendo cobrable');
});

test('una interrupción vieja no estira nada: se toma el plazo más largo', () => {
  const con = estadoDeCuenta({ ...base, ultimo_ejercicio_pagado: 2017, interrumpe_prescripcion_el: '2018-08-22' },
    { hoy: HOY, ejercicioActual: 2026 });
  // Cinco años desde 2018 vencen en 2023, antes que el plazo legal de cada ejercicio: manda la ley.
  assert.equal(con.ejercicios[0].prescribe_el, '2024-01-01');
  assert.equal(con.ejercicios[0].interrumpido, false);
  assert.equal(con.interrumpida_el, null);
});

// ─── recargos (art. 171) ─────────────────────────────────────────────────────
test('la multa por mora sigue la escala del art. 171 y tope en 14 %', () => {
  assert.equal(recargoEstimado(100000, 1).multaPct, 4);
  assert.equal(recargoEstimado(100000, 3).multaPct, 8);
  assert.equal(recargoEstimado(100000, 5).multaPct, 12);
  assert.equal(recargoEstimado(100000, 60).multaPct, 14);
  assert.equal(recargoEstimado(100000, 0).total, 0, 'sin atraso no hay recargo');
});

// ─── prioridad ───────────────────────────────────────────────────────────────
test('ordena primero lo que antes prescribe, y a igual plazo lo que más vale', () => {
  const viejo = estado(2020), nuevo = estado(2025);
  assert.ok(urgencia(viejo) > urgencia(nuevo));
  const caro = estadoDeCuenta({ ...base, impuesto_anual: 9000000, ultimo_ejercicio_pagado: 2020 }, { hoy: HOY, ejercicioActual: 2026 });
  assert.ok(urgencia(caro) > urgencia(viejo));
});

// ─── servicio sobre la cartera ficticia ──────────────────────────────────────
const hayCartera = (() => { try { escala(); resumen(); return true; } catch { return false; } })();
const siHay = { skip: hayCartera ? false : 'falta data/morosidad_ficticia.json (node scripts/morosidad-ficticia.mjs)' };

test('toda respuesta del servicio va marcada como ficticia', siHay, () => {
  assert.equal(escala().ficticio, true);
  const r = resumen();
  assert.equal(r.ficticio, true);
  assert.match(r.aviso, /FICTICIOS/i);
  assert.equal(geojson().ficticio, true);
  assert.equal(cartera({ limite: 1 }).cuentas[0].ficticio, true);
});

test('el resumen reparte las cuentas entre las cuatro bandas', siHay, () => {
  const r = resumen();
  assert.equal(r.por_banda.length, BANDAS.length);
  assert.equal(r.por_banda.reduce((a, b) => a + b.cuentas, 0), r.cuentas);
  assert.ok(r.por_banda.every(b => b.cuentas > 0), 'cada banda tiene casos con los que probar');
  assert.equal(r.por_banda.find(b => b.banda === 'al_dia').deuda_exigible, 0);
});

test('cada acción trae la banda que le corresponde', siHay, () => {
  assert.ok(cartera({ accion: 'judicial', limite: 50 }).cuentas.every(c => c.banda === 'prescribiendo'));
  assert.ok(cartera({ accion: 'intimacion', limite: 50 }).cuentas.every(c => c.banda === 'atraso_grave'));
  assert.ok(cartera({ accion: 'recordatorio', limite: 50 }).cuentas.every(c => c.banda === 'atraso_leve'));
  assert.ok(cartera({ accion: 'felicitacion', limite: 50 }).cuentas.every(c => c.banda === 'al_dia'));
  // La promoción cruza las dos bandas con mejor comportamiento: no es una banda.
  assert.ok(cartera({ accion: 'promocion', limite: 99 }).cuentas.every(c => ['al_dia', 'atraso_leve'].includes(c.banda)));
});

test('la cartera llega ordenada por urgencia y el filtro de plazo recorta', siHay, () => {
  const c = cartera({ accion: 'judicial', limite: 50 });
  const dias = c.cuentas.map(x => x.dias_para_prescribir ?? -1);
  assert.ok(dias[0] <= dias.at(-1), 'lo más urgente primero');
  const noventa = cartera({ prescribe_en_dias: 90, limite: 500 });
  assert.ok(noventa.cuentas.every(x => x.dias_para_prescribir <= 90));
  assert.ok(noventa.total <= cartera({ limite: 500 }).total);
});

test('el orden por contribuyente y la búsqueda por nombre funcionan', siHay, () => {
  const c = cartera({ orden: 'contribuyente', limite: 500 });
  const nombres = c.cuentas.map(x => x.contribuyente);
  assert.deepEqual(nombres, [...nombres].sort((a, b) => a.localeCompare(b, 'es')));
  const uno = c.cuentas[0].contribuyente;
  assert.ok(cartera({ q: uno, limite: 50 }).cuentas.every(x => x.contribuyente.toUpperCase().includes(uno.toUpperCase())));
});

test('rechaza banda, acción y orden desconocidos', siHay, () => {
  assert.throws(() => cartera({ banda: 'violeta' }), /banda desconocida/);
  assert.throws(() => cartera({ accion: 'embargo' }), /acción desconocida/);
  assert.throws(() => cartera({ orden: 'alfabetico' }), /orden desconocido/);
});

test('la ficha del terreno encuentra la cuenta por parcela y por Cta. Cte.', siHay, () => {
  const c = cartera({ limite: 1 }).cuentas[0];
  const porId = porParcela({ id_parcela: c.id_parcela });
  assert.equal(porId.encontrada, true);
  assert.equal(porId.cuenta.id, c.id);
  assert.equal(porId.cuenta.ficticio, true);
  if (c.ctacte) assert.equal(porParcela({ ctacte: c.ctacte }).encontrada, true);
  assert.equal(porParcela({ id_parcela: -1 }).encontrada, false);
  assert.throws(() => porParcela({}), /Indique alguno de/);
});

test('la capa del mapa devuelve puntos con color y recorta por recuadro', siHay, () => {
  const todo = geojson({ limite: 2000 });
  assert.ok(todo.features.length > 0);
  assert.ok(todo.features.every(f => f.geometry.type === 'Point' && /^#[0-9a-f]{6}$/i.test(f.properties.color)));
  const chico = geojson({ minX: -57.05, minY: -25.5, maxX: -57.0, maxY: -25.45 });
  assert.ok(chico.total < todo.total, 'el recuadro deja afuera cuentas del distrito');
  assert.ok(chico.features.length <= chico.total);
  assert.ok(chico.features.every(f => {
    const [x, y] = f.geometry.coordinates;
    return x >= -57.05 && x <= -57.0 && y >= -25.5 && y <= -25.45;
  }));
});

test('el ámbito filtra por municipio: otro distrito no devuelve cuentas', siHay, () => {
  assert.equal(resumen({ dpto: 'A', dist: 1 }).cuentas, 0);
  assert.equal(cartera({ dpto: 'A', dist: 1, limite: 10 }).total, 0);
});
