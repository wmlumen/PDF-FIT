/**
 * Capa «Cuentas y mora» del visor Premium y bloque de estado de cuenta en la ficha del terreno.
 *
 * DATOS FICTICIOS. La Cta. Cte., el impuesto y la ubicación son reales (DNIT y SNC); el
 * contribuyente, las fechas de pago y la deuda están inventados por scripts/morosidad-ficticia.mjs,
 * porque la liquidación de la DNIT no publica propietario ni estado de pago. Cada ventana del mapa y
 * cada ficha lo dicen en pantalla: nunca se muestra como si fuera deuda real de alguien.
 *
 * Fundamento de la escala: ley 125/91, art. 164 (la acción de cobro prescribe a los 5 años) y
 * art. 165 (actos que la interrumpen). Ver docs/COBRO_MOROSIDAD_CATASTRAL.md.
 */
// La CSP del sitio es `style-src 'self'`: nada de estilos en línea. Las clases de color viven en
// /css/morosidad.css, que esta capa enlaza sola la primera vez que se usa en una página.
function asegurarHoja() {
  if (typeof document === 'undefined' || document.querySelector('link[data-morosidad-css]')) return;
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.href = '/css/morosidad.css';
  l.dataset.morosidadCss = '1';
  document.head.appendChild(l);
}

const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const gs = v => `Gs ${Number(v || 0).toLocaleString('es-PY')}`;
const token = () => { try { return localStorage.getItem('snc_api_token') || localStorage.getItem('snc_token'); } catch { return null; } };

async function api(url) {
  const r = await fetch(url, { headers: token() ? { Authorization: `Bearer ${token()}` } : {} });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 401 ? 'Iniciá sesión con un usuario del municipio para ver el estado de cuenta.' : (d.error || `Error ${r.status}`));
  return d;
}

const fecha = f => (f ? new Date(`${f}T00:00:00Z`).toLocaleDateString('es-PY', { timeZone: 'UTC' }) : '—');
const AVISO = 'Datos de deuda ficticios: la DNIT no publica estado de pago. Sirven para probar el circuito de cobro.';

/**
 * Historial del impuesto, ejercicio por ejercicio. Lo arma el servidor (morosidadEscala.historialCompleto)
 * porque el impuesto de cada año no es el de hoy: la base imponible es la valuación fiscal, que se
 * ajusta todos los años (art. 60). Los años anteriores van rotulados como reconstruidos.
 */
function historial(c) {
  const filas = c.historial;
  if (!filas || !filas.length) return '';
  const clase = { pagado: 'mo-f-pago', adeudado: 'mo-f-debe', prescripto: 'mo-f-prescripto' };
  const cuerpo = filas.map(x => {
    const plazo = x.estado === 'pagado'
      ? (x.pagado_el ? esc(fecha(x.pagado_el)) : '—')
      : x.estado === 'prescripto'
        ? 'prescripto'
        : `${esc(fecha(x.prescribe_el))}${x.interrumpido ? `<br><small class="mo-salvado">antes vencía el ${esc(fecha(x.prescribia_el))}</small>` : ''}`;
    const situacion = x.estado === 'pagado'
      ? `Pagado${x.pagado_el && Number(String(x.pagado_el).slice(0, 4)) !== x.ejercicio ? ` (abonado en ${String(x.pagado_el).slice(0, 4)})` : ''}`
      : x.estado === 'prescripto'
        ? '<span class="mo-perdido">Ya no se puede cobrar</span>'
        : `${x.meses_de_mora} ${x.meses_de_mora === 1 ? 'mes' : 'meses'} de mora${x.interrumpido ? ' · <span class="mo-salvado">plazo interrumpido</span>' : ''}`;
    return `<tr class="${clase[x.estado]}">
      <td>${x.ejercicio}${x.reconstruido ? '<sup title="Impuesto reconstruido: la DNIT solo publica el ejercicio corriente">*</sup>' : ''}</td>
      <td>${esc(gs(x.impuesto))}</td><td>${x.multa ? esc(gs(x.multa)) : '—'}</td><td>${x.interes ? esc(gs(x.interes)) : '—'}</td>
      <td><strong>${esc(gs(x.total))}</strong></td>
      <td>${esc(fecha(x.vence_el))}</td>
      <td>${plazo}</td>
      <td>${situacion}</td></tr>`;
  }).join('');
  const hayReconstruidos = filas.some(x => x.reconstruido);
  return `<table class="mo-historial">
    <thead><tr><th>Ejercicio</th><th>Impuesto</th><th>Multa</th><th>Interés</th><th>Total</th><th>Venció</th><th>Pago / prescribe</th><th>Situación</th></tr></thead>
    <tbody>${cuerpo}</tbody></table>
    ${hayReconstruidos ? `<p class="mo-info">* La DNIT publica una sola planilla, la del ejercicio corriente. El impuesto de los años anteriores está <strong>reconstruido</strong> deshaciendo el ajuste anual de la valuación fiscal (art. 60), con una serie aproximada de inflación: hay que reemplazarla por los coeficientes que aplicó el municipio antes de usar estos importes en una intimación.</p>` : ''}
    <p class="mo-info">La mora se cuenta desde el vencimiento del pago, no desde el 1 de enero. La fecha de vencimiento la fija la ordenanza tributaria del municipio (art. 62); acá se usa el 30 de septiembre.</p>`;
}

