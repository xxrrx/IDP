FROM node:22-bookworm-slim
USER node
WORKDIR /app
COPY --chown=node:node server.mjs ./server.mjs
HEALTHCHECK --interval=10s --timeout=5s --retries=6 CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node", "server.mjs"]
