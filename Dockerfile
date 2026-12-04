FROM node:26-alpine
RUN apk add --no-cache git ripgrep
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
