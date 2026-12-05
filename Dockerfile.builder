FROM node:26-alpine
RUN apk add --no-cache git ripgrep openjdk21 maven
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src/ ./src/
USER node
EXPOSE 8090
ENTRYPOINT ["node", "/app/src/tools/mcp-server.js"]
