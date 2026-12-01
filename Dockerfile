FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json tsconfig.json ./
# Build yencode without -march=native so the image runs on any CPU (amd64 or arm64)
RUN npm install --ignore-scripts \
 && sed -i 's/"enable_native_tuning%": 1/"enable_native_tuning%": 0/' node_modules/yencode/binding.gyp \
 && npm rebuild yencode
COPY src ./src
RUN npx tsc && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production CACHE_DIR=/cache PORT=8787
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY public ./public
COPY package.json ./
RUN mkdir -p /cache && chown node:node /cache
USER node
VOLUME /cache
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
