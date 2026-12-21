FROM node:24-alpine

WORKDIR /app

COPY package.json index.mjs index.d.ts LICENSE README.md ./
COPY bin/ ./bin/
COPY src/ ./src/

USER node

ENTRYPOINT ["node", "bin/cli.mjs", "mcp"]
