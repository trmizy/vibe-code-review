# Build the bundle first, from the repository root: npm run casemap:collector
# Then, from this folder: docker build -t casemap-collector .
FROM node:22-alpine
WORKDIR /app
COPY dist/collector.cjs ./collector.cjs
ENV HOST=0.0.0.0 PORT=8787 DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8787/healthz || exit 1
CMD ["node", "collector.cjs"]
