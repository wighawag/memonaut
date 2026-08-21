#!/usr/bin/env bash
# Rasterise the brand sources. Sources are the .svg files in this directory;
# preview.png and icon.png are generated and should never be hand-edited.
#
# Needs Inkscape (rasteriser) and ImageMagick (downsampler) on PATH.
set -euo pipefail

cd "$(dirname "$0")"

# --- drift check -------------------------------------------------------------
# The beam, the match and the lamp appear in three files: logo.svg, icon.svg and
# preview.svg. That duplication is deliberate (each needs different ink and a
# different frame) but it can silently rot, so compare the geometry and fail
# loudly rather than shipping three marks that no longer match.
geom() { grep -o 'd="M52 48[^"]*"\|d="M122 112[^"]*"\|r="32"\|r="14"' "$1" | tr -d ' ' | sort; }
for f in icon.svg preview.svg; do
	if [ "$(geom logo.svg)" != "$(geom "$f")" ]; then
		echo "error: mark geometry in $f has drifted from logo.svg" >&2
		diff <(geom logo.svg) <(geom "$f") >&2 || true
		exit 1
	fi
done

# --- render ------------------------------------------------------------------
# Rendered at 2x and downsampled: the mark is a hard-edged wedge and rasterising
# straight to the target size visibly stairsteps its arc.
inkscape preview.svg -o /tmp/memonaut-preview@2x.png -w 2560 >/dev/null 2>&1
magick /tmp/memonaut-preview@2x.png -resize 1280x640 -strip preview.png

inkscape icon.svg -o /tmp/memonaut-icon@2x.png -w 1024 >/dev/null 2>&1
magick /tmp/memonaut-icon@2x.png -resize 512x512 -strip icon.png

echo "wrote media/preview.png (1280x640) and media/icon.png (512x512)"
