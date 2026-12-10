/**
 * Escala de mora de las cuentas corrientes catastrales y plazos de prescripción.
 *
 * DATOS FICTICIOS: la liquidación de la DNIT publica el valor fiscal y el impuesto del ejercicio,
 * pero NO trae propietario ni estado de pago (ver dnitCuentas.js). El estado de cuenta que clasifica
 * este módulo es simulado, para diseñar y probar el procedimiento de cobro. No es deuda real de nadie.
 *
 * Marco legal aplicado (texto verificado contra la publicación de la BACN, ley 125/91):
 *   - Art. 164: «La acción para el cobro de los tributos prescribirá a los cinco (5) años contados a
 *     partir del 1° de enero del año siguiente a aquél en que la obligación debió cumplirse.» De ahí
 *     sale el corte de 5 años que separa el rojo: pasado ese plazo el municipio ya no puede accionar.
 *   - Art. 165: causales que INTERRUMPEN la prescripción y hacen correr un término nuevo: acta final de
 *     inspección firmada, determinación notificada o declaración jurada, reconocimiento expreso o tácito,
 *     pago parcial, pedido de prórroga o facilidades de pago, y actuaciones jurisdiccionales de cobro.
 *   - Art. 166: la petición o recurso administrativo del interesado SUSPENDE el curso de la prescripción.
 *   - Art. 171: mora: multa del 4 % al 14 % del tributo según el atraso, más interés mensual que fija
 *     el Poder Ejecutivo. Atención: el art. 150 circunscribe ese Libro V a los tributos que recauda la
 *     Administración Tributaria, así que para el inmobiliario municipal el recargo lo define la
 *     ordenanza tributaria del municipio. Acá se calcula como ESTIMACIÓN y así se rotula.
 *   - Art. 56: el hecho imponible se verifica el primer día del año civil; art. 62: la Administración
 *     liquida y fija forma y oportunidad del pago.
 *   - Constitución Nacional, art. 169: el 70 % de lo recaudado queda en el municipio. Es la plata que
 *     se pierde cuando una cuenta prescribe.
 *
 * Módulo puro (sin E/S): lo usan el generador, el servidor y el navegador.
 */

/** Años que la ley da para accionar el cobro, contados desde el 1 de enero siguiente al vencimiento. */
export const ANIOS_PRESCRIPCION = 5;

/**
 * Bandas de la escala. El pedido definió verde / azul / rojo; el tramo de 2 a 5 años quedó sin color
 * asignado y acá se pinta ámbar, que es el que queda libre entre el azul y el rojo.
 */
export const BANDAS = [
  {
    clave: 'al_dia',
    etiqueta: 'Al día',
    color: '#16a34a',
    nombreColor: 'verde',
    desde: 0,
    hasta: 0,
    accion: 'felicitacion',
    descripcion: 'Sin ejercicios pendientes. Corresponde reconocimiento y oferta de pronto pago.'
  },
  {
    clave: 'atraso_leve',
    etiqueta: 'Atrasada, menos de 2 años',
    color: '#2563eb',
    nombreColor: 'azul',
    desde: 1,
    hasta: 1,
    accion: 'recordatorio',
    descripcion: 'Un ejercicio impago. Aviso de vencimiento y facilidades; todavía no hay riesgo de prescripción.'
  },
  {
    clave: 'atraso_grave',
    etiqueta: 'Atrasada, de 2 a 5 años',
    color: '#f59e0b',
    nombreColor: 'ámbar',
    desde: 2,
    hasta: ANIOS_PRESCRIPCION,
    accion: 'intimacion',
    descripcion: 'El ejercicio más viejo se acerca al plazo del art. 164. Intimar y firmar convenio de pago, que interrumpe la prescripción (art. 165, inc. 5).'
  },
  {
    clave: 'prescribiendo',
    etiqueta: 'Más de 5 años',
    color: '#dc2626',
    nombreColor: 'rojo',
    desde: ANIOS_PRESCRIPCION + 1,
    hasta: Infinity,
    accion: 'judicial',
    descripcion: 'Hay ejercicios ya prescriptos o a punto de prescribir. Certificado de deuda y gestión judicial sin demora.'
  }
];

