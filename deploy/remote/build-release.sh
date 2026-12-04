#!/usr/bin/env bash
set -Eeuo pipefail
umask 022

[[ $(id -un) == ocm-clinic-build ]] || { echo 'Isolated build account required.' >&2; exit 1; }
# Git invokes this only in the isolated fetch unit. The build unit has no credential.
if [[ $# -eq 1 && -n ${CREDENTIALS_DIRECTORY:-} ]]; then
  case "$1" in
    "Username for 'https://github.com': ") printf '%s\n' x-access-token ;;
    "Password for 'https://x-access-token@github.com': ") cat "$CREDENTIALS_DIRECTORY/github-read-token" ;;
    *) exit 1 ;;
  esac
  exit
fi
[[ ( $# -eq 2 || $# -eq 3 ) && $1 =~ ^[0-9a-f]{40}$ && $2 = /* ]] || {
  echo 'Usage: build-release.sh FULL_SHA ABSOLUTE_DIRECTORY [fetch|build]' >&2; exit 1;
}
sha=$1
target=$2
mode=${3:-both}
if [[ $mode == fetch || $mode == both ]]; then
  mkdir -- "$target"
  cd -- "$target"
  git init -q
  if [[ -n ${CREDENTIALS_DIRECTORY:-} && -f $CREDENTIALS_DIRECTORY/github-read-token ]]; then
    export GIT_ASKPASS=$0
  fi
  GIT_TERMINAL_PROMPT=0 git -c credential.helper= -c credential.useHttpPath=false -c http.followRedirects=false \
    fetch -q --no-tags --no-recurse-submodules --depth=1 https://github.com/rajmahal18/RVerse-Clinic.git "$sha"
  git checkout -q --detach FETCH_HEAD
  [[ $(git rev-parse HEAD) == "$sha" ]] || exit 1
  if [[ $mode == fetch ]]; then
    exec tar --hard-dereference -cf - -- prisma/schema.prisma prisma/migrations
  fi
fi
[[ $mode == build || $mode == both ]] || exit 1
cd -- "$target"
[[ $(git rev-parse HEAD) == "$sha" ]] || exit 1
export NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
export npm_config_include=dev
export DATABASE_URL=postgresql://127.0.0.1:9/synthetic DIRECT_URL=postgresql://127.0.0.1:9/synthetic
export APP_BASE_URL=https://ocmtheclinic.barmm.gov.ph AUTH_COOKIE_SECURE=true TRUST_PROXY_HEADERS=false
export AUTH_SECRET=$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')
npm ci --no-audit >&2
npm exec --offline -- next typegen >&2
npm run typecheck >&2
npm run check:production >&2
npm run build >&2
test -s .next/BUILD_ID
if [[ $mode == build ]]; then
  exec tar --hard-dereference --exclude=.git --exclude='./.next/cache' -cf - -- .
fi
echo 'Build complete. Export the reviewed runtime tree and record its digest.'
