/**
 * Sección «Cuentas y mora» de /municipal/gestion.html: resumen de la cartera, escala legal y tablas
 * de control por acción (acción judicial, intimación, recordatorio, felicitación y promoción).
 *
 * DATOS FICTICIOS: ver morosidadServicio.js y docs/COBRO_MOROSIDAD_CATASTRAL.md. El aviso del
 * generador se muestra tal cual lo devuelve la API, arriba de todo, en cada carga.
 *
 * Se monta solo: no toca gestionMunicipal.js, que ya conmuta las secciones por data-vista.
 */
const $ = id => document.getElementById(id);
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const gs = v => `Gs ${Number(v || 0).toLocaleString('es-PY')}`;
const token = () => { try { return localStorage.getItem('snc_api_token') || localStorage.getItem('snc_token'); } catch { return null; } };

async function api(url) {
  const r = await fetch(url, { headers: token() ? { Authorization: `Bearer ${token()}` } : {} });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 401 ? 'Iniciá sesión con un usuario del municipio para ver la cartera.' : (d.error || `Error ${r.status}`));
  return d;
}

const fecha = f => (f ? new Date(`${f}T00:00:00Z`).toLocaleDateString('es-PY', { timeZone: 'UTC' }) : '—');
const plazo = (dias) => {
  if (dias == null) return '<span class="mo-perdido">ya prescripto</span>';
  if (dias <= 0) return '<span class="mo-perdido">vencido</span>';
  if (dias <= 90) return `<span class="mo-urgente">${dias} días</span>`;
  if (dias <= 365) return `${dias} días`;
  return `${Math.round(dias / 365 * 10) / 10} años`;
};

let escala = null, filas = [], accion = 'judicial';

function pintarResumen(r) {
  const aviso = String(r.aviso || '').replace(/^DATOS FICTICIOS\.\s*/i, '');
  $('mo-aviso').innerHTML = `<strong>Datos ficticios.</strong> ${esc(aviso)}`;
  const riesgo = r.por_prescribir_12m || { cuentas: 0, en_riesgo: 0 };
  const tarjetas = [
    ['Cuentas en la cartera', r.cuentas, ''],
    ['Deuda exigible', gs(r.deuda_exigible), 'vigente'],
    ['Ya prescripta (perdida)', gs(r.deuda_prescripta), 'vencida'],
    ['Pierde el municipio (70 %)', gs(r.perdida_municipal), 'vencida'],
    [`Prescribe en 12 meses · ${riesgo.cuentas} cuentas`, gs(riesgo.en_riesgo), 'vencida']
  ];
  $('mo-resumen').innerHTML = tarjetas.map(([t, v, c]) => `<div class="gm-res ${c}"><b>${esc(v)}</b><small>${esc(t)}</small></div>`).join('');
}

function pintarEscala(e, r) {
  const conteo = Object.fromEntries((r.por_banda || []).map(b => [b.banda, b]));
  $('mo-escala').innerHTML = e.bandas.map(b => {
    const c = conteo[b.clave] || { cuentas: 0, deuda_exigible: 0 };
    return `<div class="mo-banda"><i class="mo-c-${esc(b.clave)}"></i><span>
      <b>${esc(b.etiqueta)} (${esc(b.nombre_color)}) — ${c.cuentas} cuentas · ${esc(gs(c.deuda_exigible))}</b>
      <small>${esc(b.descripcion)}</small></span></div>`;
  }).join('') + `<p class="pf-sub">El corte de ${e.anios_prescripcion} años es el de la ley 125/91, art. 164: pasado ese plazo el municipio ya no puede accionar el cobro, y por el art. 169 de la Constitución el 70 % de esa plata era suya.</p>`;
}

function pintarBotones(r) {
  const conteo = Object.fromEntries((r.por_banda || []).map(b => [b.accion, b.cuentas]));
  const promo = (r.por_banda || []).filter(b => b.banda === 'al_dia' || b.banda === 'atraso_leve').reduce((a, b) => a + b.cuentas, 0);
  const items = escala.acciones.map(a => ({ ...a, n: a.clave === 'promocion' ? promo : (conteo[a.clave] || 0) }));
  $('mo-acciones').innerHTML = items.map(a =>
    `<button type="button" data-accion="${esc(a.clave)}" title="${esc(a.detalle)}"${a.clave === accion ? ' class="activo"' : ''}>${esc(a.etiqueta)} <b>${a.n}</b></button>`).join('');
  $('mo-acciones').querySelectorAll('button').forEach(b => b.addEventListener('click', () => { accion = b.dataset.accion; pintarBotones(r); cargarTabla(); }));
}