/** Categorías del tributo según la ley 125/91. Esto no es ficticio: es la ley. */
function categorias(cs) {
  if (!cs || !cs.length) return '';
  return `<h4 class="mo-h">Categorías del impuesto según la ley</h4>
    <p class="mo-info">Ley 125/91, Libro II «Impuesto al Capital». Esta parte no es ficticia.</p>
    <ul class="mo-cats">${cs.map(c => `<li>
      <b>${esc(c.etiqueta)}</b> — ${esc(c.tasa)} <small>(${esc(c.articulo)})</small>
      ${c.detalle ? `<br><small>${esc(c.detalle)}</small>` : ''}
      <br><small>${esc(c.nota)}</small>
      ${c.verificar ? `<br><small class="mo-verificar">A verificar: ${esc(c.verificar)}</small>` : ''}
    </li>`).join('')}</ul>`;
}

/** Bloque HTML con el estado de cuenta, para la ventana del mapa y para la ficha del terreno. */
export function bloqueCuenta(c, { conHistorial = true } = {}) {
  asegurarHoja();
  if (!c) return `<p class="mo-info">Esta parcela no está en la cartera ficticia.</p>`;
  const e = c.estado || c;
  const dias = e.dias_para_prescribir;
  const alerta = dias != null && dias <= 365
    ? `<p class="mo-alerta">El ejercicio ${e.ejercicios?.find(x => !x.prescripto)?.ejercicio ?? ''} prescribe el ${esc(fecha(e.prescribe_el))}: faltan ${dias} días (ley 125/91, art. 164).</p>`
    : '';
  const perdido = e.deuda_prescripta > 0
    ? `<p class="mo-alerta">Ya prescribieron los ejercicios ${esc((e.ejercicios_prescriptos || []).join(', '))}: ${esc(gs(e.deuda_prescripta))} que el municipio no puede reclamar.</p>`
    : '';
  const pago = c.ultimo_pago || {};
  // El pago parcial interrumpe el plazo (art. 165, inc. 4), pero solo lo estira si el término nuevo
  // termina después del legal: decirlo cuando no cambió nada sería vender humo.
  const salvo = !!e.interrumpida_el;
  const parcial = pago.parcial
    ? `<dt>Abonado</dt><dd>${esc(gs(pago.monto_abonado))} — pago parcial${salvo
        ? `, que <strong>interrumpió la prescripción</strong> (art. 165, inc. 4): el plazo de los ejercicios impagos volvió a correr desde el ${esc(fecha(e.interrumpida_el))}`
        : '. No cambió ningún vencimiento: el término nuevo que abrió se agotó antes que el plazo legal de cada ejercicio'}.</dd>`
    : '';
  return `<div class="mo-cuenta">
    <p class="mo-ficticio"><strong>Estado de cuenta ficticio.</strong> ${esc(AVISO)}</p>
    <p class="mo-banda"><span class="mo-punto mo-c-${esc(e.banda)}"></span><strong>${esc(e.banda_etiqueta)}</strong> — ${e.anios_atraso} ${e.anios_atraso === 1 ? 'ejercicio' : 'ejercicios'} sin pagar</p>
    <dl>
      <dt>Contribuyente</dt><dd>${esc(c.contribuyente?.nombre ?? c.contribuyente ?? '—')}</dd>
      <dt>Cuenta</dt><dd>${esc(c.ctacte || (c.padron != null ? `Padrón ${c.padron}` : '—'))}</dd>
      <dt>Valor fiscal</dt><dd>${esc(gs(c.valor_fiscal))}</dd>
      <dt>Impuesto del ejercicio</dt><dd>${esc(gs(c.impuesto_anual))}</dd>
      <dt>Último pago</dt><dd>${esc(fecha(pago.fecha))}</dd>
      <dt>Debía abonar</dt><dd>${esc(gs(pago.monto_que_debia_abonar))}</dd>
      ${parcial}
      <dt>Último ejercicio pagado</dt><dd>${e.ultimo_ejercicio_pagado ?? 'nunca pagó'}</dd>
      <dt>Deuda exigible</dt><dd><strong>${esc(gs(e.deuda_exigible))}</strong> <small>(impuesto ${esc(gs(e.exigible_impuesto))} + recargos estimados ${esc(gs(e.exigible_recargos))})</small>${
        e.deuda_prescripta ? `<br><small>Deuda total ${esc(gs(e.deuda_total))}, de la que ${esc(gs(e.deuda_prescripta))} ya prescribió.</small>` : ''}</dd>
      <dt>Acción sugerida</dt><dd>${esc(e.accion_sugerida)}</dd>
    </dl>
    ${alerta}${perdido}
    ${conHistorial ? `<h4 class="mo-h">Historial del impuesto</h4>${historial(c)}` : ''}
    ${conHistorial ? categorias(c.categorias) : ''}
    <small>Recargos estimados con el art. 171; para el inmobiliario municipal rige la ordenanza tributaria del municipio.</small>
  </div>`;
}

