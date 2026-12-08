FROM node:24-bookworm-slim

WORKDIR /app

# Dépendances Node (production uniquement)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Code de Prydena
COPY --chown=node:node . .

# Dossier des données locales (fichier d'état), persisté par un volume.
RUN mkdir -p /app/data && chown -R node:node /app

USER node

ENV NODE_ENV=production

EXPOSE 3001
EXPOSE 3002

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3001)+'/health/live',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]