export const ACCIONES = {
  felicitacion: { etiqueta: 'Felicitación', detalle: 'Nota de reconocimiento y certificado de libre deuda.' },
  recordatorio: { etiqueta: 'Recordatorio', detalle: 'Aviso de deuda con cupón de pago y plazo para regularizar.' },
  intimacion: { etiqueta: 'Intimación', detalle: 'Intimación formal y oferta de convenio de pago (interrumpe la prescripción).' },
  judicial: { etiqueta: 'Acción judicial', detalle: 'Certificado de deuda y demanda ejecutiva antes del vencimiento del plazo.' },
  promocion: { etiqueta: 'Promoción', detalle: 'Descuento por pago al contado o del ejercicio completo por adelantado.' }
};

/** Multa por mora del art. 171, por meses de atraso. El tope del 14 % rige de 5 meses en adelante. */
export const MULTA_MORA = [
  { hastaMeses: 1, pct: 4 },
  { hastaMeses: 2, pct: 6 },
  { hastaMeses: 3, pct: 8 },
  { hastaMeses: 4, pct: 10 },
  { hastaMeses: 5, pct: 12 },
  { hastaMeses: Infinity, pct: 14 }
];

/** Interés mensual de referencia. NO es un valor legal: lo fija el Poder Ejecutivo (art. 171) o la ordenanza. */
export const INTERES_MENSUAL_PCT = 1.5;

/**
 * Vencimiento del ejercicio. El art. 56 fija el hecho imponible el primer día del año civil, pero el
 * art. 62 deja la «forma y oportunidad del pago» en manos de la Administración: la fecha sale de la
 * ordenanza tributaria del municipio, no de la ley. Antes de este vencimiento no hay mora, así que
 * el recargo del ejercicio corriente no se cuenta desde enero.
 */
export const VENCIMIENTO_EJERCICIO = { mes: 9, dia: 30 };   // 30 de septiembre

/**
 * Ajuste anual de la valuación fiscal (art. 60): el valor «será ajustado anualmente en forma
 * gradual hasta alcanzar el valor real de mercado», con dos topes — la variación del IPC de los doce
 * meses anteriores al 1 de noviembre, y un máximo del 15 % de incremento.
 *
 * La DNIT publica UNA sola planilla, la del ejercicio corriente (2026). Para saber qué impuesto se
 * liquidó en 2021 hay que ir hacia atrás deshaciendo estos ajustes. Esta serie es una APROXIMACIÓN
 * al orden de magnitud de la inflación paraguaya de cada año: reemplazarla por los coeficientes que
 * el municipio haya aplicado realmente, o por el IPC publicado por el BCP, antes de usar los
 * importes en una intimación. El impuesto de los ejercicios anteriores queda rotulado como
 * «reconstruido» en pantalla por este motivo.
 */
export const AJUSTE_VALUACION = {
  2018: 0.040, 2019: 0.030, 2020: 0.025, 2021: 0.045, 2022: 0.070,
  2023: 0.082, 2024: 0.046, 2025: 0.040, 2026: 0.040
};
export const AJUSTE_POR_DEFECTO = 0.04;

/** Fecha de vencimiento del pago de un ejercicio. */
export function vencimientoDe(ejercicio, venc = VENCIMIENTO_EJERCICIO) {
  return new Date(Date.UTC(Number(ejercicio), venc.mes - 1, venc.dia));
}

/**
 * Impuesto que se liquidó en un ejercicio anterior, deshaciendo los ajustes de la valuación fiscal.
 * `impuestoActual` es el del ejercicio publicado por la DNIT.
 */
export function impuestoDelEjercicio(impuestoActual, ejercicio, ejercicioActual, ajustes = AJUSTE_VALUACION) {
  let v = Number(impuestoActual) || 0;
  for (let a = Number(ejercicioActual); a > Number(ejercicio); a--) {
    v /= 1 + (ajustes[a] ?? AJUSTE_POR_DEFECTO);
  }
  return Math.round(v);
}

