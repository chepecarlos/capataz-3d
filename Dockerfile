FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY index.js ./
COPY src ./src
ENV NODE_ENV=production
# The node user (uid 1000) must be able to read the catalog and write /data
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3010
CMD ["node", "index.js"]