function filaHtml(c) {
  const parcial = c.ultimo_pago_parcial
    ? `<span class="mo-parcial">pago parcial de ${esc(gs(c.ultimo_pago_monto))} — interrumpió la prescripción (art. 165, inc. 4)</span>` : '';
  const perdido = c.deuda_prescripta > 0
    ? `<span class="mo-parcial mo-perdido">${esc(gs(c.deuda_prescripta))} ya prescriptos (${c.ejercicios_prescriptos.join(', ')})</span>` : '';
  // Informe municipal del lote: trae la ficha completa del terreno, con este mismo estado de cuenta.
  const informe = c.ref_informe
    ? `<a class="pf-boton sec" href="/municipal/informe-lote.html?ref=${encodeURIComponent(c.ref_informe)}&dpto=${encodeURIComponent(c.dpto || '')}&dist=${encodeURIComponent(c.dist || '')}" target="_blank" rel="noopener">Ficha</a>`
    : '';
  const comoLlegar = c.lat != null
    ? `<a class="pf-boton sec" href="https://www.google.com/maps/dir/?api=1&destination=${c.lat},${c.lng}&travelmode=driving" target="_blank" rel="noopener">Ir</a>`
    : '';
  const mapa = `${informe} ${comoLlegar}`;
  return `<tr>
    <td><span class="mo-punto mo-c-${esc(c.banda)}"></span>${esc(c.banda_etiqueta)}</td>
    <td>${esc(c.cuenta)}<br><small>${esc(c.tipo)}${c.finca ? ` · finca ${esc(c.finca)}` : ''}</small></td>
    <td>${esc(c.contribuyente)}<br><small>${esc(c.documento)} · ${esc(c.telefono)}</small></td>
    <td>${esc(fecha(c.ultimo_pago_fecha))}${parcial}</td>
    <td>${esc(gs(c.ultimo_pago_debia))}</td>
    <td>${c.anios_atraso} ${c.anios_atraso === 1 ? 'año' : 'años'}</td>
    <td>${esc(gs(c.deuda_exigible))}${perdido}</td>
    <td>${esc(fecha(c.prescribe_el))}<br><small>${plazo(c.dias_para_prescribir)}</small></td>
    <td>${mapa}</td>
  </tr>`;
}

function consulta() {
  const p = new URLSearchParams({ accion, orden: $('mo-orden').value, limite: '300' });
  if ($('mo-q').value.trim()) p.set('q', $('mo-q').value.trim());
  if ($('mo-dias').value) p.set('prescribe_en_dias', $('mo-dias').value);
  return p;
}

async function cargarTabla() {
  const cuerpo = $('mo-tabla');
  cuerpo.innerHTML = '<tr><td colspan="9">Cargando…</td></tr>';
  try {
    const r = await api(`/api/v3/morosidad/cartera?${consulta()}`);
    filas = r.cuentas;
    const a = escala.acciones.find(x => x.clave === accion);
    $('mo-total').textContent = `${r.total} cuentas · ${a ? a.detalle : ''}${r.total > r.limite ? ` (se muestran las ${r.limite} más urgentes)` : ''}`;
    cuerpo.innerHTML = filas.length ? filas.map(filaHtml).join('') : '<tr><td colspan="9">Ninguna cuenta en esta lista.</td></tr>';
  } catch (e) {
    filas = [];
    cuerpo.innerHTML = `<tr><td colspan="9">${esc(e.message)}</td></tr>`;
  }
}

function exportarCsv() {
  if (!filas.length) return;
  const cab = ['estado', 'cuenta', 'tipo', 'finca', 'contribuyente', 'documento', 'telefono', 'ultimo_pago', 'monto_que_debia_abonar', 'monto_abonado', 'pago_parcial', 'ultimo_ejercicio_pagado', 'anios_atraso', 'deuda_exigible', 'deuda_prescripta', 'prescribe_el', 'dias_para_prescribir', 'accion'];
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const cuerpo = filas.map(c => [c.banda_etiqueta, c.cuenta, c.tipo, c.finca, c.contribuyente, c.documento, c.telefono, c.ultimo_pago_fecha,
    c.ultimo_pago_debia, c.ultimo_pago_monto, c.ultimo_pago_parcial ? 'sí' : 'no', c.ultimo_ejercicio_pagado, c.anios_atraso,
    c.deuda_exigible, c.deuda_prescripta, c.prescribe_el, c.dias_para_prescribir, accion].map(q).join(';'));
  const texto = ['# DATOS FICTICIOS - cartera simulada de mora catastral (SNC v3)', cab.join(';'), ...cuerpo].join('\n');
  const url = URL.createObjectURL(new Blob([`\ufeff${texto}`], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `morosidad-ficticia-${accion}-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

async function iniciar() {
  if (!$('mo-resumen')) return;          // la sección no está en esta página
  try {
    escala = await api('/api/v3/morosidad/escala');
    const r = await api('/api/v3/morosidad/resumen');
    pintarResumen(r);
    pintarEscala(escala, r);
    pintarBotones(r);
    await cargarTabla();
  } catch (e) {
    $('mo-aviso').innerHTML = `<strong>Datos ficticios.</strong> ${esc(e.message)}`;
    $('mo-resumen').innerHTML = '';
  }
  let t = null;
  $('mo-q').addEventListener('input', () => { clearTimeout(t); t = setTimeout(cargarTabla, 300); });
  $('mo-dias').addEventListener('change', cargarTabla);
  $('mo-orden').addEventListener('change', cargarTabla);
  $('mo-csv').addEventListener('click', exportarCsv);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar);
else iniciar();