const entero = v => Math.round(Number(v) || 0);

/**
 * Fecha en la que prescribe la acción de cobro de un ejercicio (art. 164):
 * cinco años desde el 1 de enero del año siguiente al del vencimiento.
 */
export function fechaPrescripcion(ejercicio) {
  return new Date(Date.UTC(Number(ejercicio) + 1 + ANIOS_PRESCRIPCION, 0, 1));
}

/** Banda que corresponde a una cantidad de años de atraso. */
export function bandaPorAtraso(aniosAtraso) {
  const a = Math.max(0, Math.floor(Number(aniosAtraso) || 0));
  return BANDAS.find(b => a >= b.desde && a <= b.hasta) || BANDAS[BANDAS.length - 1];
}

/**
 * Multa e interés estimados sobre un ejercicio impago.
 * `meses` son los meses corridos desde el vencimiento de ese ejercicio.
 */
export function recargoEstimado(importe, meses, { interesMensualPct = INTERES_MENSUAL_PCT } = {}) {
  const base = Number(importe) || 0;
  const m = Math.max(0, Math.floor(Number(meses) || 0));
  if (base <= 0 || m === 0) return { multa: 0, interes: 0, total: 0, multaPct: 0 };
  const multaPct = MULTA_MORA.find(x => m <= x.hastaMeses).pct;
  const multa = entero(base * multaPct / 100);
  const interes = entero(base * (interesMensualPct / 100) * m);
  return { multa, interes, total: multa + interes, multaPct };
}

/**
 * Estado completo de una cuenta a una fecha dada.
 *
 * cuenta.ultimo_ejercicio_pagado: último año pagado por completo (null = nunca pagó)
 * cuenta.impuesto_anual:          impuesto del ejercicio, en guaraníes
 * cuenta.ejercicio_desde:         primer ejercicio exigible de la cuenta
 */
