# One image for the API, the worker, migrations, seeding and the test suite.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=development
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vitest.config.ts ./
COPY migrations ./migrations
COPY src ./src
COPY scripts ./scripts
COPY tests ./tests
RUN npm run build
EXPOSE 3000
CMD ["node", "dist/src/index.js"]
