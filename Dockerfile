# WhatsApp Travel Bot Dockerfile (Baileys - lightweight)
FROM node:20-alpine

ENV NODE_ENV=production

WORKDIR /app

# Create persistent data directory
RUN mkdir -p /app/data && chmod 777 /app/data

# Install dependencies
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy source code
COPY src/ ./src/

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD wget -qO- http://localhost:3000/health || exit 1

CMD ["npm", "start"]
