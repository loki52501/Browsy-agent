#!/usr/bin/env bash
# Puts a pushed commit live: stops the Browsy service, checks the commit out in the live checkout, builds
# CATScan's screens,
# records the commit it replaces, starts the service again, and prints how to roll back.
# It refuses a commit that is not on origin, and a live checkout with changes of its own.
#
#   scripts/deploy-live.sh <commit>
set -euo pipefail
# This file is replaced by the checkout below, while bash is still reading it: run from a copy.
if [ -z "${BROWSY_DEPLOY_COPY:-}" ]; then
  copy=$(mktemp)
  cp "$0" "$copy"
  BROWSY_DEPLOY_COPY=1 exec bash "$copy" "$@"
fi
LIVE=${BROWSY_LIVE:-/home/admin/browsy-live}
APP="$LIVE/app"
UNIT=browsy
wanted=${1:?usage: scripts/deploy-live.sh <commit>}

cd "$APP"
git fetch --quiet origin
commit=$(git rev-parse --verify --quiet "${wanted}^{commit}") || { echo "Refused: $wanted is not a commit this checkout knows, even after fetching origin." >&2; exit 1; }
if [ -z "$(git branch -r --contains "$commit" --format='%(refname)' | grep '^refs/remotes/origin/')" ]; then
  echo "Refused: $commit is not on any branch of origin. Push it first." >&2
  exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "Refused: the live checkout $APP has changes of its own:" >&2
  git status --short >&2
  exit 1
fi
previous=$(git rev-parse HEAD)
if [ "$previous" = "$commit" ]; then
  echo "Already live: $commit"
  exit 0
fi

# Stopping lets running tasks stop, browsers and machines close and the recorder flush (TimeoutStopSec in the unit).
sudo systemctl stop "$UNIT"
git checkout --quiet --detach "$commit"
# The service's own packages (pg, optional: the Postgres stores) and CATScan's screens, a build output
# git does not keep, for this commit.
(npm ci --silent --omit=dev --no-audit --no-fund && cd web && npm ci --silent --no-audit --no-fund && npm run --silent build) || {
  echo "The screens did not build; going back to $previous." >&2
  git checkout --quiet --detach "$previous"
  (npm ci --silent --omit=dev --no-audit --no-fund; cd web && npm ci --silent --no-audit --no-fund && npm run --silent build) || true
  sudo systemctl start "$UNIT"
  exit 1
}
printf '%s %s replaced %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$commit" "$previous" >> "$LIVE/deploys.log"
sudo systemctl start "$UNIT"
sleep 3
state=$(systemctl is-active "$UNIT" || true)
echo "Live: $commit ($(git log -1 --format=%s "$commit")), service $state."
echo "It replaced $previous. To roll back: $APP/scripts/deploy-live.sh $previous"
[ "$state" = active ] || { echo "The service is not active: journalctl -u $UNIT -n 50" >&2; exit 1; }
