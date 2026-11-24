#!/usr/bin/env bash
# Deploy Remy to a Sprite: publish a self-contained F# binary, push it and the
# clip library, then run it as a Sprite service on port 8080.
#
#   deploy/sprite.sh [sprite-name]          (default: remy)
#
# Needs: sprite CLI logged in, .NET SDK, and data/raw + data/words built by
# corpus/fetch.py and corpus/transcribe.py.
# Optional: REMY_ANTHROPIC_BASE_URL=<Sprites connector gateway URL for Anthropic>
set -euo pipefail
NAME=${1:-remy}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT

echo "==> Publishing F# binary"
dotnet publish "$ROOT/src/Remy" -c Release -r linux-x64 --self-contained \
  -p:PublishSingleFile=true -p:InvariantGlobalization=true -o "$OUT/app" >/dev/null
mkdir -p "$OUT/app/data" && cp -r "$ROOT/data/raw" "$ROOT/data/words" "$OUT/app/data/"
tar -C "$OUT" -czf "$OUT/remy.tgz" app

if ! sprite list 2>/dev/null | grep -qw "$NAME"; then
  echo "==> Creating Sprite $NAME"
  sprite create --skip-console "$NAME"
fi

x() { sprite exec -s "$NAME" --no-stdin -- "$@"; }
HOME_DIR=$(x sh -c 'echo $HOME' | tr -d '\r')

echo "==> Installing ffmpeg"
x sh -c 'command -v ffmpeg >/dev/null || (sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg >/dev/null)'

echo "==> Uploading app and clip library"
sprite file push -s "$NAME" "$OUT/remy.tgz" "$HOME_DIR/remy.tgz"
x sh -c 'rm -rf ~/remy && mkdir -p ~/remy && tar -xzf ~/remy.tgz -C ~/remy --strip-components=1 && rm ~/remy.tgz'

echo "==> (Re)starting service"
ENV="ASPNETCORE_URLS=http://0.0.0.0:8080,REMY_DATA=$HOME_DIR/remy/data"
[ -n "${REMY_ANTHROPIC_BASE_URL:-}" ] && ENV="$ENV,REMY_ANTHROPIC_BASE_URL=$REMY_ANTHROPIC_BASE_URL"
x sprite-env services delete remy >/dev/null 2>&1 || true
x sprite-env services create remy --cmd "$HOME_DIR/remy/Remy" \
  --dir "$HOME_DIR/remy" --env "$ENV" --http-port 8080 --no-stream

sprite info -s "$NAME"
