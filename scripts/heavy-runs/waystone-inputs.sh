#!/usr/bin/env bash
# Builds the three inputs of the run "waystone acceptance" into the folder $1: the patched node (bitcoind) and the
# producer (site.mjs) from the commit of waystoneinfo/waystone.info that test/waystone/standard/pin.json pins, and the
# wallet (wallet.cjs) from the commit of DFXswiss/packages pinned here.
set -euo pipefail

dir=$1
for tool in git cmake make g++ pkg-config python3; do
  command -v "$tool" >/dev/null || {
    echo "$tool is missing: apt-get install -y git build-essential cmake pkgconf python3 libevent-dev libboost-dev libssl-dev" >&2
    exit 1
  }
done
# The node and the producer of the standard the code is tested against: one commit for both, so they cannot drift.
site_ref=$(node -p 'require(process.argv[1]).commit' "$(cd "$(dirname "$0")/../.." && pwd)/test/waystone/standard/pin.json")
[[ $site_ref =~ ^[0-9a-f]{40}$ ]] || {
  echo "test/waystone/standard/pin.json names no commit: $site_ref" >&2
  exit 1
}
# The wallet of rules generation 3: DFXswiss/packages#459.
packages_ref=42e1045d4f4106d7d539ba376cf9d6ad2824efd6

fetch() { # REPOSITORY COMMIT FOLDER
  git init -q "$dir/$3"
  git -C "$dir/$3" fetch -q --depth 1 "https://github.com/$1.git" "$2"
  git -C "$dir/$3" checkout -q FETCH_HEAD
}
fetch waystoneinfo/waystone.info "$site_ref" site
fetch DFXswiss/packages "$packages_ref" packages

cd "$dir/site"
export WAYSTONE_HARNESS=1 WAYSTONE_CORE_DIR="$dir/core" CMAKE_BUILD_TYPE=Debug
bash harness/regtest-node/run.sh build
cp "$dir/core/bitcoin-31.3/build/bin/bitcoind" "$dir/bitcoind"
npm ci --no-audit --no-fund
npx --yes esbuild@0.25.0 harness/site/bin/site.mjs --bundle --platform=node --format=esm --outfile="$dir/site.mjs"

cd "$dir/packages"
npm ci --no-audit --no-fund
npx lerna run build --scope @dfx.swiss/core --scope @dfx.swiss/waystone --scope @dfx.swiss/wallet
printf '%s\n' \
  "export { WaystoneTripleWallet, KeyRing } from '@dfx.swiss/wallet';" \
  "export { generateMnemonic } from '@scure/bip39';" \
  "export { wordlist } from '@scure/bip39/wordlists/english';" >waystone-entry.mjs
npx --yes esbuild@0.25.0 waystone-entry.mjs --bundle --platform=node --format=cjs --outfile="$dir/wallet.cjs"
