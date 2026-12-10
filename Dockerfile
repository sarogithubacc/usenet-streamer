FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json tsconfig.json ./
# Build yencode without -march=native so the image runs on any CPU
RUN npm install --ignore-scripts \
 && sed -i 's/"enable_native_tuning%": 1/"enable_native_tuning%": 0/' node_modules/yencode/binding.gyp \
 && npm rebuild yencode
COPY src ./src
RUN npx tsc && npm prune --omit=dev

# Build the React (MUI) UI into /app/ui-dist for additive serving at /app.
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

# Build the Go shell (cmd/server). CGO is required by the SQLite driver.
FROM golang:1.27-bookworm AS shellbuild
WORKDIR /shell
COPY go ./
RUN CGO_ENABLED=1 go build -trimpath -o /usenet-go ./cmd/server

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data PORT=8787
RUN apt-get update && apt-get install -y --no-install-recommends 7zip ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=uibuild /ui/dist ./ui-dist
COPY --from=enginebuild /nuvio-usenet /usr/local/bin/nuvio-usenet
COPY --from=shellbuild /usenet-go /usr/local/bin/usenet-go
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY public ./public
COPY package.json ./
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["/usr/local/bin/docker-entrypoint.sh"]