/** Ventana de un punto de la capa (las propiedades vienen aplanadas por morosidadServicio.fila). */
function ventana(p) {
  const dias = p.dias_para_prescribir;
  const alerta = dias != null && dias <= 365
    ? `<p class="mo-alerta">Prescribe el ${esc(fecha(p.prescribe_el))}: faltan ${dias} días.</p>` : '';
  const perdido = p.deuda_prescripta > 0
    ? `<p class="mo-alerta">${esc(gs(p.deuda_prescripta))} ya prescriptos (${esc((p.ejercicios_prescriptos || []).join(', '))}).</p>` : '';
  return `<div class="mo-cuenta">
    <p class="mo-ficticio"><strong>Ficticio.</strong> ${esc(AVISO)}</p>
    <p class="mo-banda"><span class="mo-punto mo-c-${esc(p.banda)}"></span><strong>${esc(p.banda_etiqueta)}</strong></p>
    <dl>
      <dt>Cuenta</dt><dd>${esc(p.cuenta)}</dd>
      <dt>Contribuyente</dt><dd>${esc(p.contribuyente)}</dd>
      <dt>Último pago</dt><dd>${esc(fecha(p.ultimo_pago_fecha))}${p.ultimo_pago_parcial ? ' (parcial)' : ''}</dd>
      <dt>Debía abonar</dt><dd>${esc(gs(p.ultimo_pago_debia))}</dd>
      <dt>Atraso</dt><dd>${p.anios_atraso} ${p.anios_atraso === 1 ? 'año' : 'años'}</dd>
      <dt>Deuda exigible</dt><dd><strong>${esc(gs(p.deuda_exigible))}</strong></dd>
      <dt>Acción</dt><dd>${esc(p.accion_sugerida)}</dd>
    </dl>${alerta}${perdido}</div>`;
}

/**
 * Capa de puntos coloreada por banda. Pide solo lo que entra en la vista y se recarga al moverse.
 * Devuelve { capa, cargar, leyenda }.
 */
export async function capaMorosidad(map, { avisar = () => {} } = {}) {
  asegurarHoja();
  const L = window.L;
  const capa = L.featureGroup();
  const lienzo = L.canvas({ padding: 0.3 });
  let pedido = 0, escala = null;

  try { escala = await api('/api/v3/morosidad/escala'); } catch { /* la leyenda queda sin detalle */ }

  const cargar = async () => {
    const b = map.getBounds(), n = ++pedido;
    const q = new URLSearchParams({
      minX: b.getWest().toFixed(5), minY: b.getSouth().toFixed(5),
      maxX: b.getEast().toFixed(5), maxY: b.getNorth().toFixed(5), limite: '1500'
    });
    let fc;
    try { fc = await api(`/api/v3/morosidad/geojson?${q}`); } catch (e) { avisar(e.message); return capa; }
    if (n !== pedido) return capa;                       // llegó tarde: ganó un pedido posterior
    capa.clearLayers();
    for (const f of fc.features || []) {
      const p = f.properties;
      L.circleMarker([p.lat, p.lng], {
        radius: p.banda === 'al_dia' ? 5 : 7,
        color: '#0f172a', weight: 1,
        fillColor: p.color, fillOpacity: 0.85,
        renderer: lienzo
      }).bindPopup(() => ventana(p), { maxWidth: 320 }).addTo(capa);
    }
    avisar(`${fc.features?.length || 0} cuentas ficticias en la vista${fc.total > (fc.features?.length || 0) ? ` de ${fc.total}` : ''}. ${AVISO}`);
    return capa;
  };

  const leyenda = escala
    ? escala.bandas.map(b => `<span class="vp-mora"><i class="mo-c-${esc(b.clave)}"></i>${esc(b.etiqueta)}</span>`).join('')
    : '';
  return { capa, cargar, leyenda, escala };
}

/** Estado de cuenta de una parcela, para la ficha del terreno. Devuelve null si no está en la cartera. */
export async function cuentaDeParcela(p) {
  const q = new URLSearchParams();
  if (p.id_parcela != null) q.set('id_parcela', p.id_parcela);
  else if (p.ctacte) q.set('ctacte', p.ctacte);
  else if (p.padron != null) q.set('padron', p.padron);
  else if (p.finca != null) q.set('finca', p.finca);
  else return null;
  const r = await api(`/api/v3/morosidad/parcela?${q}`);
  return r.encontrada ? r.cuenta : null;
}
