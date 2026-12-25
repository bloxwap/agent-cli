#!/usr/bin/env bash
# Build once in the workflow; test one packed artifact natively with Node 22.12 and 24 in parallel.
set -euo pipefail

repo=$PWD
case "$(uname -s)" in
  Darwin) platform=macos ;;
  Linux) platform=linux ;;
  *) platform=$(uname -s | tr '[:upper:]' '[:lower:]') ;;
esac
scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/install-smoke.XXXXXX")
pids=()
names=("${platform}-node22" "${platform}-node24")
# shellcheck disable=SC2329
cleanup() {
  for pid in ${pids[@]+"${pids[@]}"}; do kill "$pid" 2>/dev/null || true; done
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$scratch/pack"
npm pack --workspace @bloxwap/agent-cli --ignore-scripts --pack-destination "$scratch/pack" >/dev/null
tarballs=("$scratch/pack/"*.tgz)
[ "${#tarballs[@]}" -eq 1 ] && [ -f "${tarballs[0]}" ]
tarball=${tarballs[0]}

native_smoke() (
  name=$1
  node_bin=$2
  work="$scratch/$name"
  mkdir -p "$work/tmp" "$work/home" "$work/prefix"
  export PATH="$node_bin:$PATH"
  export HOME="$work/home" TMPDIR="$work/tmp" RUNNER_TEMP="$work/tmp"
  export npm_config_prefix="$work/prefix" npm_config_cache="$work/npm-cache"
  export npm_config_update_notifier=false
  export BUN_INSTALL_CACHE_DIR="$work/bun-cache"
  cd "$repo/packages/agent-cli"
  node --version
  BLOXWAP_SMOKE_BUN=1 BLOXWAP_SMOKE_TARBALL="$tarball" node scripts/package-smoke.mjs
)

native_smoke "${names[0]}" "${SMOKE_NODE_22_BIN:?}" > "$scratch/${names[0]}.log" 2>&1 &
pids+=("$!")
native_smoke "${names[1]}" "${SMOKE_NODE_24_BIN:?}" > "$scratch/${names[1]}.log" 2>&1 &
pids+=("$!")

status=0
for index in "${!pids[@]}"; do
  result=0
  wait "${pids[$index]}" || result=$?
  printf '::group::%s (exit %s)\n' "${names[$index]}" "$result"
  cat "$scratch/${names[$index]}.log"
  echo '::endgroup::'
  if [ "$result" -ne 0 ]; then status=1; fi
done
pids=()
exit "$status"
