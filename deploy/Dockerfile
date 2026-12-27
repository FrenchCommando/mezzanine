# Node 22, not the current LTS: later official images have no 32-bit ARM build,
# and the Pi's userland is armhf. See NOTES.md.
FROM node:22-slim
WORKDIR /app
COPY package.json ./
COPY scripts/ scripts/
COPY server/ server/
COPY site/ site/
USER node
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then((res) => process.exit(res.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server/main.mjs"]
