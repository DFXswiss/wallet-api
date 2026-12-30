#!/usr/bin/env bash
# Takes the named tools out of their official images, pinned by digest, and puts them on the PATH of the later steps.
#   install-tools.sh crane|cosign|syft|grype ...
set -euo pipefail

bin="$RUNNER_TEMP/bin"
mkdir -p "$bin"
for tool in "$@"; do
  case "$tool" in
    # v0.22.1
    crane) source=gcr.io/go-containerregistry/crane@sha256:1f968817b95790bed063f71175aa6b8ff879fa17064020415f3e18bb6e6a36e1 file=/ko-app/crane ;;
    # v2.6.1
    cosign) source=gcr.io/projectsigstore/cosign@sha256:68839b7f13dac5a6744a5d8818e984dd39183374e37855c19e14d623d9bc9037 file=/ko-app/cosign ;;
    # v1.58.0
    syft) source=anchore/syft@sha256:1be4f32a53fdf0e20751603b88a26853044648089a017cc5cad7f5778a9fda03 file=/syft ;;
    # v0.124.0
    grype) source=anchore/grype@sha256:4a04a5aa499cf7b31034a7a64adc098d642ab35b76535db878503dfacf8e9a77 file=/grype ;;
    *)
      echo "::error::Unknown tool $tool"
      exit 1
      ;;
  esac
  container=$(docker create "$source")
  docker cp --quiet "$container:$file" "$bin/$tool"
  docker rm "$container" > /dev/null
  "$bin/$tool" version
done
echo "$bin" >> "$GITHUB_PATH"
