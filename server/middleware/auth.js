const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { validId, safeLog } = require('./security');

const TOKEN_SCOPES = Object.freeze(['upload', 'read', 'write']);

function parseTokenScopes(value) {
    if (typeof value !== 'string') return [];
    const stored = new Set(value.split(',').map(scope => scope.trim()));
    return TOKEN_SCOPES.filter(scope => stored.has(scope)).sort();
}

function hashToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}

function extractBearer(req) {
    const header = req.headers['authorization'] || '';
    return typeof header === 'string' && header.length <= 8192 && /^Bearer\s+\S+$/i.test(header)
        ? header.replace(/^Bearer\s+/i, '') : null;
}

function authMiddleware(CONFIG, db) {
    return async (req, res, next) => {
        const token = extractBearer(req);

        if (!token) {
            return res.status(401).json({ error: '未提供 Token' });
        }

        let claims;
        try {
            claims = jwt.verify(token, CONFIG.jwtSecret, { algorithms: ['HS256'] });
        } catch {
            // Not a valid session JWT; continue with the API-token hash lookup.
        }
        if (claims) {
            if (!validId(claims.id) || !Number.isFinite(claims.exp)) {
                return res.status(401).json({ error: 'Token 无效或已过期' });
            }
            try {
                const [users] = await db.query('SELECT id, username, role, status FROM users WHERE id = ? LIMIT 1', [claims.id]);
                const user = users[0];
                if (!user || Number(user.status) !== 1) return res.status(401).json({ error: 'Token 无效或已过期' });
                req.user = { id: user.id, username: user.username, role: user.role };
                req.authType = 'jwt';
                req.scopes = new Set(TOKEN_SCOPES);
            } catch (err) {
                safeLog('[Auth] 会话状态查询失败', err);
                return res.status(503).json({ error: '认证服务暂不可用' });
            }
            return next();
        }

        if (!db) {
            return res.status(401).json({ error: 'Token 无效或已过期' });
        }

        try {
            const tokenHash = hashToken(token);
            const queryToken = includeScopes => db.query(
                `SELECT t.id, t.user_id, u.username, u.role, u.status${includeScopes ? ', t.scopes' : ''}
                 FROM user_api_tokens t
                 JOIN users u ON t.user_id = u.id
                 WHERE t.token_hash = ? AND t.status = 1
                 LIMIT 1`,
                [tokenHash]
            );
            let rows;
            let legacyScopes = false;
            try {
                [rows] = await queryToken(true);
            } catch (err) {
                if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
                [rows] = await queryToken(false);
                legacyScopes = true;
            }

            const row = rows[0];

            if (!row || !validId(row.user_id) || Number(row.status) !== 1) {
                return res.status(401).json({ error: 'Token 无效或已过期' });
            }

            req.user = { id: row.user_id, username: row.username, role: row.role, tokenId: row.id };
            req.authType = 'token';
            req.scopes = new Set(legacyScopes ? TOKEN_SCOPES : parseTokenScopes(row.scopes));

            await db.query('UPDATE user_api_tokens SET last_used_at = NOW() WHERE id = ?', [row.id]);

        } catch (err) {
            safeLog('[Auth] API 令牌校验失败', err);
            return res.status(401).json({ error: 'Token 无效或已过期' });
        }
        return next();
    };
}

module.exports = { authMiddleware, hashToken, TOKEN_SCOPES, parseTokenScopes };
