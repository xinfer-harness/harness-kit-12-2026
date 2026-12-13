# The kit's stand-in for an agent's server in group 3: no game, only what the kit itself drives.
FROM node:24-slim
WORKDIR /app
RUN npm install --no-audit --no-fund pg@8.16.3
COPY server.mjs .
CMD ["node", "server.mjs"]