export function estadoDeCuenta(cuenta, {
  hoy = new Date(), ejercicioActual = null, interesMensualPct = INTERES_MENSUAL_PCT,
  ajustes = AJUSTE_VALUACION, vencimiento = VENCIMIENTO_EJERCICIO
} = {}) {
  const ahora = hoy instanceof Date ? hoy : new Date(hoy);
  const ejActual = Number(ejercicioActual) || ahora.getUTCFullYear();
  // Art. 165: interrumpida la prescripción «no se considerará el tiempo corrido con anterioridad y
  // comenzará a computarse un nuevo término». Un pago parcial o un convenio firmado corren el
  // vencimiento de TODOS los ejercicios impagos a cinco años de esa fecha.
  const corte = cuenta.interrumpe_prescripcion_el ? new Date(`${cuenta.interrumpe_prescripcion_el}T00:00:00Z`) : null;
  const nuevoTermino = corte && !Number.isNaN(corte.getTime())
    ? new Date(Date.UTC(corte.getUTCFullYear() + ANIOS_PRESCRIPCION, corte.getUTCMonth(), corte.getUTCDate()))
    : null;
  const pagado = cuenta.ultimo_ejercicio_pagado == null ? null : Number(cuenta.ultimo_ejercicio_pagado);
  const desde = Number(cuenta.ejercicio_desde) || ejActual - 9;
  const anual = Number(cuenta.impuesto_anual) || 0;

  const primerImpago = pagado == null ? desde : pagado + 1;
  const ejercicios = [];
  for (let e = primerImpago; e <= ejActual; e++) {
    const porLey = fechaPrescripcion(e);
    const interrumpido = !!(nuevoTermino && nuevoTermino > porLey);
    const vence = interrumpido ? nuevoTermino : porLey;
    // Cada ejercicio se liquidó sobre SU valuación fiscal, no sobre la de hoy (art. 60).
    const impuesto = e === ejActual ? anual : impuestoDelEjercicio(anual, e, ejActual, ajustes);
    // La mora corre desde el vencimiento del pago, no desde el 1 de enero: antes de esa fecha el
    // contribuyente está en término y no hay ni multa ni interés (arts. 62 y 171).
    const vencePago = vencimientoDe(e, vencimiento);
    const meses = Math.max(0, Math.floor((ahora - vencePago) / (1000 * 60 * 60 * 24 * 30.44)));
    const rec = recargoEstimado(impuesto, meses, { interesMensualPct });
    ejercicios.push({
      ejercicio: e,
      impuesto,
      reconstruido: e !== ejActual,
      vence_el: vencePago.toISOString().slice(0, 10),
      meses_de_mora: meses,
      multa: rec.multa,
      interes: rec.interes,
      recargo_total: rec.total,
      total: impuesto + rec.total,
      prescribe_el: vence.toISOString().slice(0, 10),
      prescripto: ahora >= vence,
      interrumpido,
      prescribia_el: interrumpido ? porLey.toISOString().slice(0, 10) : null
    });
  }

  const aniosAtraso = ejercicios.length;
  const banda = bandaPorAtraso(aniosAtraso);
  const vigentes = ejercicios.filter(e => !e.prescripto);
  const perdidos = ejercicios.filter(e => e.prescripto);
  const masViejoVigente = vigentes[0] || null;
  const diasParaPrescribir = masViejoVigente
    ? Math.ceil((new Date(masViejoVigente.prescribe_el + 'T00:00:00Z') - ahora) / 86400000)
    : null;

  const sum = (xs, k) => xs.reduce((a, x) => a + x[k], 0);
  return {
    ejercicio_actual: ejActual,
    ultimo_ejercicio_pagado: pagado,
    anios_atraso: aniosAtraso,
    banda: banda.clave,
    banda_etiqueta: banda.etiqueta,
    color: banda.color,
    accion_sugerida: banda.accion,
    ejercicios,
    deuda_impuesto: sum(ejercicios, 'impuesto'),
    deuda_recargos: sum(ejercicios, 'recargo_total'),
    deuda_total: sum(ejercicios, 'total'),
    deuda_exigible: sum(vigentes, 'total'),
    // Desglose de lo EXIGIBLE, no del total: deuda_impuesto y deuda_recargos incluyen los
    // ejercicios ya prescriptos, así que no sirven para explicar la cifra que se puede reclamar.
    exigible_impuesto: sum(vigentes, 'impuesto'),
    exigible_recargos: sum(vigentes, 'recargo_total'),
    deuda_prescripta: sum(perdidos, 'total'),
    ejercicios_prescriptos: perdidos.map(e => e.ejercicio),
    prescribe_el: masViejoVigente ? masViejoVigente.prescribe_el : null,
    interrumpida_el: ejercicios.some(x => x.interrumpido) ? cuenta.interrumpe_prescripcion_el : null,
    dias_para_prescribir: diasParaPrescribir,
    // Art. 169 de la Constitución: de lo que se cobra, el 70 % queda en el municipio.
    perdida_municipal: entero(sum(perdidos, 'total') * 0.7),
    en_riesgo_municipal: entero(sum(vigentes.filter(e => e.ejercicio === (masViejoVigente ? masViejoVigente.ejercicio : null)), 'total') * 0.7)
  };
}

/**
 * Categorías del Impuesto Inmobiliario según la ley 125/91, Libro II «Impuesto al Capital»,
 * Título Único (arts. 54 a 67) y sus adicionales (arts. 68 a 75). Texto verificado en la BACN.
 *
 * Son categorías del TRIBUTO, no de la mora: dicen qué se le cobra a la parcela y con qué tasa.
 * La escala de bandas de arriba clasifica el estado de pago; esta función, el gravamen.
 */
