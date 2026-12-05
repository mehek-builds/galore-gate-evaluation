# Runs the local Galore server (practice accounts, simulated broker) and serves its MCP tools over stdio.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY . .
ENTRYPOINT ["sh", "/app/docker-entrypoint.sh"]
