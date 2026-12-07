#!/usr/bin/env bash
# Real ffmpeg transcode — the step Workers cannot do in-request.
# Usage: ./scripts/transcode.sh in.mp3 out.mp3 [target_mb]   (audio)
#        ./scripts/transcode.sh in.mp4 out.mp4 [target_mb]   (video)
# Recipes verified on real files 2026-12-06 (see src/lib/media.ts).
# Metadata (title/artist/album/cover) is preserved, never stripped.
set -euo pipefail
IN="$1"; OUT="$2"; TARGET="${3:-19}"
EXT="${IN##*.}"
if [[ "$EXT" == "mp3" || "$EXT" == "m4a" || "$EXT" == "wav" ]]; then
  ffmpeg -y -i "$IN" -c:a libmp3lame -b:a 128k -id3v2_version 3 -write_id3v2 1 "$OUT"
elif [[ "$EXT" == "mp4" || "$EXT" == "mov" ]]; then
  ffmpeg -y -i "$IN" -vf scale=854:-2 -c:v libx264 -preset veryfast -crf 26 -c:a aac -b:a 96k "$OUT"
else
  ffmpeg -y -i "$IN" -vf scale=2560:-2 -q:v 6 "$OUT"
fi
ls -lh "$OUT"
