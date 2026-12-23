# loop-relay, built from this repository. Build context is the repository root (see docker-compose.yml).
ARG BASE_IMAGE=ubuntu:24.04
FROM ${BASE_IMAGE} AS build
ARG APT_MIRROR=
ARG CARGO_MIRROR=
RUN set -eu; \
    if [ -n "$APT_MIRROR" ]; then sed -i "s|http://archive.ubuntu.com/ubuntu|$APT_MIRROR|g; s|http://security.ubuntu.com/ubuntu|$APT_MIRROR|g" /etc/apt/sources.list.d/ubuntu.sources; fi; \
    apt-get update -qq; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates gcc libc6-dev rustc-1.97 cargo-1.97; \
    rm -rf /var/lib/apt/lists/*
# Only these two crates are built, so the manifest's member list is cut down to them.
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates/loop-protocol crates/loop-protocol
COPY crates/loop-relay crates/loop-relay
RUN set -eu; \
    sed -i 's|^members = .*|members = ["crates/loop-protocol", "crates/loop-relay"]|' Cargo.toml; \
    if [ -n "$CARGO_MIRROR" ]; then mkdir -p /root/.cargo && printf '[source.crates-io]\nreplace-with = "mirror"\n[source.mirror]\nregistry = "%s"\n[net]\nretry = 5\n' "$CARGO_MIRROR" > /root/.cargo/config.toml; fi; \
    RUSTC=/usr/bin/rustc-1.97 cargo-1.97 build --release -p loop-relay

FROM ${BASE_IMAGE}
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin relay \
    && mkdir /data && chown relay /data
COPY --from=build /src/target/release/loop-relay /usr/local/bin/loop-relay
USER relay
EXPOSE 7878
ENTRYPOINT ["/usr/local/bin/loop-relay"]
