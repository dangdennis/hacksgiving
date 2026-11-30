#!/usr/bin/env bash
# Runs ON the Sprite: installs the toolchain, builds the clip library and the
# F# app, then (re)starts the Remy service. Safe to re-run; finished steps are skipped.
#
# Layout on the Sprite:
#   ~/remy/src    source tree (replaced on every deploy)
#   ~/remy/data   raw/*.mp3 audio and remy.db (SQLite: recordings, words, loudness,
#                 wishlist, learned chapters); kept between deploys
#   ~/remy/venv   Python env for Whisper
#   ~/remy/app    published F# binary
set -euo pipefail
R=$HOME/remy
# Hold the Sprite awake for the whole build: it pauses when idle, which froze long builds mid-way.
awake() { curl -s -m 10 --unix-socket /.sprite/api.sock -o /dev/null "$@" || true; }
awake -X DELETE http://sprite/v1/tasks/remy-deploy
awake -X POST http://sprite/v1/tasks -H "Content-Type: application/json" -d '{"name":"remy-deploy","expire":"2400s"}'
trap 'awake -X DELETE http://sprite/v1/tasks/remy-deploy' EXIT
SRC=$R/src
export DOTNET_ROOT=$HOME/.dotnet PATH=$HOME/.dotnet:$PATH DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
# The Sprite image has no libicu, and Remy needs no culture-specific behaviour.
export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1

echo "==> Toolchain"
command -v ffmpeg >/dev/null || { sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg >/dev/null; }
if ! dotnet --list-sdks 2>/dev/null | grep -q '^10\.'; then
  curl -fsSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh
  bash /tmp/dotnet-install.sh --channel 10.0 --install-dir "$HOME/.dotnet" >/dev/null
fi
[ -x "$R/venv/bin/python" ] || uv venv -q "$R/venv"
"$R/venv/bin/python" -c 'import faster_whisper' 2>/dev/null || uv pip install -q --python "$R/venv/bin/python" faster-whisper numpy
"$R/venv/bin/python" -c 'import torch, transformers' 2>/dev/null || {
  uv pip install -q --python "$R/venv/bin/python" --index-url https://download.pytorch.org/whl/cpu torch
  uv pip install -q --python "$R/venv/bin/python" transformers
}
"$R/venv/bin/python" -c 'import wordfreq' 2>/dev/null || uv pip install -q --python "$R/venv/bin/python" wordfreq

echo "==> Clip library"
mkdir -p "$R/data"
ln -sfn "$R/data" "$SRC/data"           # the corpus scripts write to <repo>/data
"$R/venv/bin/python" "$SRC/corpus/db.py" migrate   # one-time import of older JSON data
"$R/venv/bin/python" "$SRC/corpus/fetch.py"
"$R/venv/bin/python" "$SRC/corpus/transcribe.py"
"$R/venv/bin/python" "$SRC/corpus/align.py"
"$R/venv/bin/python" "$SRC/corpus/embed.py"
"$R/venv/bin/python" "$SRC/corpus/common_words.py"

# hand-tracking model for the radio dial (served by Remy; tracking runs in the visitor's browser)
mkdir -p "$R/data/models"
[ -s "$R/data/models/hand_landmarker.task" ] || curl -fsSL -o "$R/data/models/hand_landmarker.task" \
  https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task

echo "==> F# build"
dotnet publish "$SRC/src/Remy" -c Release -o "$R/app.new" -v q -nologo
rm -rf "$R/app" && mv "$R/app.new" "$R/app"

echo "==> Service"
# Connector gateway URLs (Anthropic, TypeSafe AI): remembered on the Sprite,
# so later deploys without them keep using them.
mkdir -p "$R/connectors"
[ -f "$R/anthropic-base-url" ] && [ ! -f "$R/connectors/REMY_ANTHROPIC_BASE_URL" ] && mv "$R/anthropic-base-url" "$R/connectors/REMY_ANTHROPIC_BASE_URL"
CONNECTOR_ENV=""
for var in REMY_ANTHROPIC_BASE_URL REMY_TYPESAFE_BASE_URL; do
  val="${!var:-}"
  if [ -n "$val" ]; then echo "$val" > "$R/connectors/$var"; elif [ -f "$R/connectors/$var" ]; then val=$(cat "$R/connectors/$var"); fi
  [ -n "$val" ] && CONNECTOR_ENV="$CONNECTOR_ENV,$var=$val"
done
ENV="ASPNETCORE_URLS=http://0.0.0.0:8080,REMY_DATA=$R/data,DOTNET_ROOT=$HOME/.dotnet,DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1,REMY_PYTHON=$R/venv/bin/python,REMY_INGEST=$SRC/corpus/ingest.py"
# Claude spending caps (src/Remy/Usage.fs): the whole app's daily total. Per-account, learner and
# radio shares keep their defaults.
ENV="$ENV,REMY_DAILY_USD=20"
ENV="$ENV,REMY_LEARN_SECTIONS_PER_DAY=40,REMY_PROACTIVE_PER_DAY=20,REMY_LIBRARY_MAX_HOURS=120,REMY_LEARNER_DAILY_USD=4"   # let the learner run harder
ENV="$ENV$CONNECTOR_ENV"
# speech-to-text for voice input (keeps Whisper loaded; local only)
sprite-env services delete remy-stt >/dev/null 2>&1 || true
sprite-env services create remy-stt --cmd "$R/venv/bin/python" --args "$SRC/corpus/stt_server.py" \
  --dir "$R" --env "WHISPER_THREADS=4" --no-stream >/dev/null
sprite-env services delete remy >/dev/null 2>&1 || true
pkill -f "corpus/ingest.py add" 2>/dev/null || true   # a learner job interrupted by the restart is retried
sprite-env services create remy --cmd "$R/app/Remy" --dir "$R/app" --env "$ENV" --http-port 8080 --no-stream >/dev/null
for i in $(seq 1 30); do curl -sf localhost:8080/healthz && echo && exit 0; sleep 1; done
echo "Remy did not come up; see /.sprite/logs/services/remy.log" >&2; exit 1
