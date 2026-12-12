FROM node:22-alpine

WORKDIR /app

# 运行期只依赖 Node 内置模块，不需要 npm install
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production \
    STARLIGHT_DATA_DIR=/data \
    PORT=8080

RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/state').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
