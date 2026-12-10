# Cobro de la mora catastral: escala, procedimiento y por qué el municipio pierde recursos

> **Los datos de deuda del sistema son ficticios.** Las cuentas corrientes catastrales, el valor
> fiscal y el impuesto salen de las planillas públicas de la DNIT; la geometría, del parcelario del
> SNC. El contribuyente, las fechas de pago y la deuda los genera
> `scripts/morosidad-ficticia.mjs`, porque la DNIT **no publica propietario ni estado de pago**.
> Sirven para diseñar y probar el circuito de cobro, no para reclamarle nada a nadie.

## 1. El problema: la plata se pierde sola

El Impuesto Inmobiliario lo recauda el municipio y, por el **art. 169 de la Constitución Nacional**,
el **70 %** de lo recaudado queda en su propiedad. Esa es la caja que se evapora cuando una cuenta
queda sin gestionar.

Y se evapora por plazo, no por decisión. **Ley 125/91, art. 164**:

> «La acción para el cobro de los tributos prescribirá a los cinco (5) años contados a partir del
> 1° de enero del año siguiente a aquél en que la obligación debió cumplirse.»

Consecuencia operativa, y es la clave de todo el módulo: **cada 1 de enero el municipio pierde,
automáticamente, el ejercicio de hace seis años.** El 1 de enero de 2027 prescribe el ejercicio
2021. Nadie firma esa pérdida; ocurre si nadie hizo nada.

Por eso la escala corta en 5 años: el rojo no significa «muy atrasado», significa **«esto se está
cayendo del cobro»**.

## 2. La escala

| Color | Banda | Atraso | Acción | Fundamento |
|---|---|---|---|---|
| 🟢 Verde | Al día | 0 ejercicios | **Felicitación** y promoción | Retención del buen pagador |
| 🔵 Azul | Atrasada, menos de 2 años | 1 ejercicio | **Recordatorio** | Sin riesgo de plazo todavía |
| 🟠 Ámbar | Atrasada, de 2 a 5 años | 2 a 5 ejercicios | **Intimación** y convenio de pago | El ejercicio más viejo se acerca al art. 164 |
| 🔴 Rojo | Más de 5 años | 6 o más | **Acción judicial** | Hay ejercicios prescriptos o a punto de prescribir |

El pedido original fijó verde, azul y rojo; el tramo de 2 a 5 años quedó sin color y acá se pinta
**ámbar**, que es el que queda libre entre el azul y el rojo. Está definido en un solo lugar
(`morosidadEscala.js`, constante `BANDAS`) y de ahí lo toman el mapa, las tablas y la ficha.

### Lo que realmente ordena el trabajo no es el color

El color agrupa; lo que prioriza es **`dias_para_prescribir`**: los días que faltan para que
prescriba el **ejercicio impago más viejo** de esa cuenta. Dos cuentas rojas no son iguales — una
que pierde Gs 4.800.000 en 22 días va antes que una que pierde Gs 300.000 en 2 años. El orden por
defecto de la cartera (`orden=urgencia`) combina esa cercanía con el monto exigible.

## 3. El procedimiento que evita la pérdida

El art. 164 fija el plazo, pero el **art. 165** da la salida: seis actos **interrumpen** la
prescripción, y al interrumpirse «no se considerará el tiempo corrido con anterioridad» — el
contador vuelve a cero.

| # | Acto que interrumpe (art. 165) | Quién lo hace en el municipio |
|---|---|---|
| 1 | Acta final de inspección firmada por el deudor, o por dos testigos si se niega | Inspector de campo |
| 2 | Determinación del tributo notificada, o declaración jurada del contribuyente | Liquidaciones |
| 3 | Reconocimiento expreso o tácito de la deuda | Mesa de atención |
| 4 | **Pago parcial** | Caja |
| 5 | **Pedido de prórroga o facilidades de pago** | Mesa de atención |
| 6 | Actuaciones jurisdiccionales de cobro de deuda determinada y notificada | Asesoría jurídica |

