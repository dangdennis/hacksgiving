#!/usr/bin/env bash
# Deploy Remy to a Sprite. Only the source is uploaded; the Sprite builds
# everything itself (see deploy/build-on-sprite.sh).
#
#   deploy/sprite.sh [sprite-name]          (default: remy)
#
# Optional, remembered on the Sprite once given: connector gateway URLs, e.g.
#   REMY_ANTHROPIC_BASE_URL=https://api.sprites.dev/v1/gateway/anthropic/<connection_id>
#   REMY_TYPESAFE_BASE_URL=https://api.sprites.dev/v1/gateway/typesafe/<connection_id>
#   REMY_APIFY_BASE_URL=https://api.sprites.dev/v1/gateway/apify/<connection_id>   (found automatically if unset)
set -euo pipefail
NAME=${1:-remy}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
TGZ=$(mktemp --suffix=.tgz)
trap 'rm -f "$TGZ"' EXIT

sprite list 2>/dev/null | grep -qw "$NAME" || sprite create --skip-console "$NAME"
x() { sprite exec -s "$NAME" --no-stdin "$@"; }

echo "==> Checkpoint (restore with: sprite restore <version> -s $NAME)"
sprite checkpoint create -s "$NAME" --comment "Before deploy $(cd "$ROOT" && git rev-parse --short HEAD)" 2>&1 | grep -E "created|rror" || true

echo "==> Uploading source"
# tracked and new (non-ignored) files from the working tree
(cd "$ROOT" && git ls-files -co --exclude-standard -z | tar --null -T - -czf "$TGZ")
HOME_DIR=$(x -- sh -c 'echo $HOME' | tr -d '\r')
sprite file push -s "$NAME" "$TGZ" "$HOME_DIR/remy-src.tgz" >/dev/null
x -- sh -c 'rm -rf ~/remy/src && mkdir -p ~/remy/src && tar -xzf ~/remy-src.tgz -C ~/remy/src && rm ~/remy-src.tgz'

echo "==> Building on the Sprite"
x --env "REMY_ANTHROPIC_BASE_URL=${REMY_ANTHROPIC_BASE_URL:-},REMY_TYPESAFE_BASE_URL=${REMY_TYPESAFE_BASE_URL:-},REMY_APIFY_BASE_URL=${REMY_APIFY_BASE_URL:-}" -- bash "$HOME_DIR/remy/src/deploy/build-on-sprite.sh"

sprite info -s "$NAME" | grep -E 'URL|Auth'
