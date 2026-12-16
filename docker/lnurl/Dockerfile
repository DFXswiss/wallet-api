# Breez's LNURL server (`crates/breez-sdk/lnurl` of breez/spark-sdk) at the sync service's pin of the SDK, 0.28.3
# (package.json; docs/lightning-address.md, F5), for the register test of the Lightning address in `npm run test:sync`
# (docker-compose.yml, profile `lnurl`; test/sync/spark/lightning-address-register.db-spec.ts). Breez publishes no
# image, so this builds the tag; the build stops unless the tag points at the pinned commit. Debug profile: the test
# needs the server's behaviour, not its speed, and the build is several times faster. Local and CI use only.
FROM rust:1.95.0-slim-bookworm AS build
ARG SPARK_SDK_TAG=0.28.3
ARG SPARK_SDK_COMMIT=a273276885f94cdc52366b9c85993648cd1d7445
RUN apt-get update -qqy \
  && apt-get install -qqy --no-install-recommends ca-certificates git libprotobuf-dev libssl-dev pkg-config \
    protobuf-compiler
RUN git clone --quiet --depth 1 --branch "$SPARK_SDK_TAG" https://github.com/breez/spark-sdk.git /build/spark-sdk \
  && test "$(git -C /build/spark-sdk rev-parse HEAD)" = "$SPARK_SDK_COMMIT"
WORKDIR /build/spark-sdk
RUN cargo build --locked -p lnurl && cp target/debug/lnurl /usr/local/bin/lnurl

FROM debian:bookworm-slim
RUN apt-get update -qqy && apt-get install -qqy --no-install-recommends ca-certificates openssl \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/lnurl /usr/local/bin/lnurl
ENTRYPOINT ["/usr/local/bin/lnurl"]