export const CATEGORIAS_LEY = [
  {
    clave: 'inmobiliario',
    etiqueta: 'Impuesto Inmobiliario',
    tasa: '1 %',
    base: 'Valuación fiscal del Servicio Nacional de Catastro (art. 60)',
    articulo: 'art. 61',
    nota: 'Tasa general sobre el valor fiscal.'
  },
  {
    clave: 'rural_pequeno',
    etiqueta: 'Inmueble rural menor a 5 ha',
    tasa: '0,50 %',
    base: 'Valuación fiscal',
    articulo: 'art. 61',
    nota: 'Tasa reducida a la mitad, «siempre que sea única propiedad destinada a la actividad agropecuaria». El sistema no sabe si es única propiedad: hay que confirmarlo con el contribuyente.'
  },
  {
    clave: 'baldio',
    etiqueta: 'Adicional a baldíos',
    tasa: '4 ‰ en la Capital · 1 ‰ en los municipios del interior',
    base: 'Valuación fiscal',
    articulo: 'arts. 68 a 70',
    nota: 'Baldío es el inmueble «que carece de edificaciones y mejoras o en los cuales el valor de las mismas representan menos del 10 % del valor de la tierra» (art. 69). Solo en la Capital y en las áreas urbanas de los demás municipios.'
  },
  {
    clave: 'gran_extension',
    etiqueta: 'Adicional a inmuebles rurales de gran extensión',
    tasa: 'escala del art. 74 (la tabla está en el PDF oficial, no en el texto publicado)',
    base: 'Avaluación fiscal del inmueble (art. 73)',
    articulo: 'arts. 71 a 75',
    nota: 'Se suman las superficies de inmuebles adyacentes del mismo propietario, del cónyuge y de los hijos bajo patria potestad (art. 72). Los latifundios llevan un recargo adicional del 50 % sobre esa escala (art. 74, inc. b).'
  }
];

/** Exenciones y rebajas que hay que descartar antes de reclamar una deuda (arts. 57 a 59). */
export const EXENCIONES_LEY = {
  articulo: 'art. 57',
  casos: [
    'Inmuebles del Estado y de las Municipalidades (con excepciones para entes descentralizados con actividad comercial)',
    'Entidades religiosas afectadas a servicio público; bienes de beneficencia y enseñanza',
    'Monumentos históricos nacionales',
    'Asociaciones de utilidad pública afectadas a hospitales, hospicios y similares',
    'Sedes diplomáticas y consulares de gobiernos extranjeros',
    'Sedes sociales de partidos políticos, instituciones educativas, culturales, sociales, deportivas, sindicales o de socorros mutuos',
    'Inmuebles cedidos en usufructo gratuito a las entidades de los incisos b) y e)',
    'Veteranos y mutilados de la Guerra del Chaco, si habitan el inmueble',
    'Inmuebles del IBR mientras no se transfieran',
    'Parques nacionales, reservas ecológicas declaradas por ley y asientos de parcialidades indígenas'
  ],
  parciales: [
    'Calamidades naturales: el impuesto puede reducirse hasta en un 50 % (art. 58)',
    'Adjudicatarios de lotes del IBR: exentos por cinco años (art. 59)'
  ]
};

/**
 * Qué categorías le caben a una parcela, con lo que se sabe de la liquidación.
 * Es una lectura indicativa: la ley pide datos que la planilla no trae (única propiedad,
 * superficies adyacentes del grupo familiar), y eso se avisa en cada caso.
 */
