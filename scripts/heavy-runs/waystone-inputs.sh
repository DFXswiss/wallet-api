#!/usr/bin/env bash
# Builds the three inputs of the run "waystone acceptance" into the folder $1: the patched node (bitcoind), the wallet
# (wallet.cjs) and the producer (site.mjs), all from the commit of DFXswiss/packages pinned here.
set -euo pipefail

dir=$1
for tool in git cmake make g++ pkg-config python3; do
  command -v "$tool" >/dev/null || {
    echo "$tool is missing: apt-get install -y git build-essential cmake pkgconf python3 libevent-dev libboost-dev libssl-dev" >&2
    exit 1
  }
done
# The reviewed source of the Waystone acceptance: the release commit of DFXswiss/packages#392 on its develop (its
# triple-key node patch, wallet and producer), the gitHead of the published @dfx.swiss/wallet 1.2.0-beta.8,
# @dfx.swiss/core 1.2.0-beta.6 and @dfx.swiss/waystone 0.2.0-beta.2; a direct child of the merge commit 4c0cea84
# that changes only versions and changelogs.
ref=d13cfca693b9ba01c41ce532ce6d0ec42f066166

git init -q "$dir/packages"
cd "$dir/packages"
git fetch -q --depth 1 https://github.com/DFXswiss/packages.git "$ref"
git checkout -q FETCH_HEAD

export WAYSTONE_HARNESS=1 WAYSTONE_CORE_DIR="$dir/core" CMAKE_BUILD_TYPE=Debug
bash packages/waystone/harness/regtest-node/run.sh build
cp "$dir/core/bitcoin-31.3/build/bin/bitcoind" "$dir/bitcoind"

npm ci --no-audit --no-fund
npx lerna run build --scope @dfx.swiss/core --scope @dfx.swiss/waystone --scope @dfx.swiss/wallet
printf '%s\n' \
  "export { WaystoneLiveWallet, WaystoneTripleWallet, KeyRing } from '@dfx.swiss/wallet';" \
  "export { generateMnemonic } from '@scure/bip39';" \
  "export { wordlist } from '@scure/bip39/wordlists/english';" >waystone-entry.mjs
npx --yes esbuild@0.25.0 waystone-entry.mjs --bundle --platform=node --format=cjs --outfile="$dir/wallet.cjs"
npx --yes esbuild@0.25.0 packages/waystone/harness/site/bin/site.mjs --bundle --platform=node --format=esm \
  --outfile="$dir/site.mjs"
