# dave.io backend — api (webhook receiver) and worker (scans + events + findings)
# share one image; compose overrides CMD. Runs tsc build, ships dist + prod deps.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
# tsc emits only .js — carry runtime SQL migrations alongside their modules.
RUN npm run build && \
  for f in $(find src -name 'schema.sql'); do \
    mkdir -p "dist/$(dirname ${f#src/})" && cp "$f" "dist/${f#src/}"; \
  done

FROM node:22-alpine AS run
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
EXPOSE 3000
CMD ["node", "dist/worker.js"]
