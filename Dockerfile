# Build the React UI into /app/ui-dist (build-time only; runtime is Go-only).
FROM node:22-bookworm-slim AS uibuild
WORKDIR /ui
COPY ui/package.json ui/package-lock.json ./
RUN npm install --no-audit --no-fund
COPY ui ./
RUN npm run build

# Build the vendored Nuvio usenet engine (GPL-3.0 sidecar, see
# third_party/nuvio-usenet-engine/NOTICE.md). Needs Go 1.27 + CGO for the
# vendored RapidYenc SIMD decoder; golang:*-bookworm ships gcc.
FROM golang:1.27-bookworm AS enginebuild
WORKDIR /engine
COPY third_party/nuvio-usenet-engine ./
RUN CGO_ENABLED=1 go build -trimpath -o /nuvio-usenet ./cmd/nuvio-usenet

# Build the Go shell. CGO is required by the SQLite driver.
FROM golang:1.27-bookworm AS shellbuild
WORKDIR /shell
COPY go ./
RUN CGO_ENABLED=1 go build -trimpath -o /usenet-go ./cmd/server

FROM debian:bookworm-slim
WORKDIR /app
ENV DATA_DIR=/data PORT=8787
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -g 1000 app && useradd -u 1000 -g app -d /app -s /usr/sbin/nologin app
COPY --from=enginebuild /nuvio-usenet /usr/local/bin/nuvio-usenet
COPY --from=shellbuild /usenet-go /usr/local/bin/usenet-go
COPY --from=uibuild /ui/dist ./ui-dist
RUN mkdir -p /data && chown app:app /data
USER app
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD curl -fs http://127.0.0.1:${PORT:-8787}/healthz || exit 1
CMD ["/usr/local/bin/usenet-go"]