Los incisos 4 y 5 son los baratos: **un pago parcial, por chico que sea, o un convenio de pago
firmado, resetea el plazo de cinco años.** Conseguir que alguien pague Gs 50.000 y firme un
convenio vale más, en términos de plazo, que diez intimaciones sin respuesta.

El **art. 166** agrega que cualquier petición o recurso del interesado **suspende** el curso de la
prescripción hasta que se resuelva. No lo reinicia: lo congela.

### Circuito anual propuesto

1. **Enero — corte y foto.** Regenerar la cartera. Listar los ejercicios que prescriben el 1 de
   enero siguiente: ese es el presupuesto de pérdida del año si no se actúa.
2. **Febrero a abril — campaña del verde y el azul.** Pronto pago y descuento al contado sobre el
   ejercicio corriente; nota de reconocimiento al que está al día. Es la recaudación más barata.
3. **Marzo a junio — ámbar.** Intimación con estado de cuenta y oferta de convenio. Meta explícita:
   **firma de convenio o pago parcial**, para interrumpir (art. 165, incs. 4 y 5).
4. **Durante todo el año — rojo, por fecha.** Trabajar por `dias_para_prescribir` ascendente.
   Certificado de deuda y demanda antes del vencimiento del plazo (art. 165, inc. 6).
5. **Campo.** Cada inspección que llega a un inmueble en mora debe cerrarse con **acta firmada**:
   es el inciso 1, e interrumpe igual que un pago. El módulo de inspectores ya levanta acta.
6. **Octubre a diciembre — último llamado** a lo que prescribe el 1 de enero.
7. **Cierre.** Informar qué prescribió y por qué. Lo que prescribe sin un solo acto interruptivo es
   una falla del circuito, no del contribuyente.

### Palancas administrativas que conviene tener en la ordenanza

- **Certificado de no adeudar** exigido para habilitación comercial, permiso de obra, transferencia
  y cualquier trámite municipal. Es el que trae a la gente al mostrador.
- **Convenio de pago** con cuota mínima accesible: cuanto más fácil de firmar, más veces se
  interrumpe la prescripción.
- **Descuento por pago al contado** del ejercicio corriente, y por regularizar la deuda completa.
- **Certificado de deuda** como título para el juicio ejecutivo, con el circuito de firma resuelto
  de antemano para que no sea el cuello de botella de diciembre.

> **A verificar antes de aplicar:** el art. 171 (multa por mora del 4 % al 14 % más interés mensual
> que fija el Poder Ejecutivo) está en el Libro V, y el **art. 150 circunscribe ese libro a los
> tributos que recauda la Administración Tributaria**. Para el inmobiliario cobrado por el
> municipio, el recargo lo define la **ordenanza tributaria municipal**. El sistema calcula multa e
> interés como **estimación** y así los rotula: hay que reemplazar esos porcentajes por los de la
> ordenanza vigente antes de usarlos en una intimación.

## 4. Las categorías del tributo según la ley

Son distintas de las bandas de mora: las bandas dicen **cómo viene pagando**, las categorías dicen
**qué se le cobra**. Ley 125/91, **Libro II «Impuesto al Capital», Título Único** (arts. 54 a 67) y
sus adicionales (arts. 68 a 75). Texto verificado contra la publicación de la BACN.

| Categoría | Tasa | Artículo |
|---|---|---|
| Impuesto Inmobiliario | **1 %** sobre la valuación fiscal | art. 61 |
| Inmueble rural menor a 5 ha | **0,50 %**, «siempre que sea única propiedad destinada a la actividad agropecuaria» | art. 61 |
| Adicional a baldíos | **4 ‰** en la Capital · **1 ‰** en los municipios del interior | arts. 68 a 70 |
| Adicional a inmuebles rurales de gran extensión | escala del art. 74; los latifundios llevan **+50 %** sobre esa escala | arts. 71 a 75 |

- **Base imponible (art. 60):** «la valuación fiscal de los inmuebles establecida por el Servicio
  Nacional de Catastro». Se ajusta anualmente de forma gradual hasta el valor de mercado, en un
  período no menor a cinco años, con dos topes: la variación del IPC de los doce meses anteriores al
  1 de noviembre, y un **máximo del 15 %** de incremento anual. En inmuebles rurales las mejoras no
  integran la base.
