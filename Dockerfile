ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS web-builder

WORKDIR /build
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:${NODE_VERSION}-bookworm-slim AS runtime

# Debian nginx serves the console and proxies /api and /img to the local Node
# process. cjxl losslessly archives original JPEG bitstreams (PNG/GIF use -d 0).
# Drop the distro default site and stream logs into docker logs.
RUN apt-get update \
    && apt-get install -y --no-install-recommends nginx libjxl-tools \
    && command -v cjxl \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /etc/nginx/sites-enabled/default /etc/nginx/sites-available/default \
    && ln -sf /dev/stdout /var/log/nginx/access.log \
    && ln -sf /dev/stderr /var/log/nginx/error.log \
    && printf '%s\n' \
        'worker_processes 2;' \
        'pid /tmp/nginx.pid;' \
        'error_log /dev/stderr warn;' \
        'events { worker_connections 512; }' \
        'http {' \
        '    include /etc/nginx/mime.types;' \
        '    default_type application/octet-stream;' \
        '    access_log /dev/stdout;' \
        '    sendfile on;' \
        '    client_body_temp_path /tmp/nginx-client;' \
        '    proxy_temp_path /tmp/nginx-proxy;' \
        '    fastcgi_temp_path /tmp/nginx-fastcgi;' \
        '    uwsgi_temp_path /tmp/nginx-uwsgi;' \
        '    scgi_temp_path /tmp/nginx-scgi;' \
        '    include /etc/nginx/conf.d/*.conf;' \
        '}' > /etc/nginx/nginx.conf

WORKDIR /app/server
ENV NODE_ENV=production \
    PORT=4000

COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev
COPY server/ ./
COPY --from=web-builder /build/dist/ /app/web/dist/
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
RUN mkdir -p /app/server/uploads && chown node:node /app/server/uploads
# Application code stays root-owned/read-only; only temporary storage is writable.
USER node

EXPOSE 8080
# The API listens on 127.0.0.1:4000 and unprivileged nginx fronts it on 8080. Any HTTP
# response counts as alive after startup; database failures during initialization
# fail closed in the API process and the restart policy retries initialization.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["node", "-e", "const ping = u => fetch(u, { signal: AbortSignal.timeout(4000) }).then(() => true).catch(() => false); Promise.all([ping('http://127.0.0.1:4000/'), ping('http://127.0.0.1:8080/')]).then(r => process.exit(r.every(Boolean) ? 0 : 1))"]

# nginx daemonizes, then node takes over as PID 1. A node crash exits the
# container so the compose restart policy brings it back.
CMD ["sh", "-c", "umask 077; nginx && exec node app.js"]
