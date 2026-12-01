# romanz/electrs for the local regtest chain (docker-compose.yml), the same version as on dfxnode. romanz publishes no
# image, so this builds the release tag; the build stops unless the tag points at the pinned commit. Local use only.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS build
ARG ELECTRS_TAG=v0.12.1
ARG ELECTRS_COMMIT=d0aa1c30b6f5285f01d89ff6c85e8a6046b226ee
RUN apt-get update -qqy \
  && apt-get install -qqy --no-install-recommends ca-certificates git cargo build-essential libclang-dev librocksdb-dev
RUN git clone --quiet --depth 1 --branch "$ELECTRS_TAG" https://github.com/romanz/electrs.git /build/electrs \
  && test "$(git -C /build/electrs rev-parse HEAD)" = "$ELECTRS_COMMIT"
WORKDIR /build/electrs
ENV ROCKSDB_INCLUDE_DIR=/usr/include ROCKSDB_LIB_DIR=/usr/lib
RUN cargo install --locked --path .

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update -qqy && apt-get install -qqy --no-install-recommends librocksdb-dev && rm -rf /var/lib/apt/lists/*
COPY --from=build /root/.cargo/bin/electrs /usr/bin/electrs
ENTRYPOINT ["electrs"]
