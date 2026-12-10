const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const read = file => fs.readFile(path.join(root, file), 'utf8');

for (const file of ['deploy/nginx.conf', 'web/nginx.conf']) {
    test(`${file} hardens every response without blocking WASM, workers or media previews`, async () => {
        const config = await read(file);
        assert.match(config, /server_tokens off;/);
        assert.match(config, /add_header X-Content-Type-Options "nosniff" always;/);
        assert.match(config, /add_header X-Frame-Options "DENY" always;/);
        assert.match(config, /add_header Referrer-Policy "strict-origin-when-cross-origin" always;/);
        const csp = config.match(/add_header Content-Security-Policy "([^"]+)" always;/)?.[1];
        assert.ok(csp);
        assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);
        assert.doesNotMatch(csp, /'unsafe-eval'/);
        assert.match(csp, /worker-src 'self' blob:/);
        assert.match(csp, /img-src 'self' data: blob:/);
        assert.match(csp, /media-src 'self' blob:/);
        assert.match(csp, /frame-ancestors 'none'/);
        assert.match(config, /client_max_body_size 160m;/);
        assert.match(config, /client_header_timeout 15s;/);
        assert.match(config, /client_body_timeout 60s;/);
        assert.match(config, /location ~ \/\\\. \{\s*deny all;/);
        assert.equal(config.split('{').length, config.split('}').length);
        for (const match of config.matchAll(/location \/(?:api|img)\/ \{([^}]+)\}/g)) {
            assert.match(match[1], /proxy_set_header X-Forwarded-Proto \$scheme;/);
            assert.match(match[1], /proxy_set_header X-Forwarded-Host \$host;/);
            assert.match(match[1], /proxy_set_header X-Forwarded-For \$remote_addr;/);
            assert.match(match[1], /proxy_connect_timeout 5s;/);
        }
    });
}

test('container runtime and compose use non-root, read-only isolation and bounded temporary storage', async () => {
    const docker = await read('Dockerfile');
    const compose = await read('docker-compose.yaml');
    assert.match(docker, /USER node/);
    assert.match(docker, /EXPOSE 8080/);
    assert.match(docker, /127\.0\.0\.1:8080/);
    assert.match(docker, /pid \/tmp\/nginx\.pid/);
    assert.match(docker, /umask 077/);
    assert.match(compose, /user: "1000:1000"/);
    assert.match(compose, /read_only: true/);
    assert.match(compose, /cap_drop:\s+- ALL/);
    assert.match(compose, /no-new-privileges:true/);
    assert.match(compose, /pids_limit: 128/);
    assert.match(compose, /127\.0\.0\.1.*8080}:8080/);
    assert.match(compose, /uploads:rw,noexec,nosuid,nodev,size=640m,uid=1000,gid=1000,mode=0700/);
    assert.match(compose, /WATCHTOWER_LABEL_ENABLE: "true"/);
    assert.match(compose, /WATCHTOWER_SCOPE:/);
    assert.doesNotMatch(compose, /3306:3306|network_mode: host/);
});

test('Docker context excludes secrets, source-control state, dependencies and uploaded media', async () => {
    const ignored = (await read('.dockerignore')).split(/\r?\n/);
    for (const item of ['**/.*', '**/node_modules', '**/uploads', '.env', '.env.*', '.git', '.git/**']) assert.ok(ignored.includes(item), item);
    const docker = await read('Dockerfile');
    assert.doesNotMatch(docker, /(?:ARG|ENV)\s+(?:JWT_SECRET|DB_PASSWORD|ALIST_TOKEN|ALIST_PASSWORD)/);
});