- **Baldío (art. 69):** el inmueble «que carece de edificaciones y mejoras o en los cuales el valor
  de las mismas representan menos del 10 % del valor de la tierra».
- **Gran extensión (art. 72):** se suman las superficies de inmuebles adyacentes del mismo
  propietario o poseedor, del cónyuge y de los hijos bajo patria potestad.
- **Exenciones (art. 57), incisos a) a j):** Estado y municipalidades, entidades religiosas,
  monumentos históricos nacionales, asociaciones de utilidad pública con hospitales u hospicios,
  sedes diplomáticas, sedes de partidos y de instituciones educativas, culturales, deportivas o
  sindicales, usufructos gratuitos a esas entidades, veteranos y mutilados de la Guerra del Chaco
  que habiten el inmueble, inmuebles del IBR no transferidos, y parques nacionales, reservas
  ecológicas declaradas por ley y asientos de parcialidades indígenas. Hay además reducción de hasta
  el 50 % por calamidad natural (art. 58) y exención por cinco años para adjudicatarios del IBR
  (art. 59). **No hay mínimo no imponible.**

### Dos cosas que no cierran y conviene saber

1. **Cuánto le queda al municipio.** El **art. 75** de la ley dice que a cada municipalidad le
   corresponde el **50 %** de la recaudación del inmobiliario y del adicional a baldíos urbanos.
   Pero el **art. 169 de la Constitución**, de 1992 y por lo tanto posterior, fija el **70 %**. Y la
   propia planilla de la DNIT trae la columna `70% DEL IMPUESTO INMOBILIARIO`. El sistema calcula
   con **70 %**, que es lo que se aplica en los hechos.
2. **La escala del art. 74 no está en el texto publicado.** En la página de la BACN aparece como
   «(VER PDF)», así que los tramos de hectáreas y sus tasas hay que sacarlos del PDF oficial antes
   de liquidar el adicional rural.

### El dato que más sorprende de Piribebuy

De las **9.317 cuentas urbanas**, **8.312 (89 %)** figuran en la liquidación DNIT con **valor
edificado 0**. Por la letra del art. 69, todas serían baldíos y les cabría el adicional. Pero al
abrir el informe de varias de ellas aparecen edificios en el mapa de OpenStreetMap: no son baldíos,
es **obra no declarada**.

Esto no se resuelve cobrando el adicional a ciegas — sería cobrarle de más justamente a quien
construyó. Se resuelve relevando: el módulo de edificios del visor ya compara los m² del mapa contra
los declarados, y el de inspectores ya levanta acta. Por eso la ficha marca el caso con un **«A
verificar»** en vez de afirmar que la parcela es un baldío.

## 5. Cómo se calcula la deuda de cada ejercicio

Tres reglas, y ninguna es obvia:

**1. Cada ejercicio se liquida sobre SU valuación fiscal, no sobre la de hoy.** El art. 60 dice que
el valor «será ajustado anualmente en forma gradual hasta alcanzar el valor real de mercado». Cobrar
el ejercicio 2021 con el impuesto de 2026 es cobrar de más. Pero la DNIT publica **una sola
planilla, la del ejercicio corriente**: no hay serie histórica. Así que el impuesto de los años
anteriores se **reconstruye** deshaciendo el ajuste anual, con la serie de
`AJUSTE_VALUACION` en `morosidadEscala.js`. Esa serie es una aproximación a la inflación y hay que
**reemplazarla por los coeficientes que el municipio aplicó realmente** antes de usar los importes
en una intimación. En pantalla cada año reconstruido va marcado con un asterisco y su explicación.

**2. La mora corre desde el vencimiento del pago, no desde el 1 de enero.** El art. 56 fija el hecho
imponible el primer día del año civil, pero el art. 62 deja la «forma y oportunidad del pago» en
manos de la Administración: la fecha sale de la **ordenanza tributaria del municipio**. El sistema
usa el 30 de septiembre (`VENCIMIENTO_EJERCICIO`); cambiarlo por el del municipio. Antes de esa
fecha no hay ni multa ni interés, así que el ejercicio corriente casi nunca lleva el recargo
completo.

