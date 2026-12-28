FROM docker.m.daocloud.io/node:22-bookworm-slim
WORKDIR /app
COPY engine/package.json engine/pnpm-lock.yaml engine/
RUN corepack enable && pnpm config set registry https://registry.npmmirror.com && cd engine && pnpm install --frozen-lockfile
COPY cloud/package.json cloud/
COPY cloud/ cloud/
COPY engine/src/ engine/src/
COPY engine/scripts/ engine/scripts/
COPY engine/tsconfig.json engine/tsconfig.json
ENV NODE_ENV=production
CMD ["node", "cloud/scripts/serve.ts"]
