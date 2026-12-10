# Public HTTP API (payment links, CamPay webhook). dist is built before shipping.
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY packages ./packages
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund
COPY dist ./dist
COPY migrations ./migrations
USER node
EXPOSE 3000
CMD ["node", "dist/src/index.js"]