**3. La multa es única y el interés es diario.** Art. 171: multa del 4 % al 14 % según los meses de
atraso, con tope del 14 % a partir del quinto mes — para deuda de años es siempre 14 %. El interés
es mensual «calcularse día por día», o sea simple, no compuesto; la tasa la fija el Poder Ejecutivo
y no puede superar el interés de plaza para descuento bancario incrementado hasta en un 50 %. El
sistema usa 1,5 % mensual como referencia (`INTERES_MENSUAL_PCT`) y lo rotula como estimación.

Ejemplo real del sistema, cuenta `190160-02/00-000` al 10/12/2026:

| Ejercicio | Impuesto | Multa | Interés | Total | Venció | Mora |
|---|---|---|---|---|---|---|
| 2021* | Gs 1.536.853 | Gs 215.159 | Gs 1.429.273 | Gs 3.181.285 | 30/9/2021 | 62 meses |
| 2024* | Gs 1.861.122 | Gs 260.557 | Gs 725.838 | Gs 2.847.517 | 30/9/2024 | 26 meses |
| 2026 | Gs 2.012.990 | Gs 120.779 | Gs 60.390 | Gs 2.194.159 | 30/9/2026 | 2 meses |

El impuesto crece año a año porque la valuación se ajusta; el recargo baja porque hay menos meses de
mora. El 2026 lleva 6 % de multa, no 14 %, porque recién pasaron dos meses del vencimiento.

## 6. Las tablas de control

`/api/v3/morosidad/cartera?accion=…` devuelve la lista lista para trabajar, ordenada por urgencia:

| Acción | A quién | Para qué |
|---|---|---|
| `judicial` | Rojo | Certificado de deuda y demanda antes del plazo |
| `intimacion` | Ámbar | Intimar y conseguir convenio o pago parcial |
| `recordatorio` | Azul | Aviso con cupón, antes de que escale |
| `felicitacion` | Verde | Reconocimiento y libre deuda |
| `promocion` | Verde + azul | Descuento por pago al contado o adelantado |

`promocion` no es una banda: cruza las dos bandas con mejor comportamiento, que es donde una
promoción rinde.

Filtros útiles: `prescribe_en_dias=90` (lo que se pierde este trimestre), `q=` por nombre, Cta.
Cte., padrón, finca o documento, y `orden=urgencia|deuda|prescripcion|atraso|contribuyente`.

## 7. Dónde está cada cosa

| Archivo | Qué hace |
|---|---|
| `morosidadEscala.js` | Bandas, prescripción (art. 164), recargos (art. 171), urgencia. Módulo puro |
| `scripts/morosidad-ficticia.mjs` | Genera `data/morosidad_ficticia.json` desde el parcelario real y los valores de la DNIT |
| `morosidadServicio.js` | Resumen, cartera, ficha por parcela y GeoJSON para el mapa |
| `server-api.js` | `/api/v3/morosidad/{escala,resumen,cartera,parcela,geojson}` |
| `js/morosidadUI.js` | Capa del visor Premium y bloque en la ficha del terreno |
| `municipal/gestion.html` | Sección **Cuentas y mora**, con las tablas de control |

Por defecto cubre **todas** las parcelas del distrito con impuesto liquidado (27.387 en Piribebuy),
para que cualquier lote que se abra tenga estado de cuenta. El historial de cada parcela se siembra
con su propia clave catastral, así que **no cambia** entre corridas ni al recortar la muestra.

```
node scripts/morosidad-ficticia.mjs                                  # el distrito entero
node scripts/morosidad-ficticia.mjs --dpto D --dist 12 --cantidad 900 --semilla 7
```

Todas las respuestas llevan `ficticio: true` y el aviso completo en el campo `aviso`. La capa del
mapa y la ficha del terreno lo muestran en pantalla.
