#!/usr/bin/env bash
# Fails unless the signing key of the environment (COSIGN_PRIVATE_KEY, COSIGN_PASSWORD) belongs to image-signing.pub.
# The private key stays in the environment and is never written to a file.
set -euo pipefail

PUB="$(cd "$(dirname "$0")/.." && pwd)/image-signing.pub"

[ "$(head -n 1 "$PUB")" = '-----BEGIN PUBLIC KEY-----' ] || {
  echo "::error::image-signing.pub is no public key (still the placeholder?): docs/release-image.md, \"Signing key\""
  exit 1
}
if [ -z "${COSIGN_PRIVATE_KEY:-}" ] || [ -z "${COSIGN_PASSWORD:-}" ]; then
  echo "::error::BREEZ_LNURL_SIGNING_KEY or BREEZ_LNURL_SIGNING_PASSWORD is missing in this environment"
  exit 1
fi
derived=$(cosign public-key --key env://COSIGN_PRIVATE_KEY) || {
  echo "::error::BREEZ_LNURL_SIGNING_KEY cannot be opened with BREEZ_LNURL_SIGNING_PASSWORD"
  exit 1
}
[ "$derived" = "$(cat "$PUB")" ] || {
  echo "::error::BREEZ_LNURL_SIGNING_KEY does not belong to image-signing.pub"
  exit 1
}
echo "The signing key belongs to image-signing.pub."
