#!/usr/bin/env bash
# Regenerate the PWA manifest icons from the App-Router master icon.
# One-time dev step (host-only; needs ImageMagick `convert`). Outputs are committed,
# so the app container never runs this. Re-run after changing src/app/icon.png.
#
#   ./scripts/gen-pwa-icons.sh
#
set -euo pipefail
cd "$(dirname "$0")/.."

SRC=src/app/icon.png
OUT=public/icons
mkdir -p "$OUT"

# "any" purpose — straight downscales of the master.
convert "$SRC" -resize 512x512 "$OUT/icon-512.png"
convert "$SRC" -resize 192x192 "$OUT/icon-192.png"

# "maskable" purpose — Android crops adaptive icons to a circle/squircle, cutting the
# outer ~20%. The master's card has a vertical gradient, so a solid pad colour leaves a
# visible card edge. Instead fill the pad with a heavily-blurred upscale of the icon (a
# seamless soft-dark extension), then place the sharp runner at 80% so it's never clipped.
for sz in 192 512; do
  pad=$(( sz * 80 / 100 ))
  blur=$(( sz / 20 ))
  convert -size "${sz}x${sz}" xc:none \
    \( "$SRC" -resize "${sz}x${sz}" -blur "0x${blur}" \) -gravity center -composite \
    \( "$SRC" -resize "${pad}x${pad}" \) -gravity center -composite \
    -alpha remove -alpha off -depth 8 \
    "$OUT/icon-${sz}-maskable.png"
done

echo "Wrote:"
ls -1 "$OUT"
