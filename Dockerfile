FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
EXPOSE 3006
CMD ["node", "dist/index.js"]