export function categoriasDe(cuenta = {}) {
  const urbano = cuenta.tipo === 'urbano' || (cuenta.zona != null && cuenta.lote != null);
  const ha = Number(cuenta.hectareas) || 0;
  const tierra = Number(cuenta.valor_tierra) || 0;
  const edificado = Number(cuenta.valor_edificado) || 0;
  const salida = [];

  const pequenoRural = !urbano && ha > 0 && ha < 5;
  salida.push({
    ...CATEGORIAS_LEY[pequenoRural ? 1 : 0],
    aplica: true,
    verificar: pequenoRural ? 'La tasa reducida exige que sea única propiedad agropecuaria del titular.' : null
  });

  // Baldío (art. 69): sin mejoras, o mejoras por debajo del 10 % del valor de la tierra.
  if (urbano && tierra > 0) {
    const pct = edificado / tierra * 100;
    if (pct < 10) {
      salida.push({
        ...CATEGORIAS_LEY[2],
        aplica: true,
        detalle: edificado === 0
          ? 'La liquidación DNIT no le reconoce valor edificado.'
          : `Lo edificado vale el ${Math.round(pct * 10) / 10} % del valor de la tierra, por debajo del 10 % del art. 69.`,
        // En Piribebuy la liquidación trae 0 m² edificados en casi nueve de cada diez parcelas
        // urbanas, también donde el mapa muestra construcciones. Aplicar el adicional sin mirar el
        // terreno sería cobrarle de más a quien sí construyó y nunca lo declaró.
        verificar: edificado === 0
          ? 'La liquidación dice 0 m² edificados, pero eso puede ser obra no declarada y no un baldío. Comparar con la capa de edificios (OpenStreetMap) y con el relevamiento del inspector antes de aplicar el adicional. Confirmar además que la parcela esté dentro del área urbana.'
          : 'Confirmar que la parcela esté dentro del área urbana del municipio.'
      });
    }
  }

  // Gran extensión (arts. 71 a 75): la escala no está en el texto publicado, así que solo se señala.
  if (!urbano && ha >= 5) {
    salida.push({
      ...CATEGORIAS_LEY[3],
      aplica: true,
      detalle: `${ha.toLocaleString('es-PY', { maximumFractionDigits: 2 })} ha en esta parcela.`,
      verificar: 'Hay que sumar las superficies adyacentes del titular, su cónyuge y sus hijos bajo patria potestad (art. 72) para saber en qué tramo de la escala cae.'
    });
  }
  return salida;
}

/**
 * Historial completo del impuesto, ejercicio por ejercicio: los pagados y los adeudados.
 * `estadoDeCuenta` solo devuelve los impagos; esto agrega los años cubiertos, con el impuesto
 * reconstruido de cada uno, para la ficha del terreno y el informe del lote.
 */
export function historialCompleto(cuenta, opciones = {}) {
  const e = estadoDeCuenta(cuenta, opciones);
  const ajustes = opciones.ajustes || AJUSTE_VALUACION;
  const venc = opciones.vencimiento || VENCIMIENTO_EJERCICIO;
  const desde = Number(cuenta.ejercicio_desde) || (e.ejercicios[0]?.ejercicio ?? e.ejercicio_actual);
  const anual = Number(cuenta.impuesto_anual) || 0;
  const impagos = new Map(e.ejercicios.map(x => [x.ejercicio, x]));
  const pago = cuenta.ultimo_pago || {};
  const filas = [];
  for (let a = desde; a <= e.ejercicio_actual; a++) {
    const x = impagos.get(a);
    if (x) { filas.push({ ...x, estado: x.prescripto ? 'prescripto' : 'adeudado' }); continue; }
    filas.push({
      ejercicio: a,
      impuesto: a === e.ejercicio_actual ? anual : impuestoDelEjercicio(anual, a, e.ejercicio_actual, ajustes),
      reconstruido: a !== e.ejercicio_actual,
      vence_el: vencimientoDe(a, venc).toISOString().slice(0, 10),
      multa: 0, interes: 0, recargo_total: 0, meses_de_mora: 0,
      estado: 'pagado',
      pagado_el: a === pago.ejercicio_cubierto ? (pago.fecha || null) : null
    });
    filas[filas.length - 1].total = filas[filas.length - 1].impuesto;
  }
  return filas;
}

/** Urgencia para ordenar la cartera: primero lo que está por perderse y vale más. */
export function urgencia(estado) {
  if (!estado || estado.banda === 'al_dia') return 0;
  const dias = estado.dias_para_prescribir;
  const cercania = dias == null ? 1 : Math.max(0, 1 - Math.min(dias, 1825) / 1825);
  return cercania * 1000 + Math.log10(1 + (estado.deuda_exigible || 0));
}
