# Breez's LNURL server (`crates/breez-sdk/lnurl` of breez/spark-sdk), published as dfxswiss/breez-lnurl by
# .github/workflows/breez-lnurl-image.yml (docs/release-image.md). The build context is the source tree of
# breez/spark-sdk at COMMIT of build.conf. docker/lnurl is the debug build for the tests and is never published.
#
# The Rust version is the one of rust-toolchain.toml at that commit. musl links statically (TLS is rustls with ring,
# its root certificates are webpki-roots of Cargo.lock), so the runtime image needs no shared library.
FROM rust:1.95.0-alpine3.23@sha256:606fd313a0f49743ee2a7bd49a0914bab7deedb12791f3a846a34a4711db7ed2 AS builder

RUN apk add --no-cache \
        gcc \
        musl-dev \
        protobuf-dev \
        protoc

COPY . /app
WORKDIR /app
ARG CARGO_BUILD_JOBS=2
RUN cargo build --locked --profile release-lnurl -p lnurl \
    && install -m 0755 target/release-lnurl/lnurl /usr/local/bin/lnurl \
    && rm -rf target

FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e

RUN apk add --no-cache ca-certificates-bundle \
    && addgroup -S -g 10001 lnurl \
    && adduser -S -D -H -u 10001 -G lnurl -s /sbin/nologin lnurl

COPY --from=builder /usr/local/bin/lnurl /usr/local/bin/lnurl

USER 10001:10001
ENTRYPOINT ["/usr/local/bin/lnurl"]
