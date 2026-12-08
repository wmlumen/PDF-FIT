#!/bin/bash
# Backfill de id_parcela (SNC) + re-vinculacion de edificios OSM, para TODOS los distritos del pais.
#
# Uso:
#   bash scripts/actualizar-pais.sh
#
# Se salta solo los distritos que ya estan al dia (sin id_parcela nulos en su parcelario), asi que:
#   - es idempotente: correrlo de nuevo nunca rehace trabajo ya hecho;
#   - es seguro de interrumpir y reanudar (Ctrl+C y volver a correrlo retoma donde quedo);
#   - no corre dos veces a la vez (usa un lock en data/edificios/).
#
# La lista de distritos se arma sola a partir de data/parcelario/<DPTO>_<DIST>.geojson: no depende
# de ninguna lista externa, asi que cubre el 100% de los distritos descargados, siempre.
set -u
cd "$(dirname "$0")/.." || exit 1

DIR_EDIF="data/edificios"
LOG="$DIR_EDIF/_actualizacion_nacional.log"
RESUMEN="$DIR_EDIF/_actualizacion_nacional_resumen.tsv"
LOCK="$DIR_EDIF/.actualizacion_nacional.lock"
FGB="data/osm/edificios_py.fgb"

mkdir -p "$DIR_EDIF"

if [ -f "$LOCK" ]; then
  echo "Ya hay una actualizacion corriendo (lock: $LOCK, pid $(cat "$LOCK" 2>/dev/null)). No se lanza otra." | tee -a "$LOG"
  exit 1
fi
echo "$$" > "$LOCK"
trap 'rm -f "$LOCK"' EXIT

[ -f "$RESUMEN" ] || printf 'dpto\tdist\tbackfill_ok\tedificios_ok\n' > "$RESUMEN"

# Lista de distritos: todo lo que haya en data/parcelario/<L>_<N>.geojson (ordenado letra, numero).
mapfile -t DISTRITOS < <(
  for f in data/parcelario/*.geojson; do
    b=$(basename "$f" .geojson)
    case "$b" in
      [A-Z]_*) echo "${b%%_*} ${b#*_}" ;;
    esac
  done | sort -t_ -k1,1 -k2,2n -V
)

TOTAL=${#DISTRITOS[@]}
N=0
echo "" >> "$LOG"
echo "=== Arranca actualizacion nacional: $TOTAL distritos encontrados en data/parcelario/ ($(date '+%Y-%m-%d %H:%M:%S')) ===" >> "$LOG"

for par in "${DISTRITOS[@]}"; do
  read -r dpto dist <<< "$par"
  N=$((N + 1))

  NULLS=$(python3 -c "
import json, io
try:
    with io.open('data/parcelario/${dpto}_${dist}.geojson', encoding='utf-8') as f:
        d = json.load(f)
    print(sum(1 for x in (d.get('features') or []) if (x.get('properties') or {}).get('id_parcela') is None))
except Exception:
    print(-1)
" 2>/dev/null)

  if [ "$NULLS" = "0" ]; then
    echo "[$N/$TOTAL] $dpto $dist: ya al dia (0 sin id), se salta. $(date '+%Y-%m-%d %H:%M:%S')" >> "$LOG"
    continue
  fi

  echo "" >> "$LOG"
  echo "=== [$N/$TOTAL] $dpto $dist ($NULLS sin id) $(date '+%Y-%m-%d %H:%M:%S') ===" >> "$LOG"

  BOK=0
  python3 scripts/backfill-id-parcela.py --dpto "$dpto" --dist "$dist" >> "$LOG" 2>&1 && BOK=1

  EOK=0
  node scripts/osm-edificios.mjs --dpto "$dpto" --dist "$dist" --fgb "$FGB" >> "$LOG" 2>&1 && EOK=1

  printf '%s\t%s\t%s\t%s\n' "$dpto" "$dist" "$BOK" "$EOK" >> "$RESUMEN"
  echo "--- fin $dpto $dist (backfill=$BOK edificios=$EOK) $(date '+%Y-%m-%d %H:%M:%S') ---" >> "$LOG"
done

echo "" >> "$LOG"
echo "TODO TERMINADO: $N/$TOTAL distritos revisados ($(date '+%Y-%m-%d %H:%M:%S'))" >> "$LOG"
echo "PROCESO_COMPLETO" >> "$LOG"
