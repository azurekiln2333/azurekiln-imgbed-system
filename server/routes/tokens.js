const { Router } = require('express');
const crypto = require('crypto');
const { createRateLimiter } = require('../middleware/rateLimit');
const { isObject, validNumericId, safeLog } = require('../middleware/security');
const { hashToken, TOKEN_SCOPES, parseTokenScopes } = require('../middleware/auth');

const TOKEN_PREFIX_LENGTH = 8;
const VIEW_FIELDS = 'id, name, token_prefix, status, last_used_at, created_at';

function generateToken() {
    return `img_${crypto.randomBytes(24).toString('hex')}`;
}

function validateScopes(input) {
    if (!Array.isArray(input) || !input.length || input.some(scope => !TOKEN_SCOPES.includes(scope))) return null;
    return [...new Set(input)].sort();
}

function toView(row, legacy = false) {
    return {
        id: row.id,
        name: row.name,
        token_prefix: row.token_prefix,
        status: Number(row.status),
        scopes: legacy ? [...TOKEN_SCOPES].sort() : parseTokenScopes(row.scopes),
        last_used_at: row.last_used_at,
        created_at: row.created_at,
    };
}

function migrationRequired(res) {
    return res.status(503).json({ error: '令牌权限字段尚未升级，请先执行 migrate-token-scopes.sql', code: 'migration_required' });
}

function createTokenRouter(db, authMiddleware) {
    const router = Router();
    const createLimit = createRateLimiter({ windowMs: 60 * 60000, max: 30, key: req => req.user.id });

    // 令牌管理接口仅允许 JWT 登录用户操作；用 API 令牌调用一律拒绝
    const jwtOnly = (req, res, next) => authMiddleware(req, res, () => {
        if (req.authType !== 'jwt') {
            return res.status(403).json({ error: 'API 令牌不能管理令牌' });
        }
        next();
    });

    router.get('/tokens', jwtOnly, async (req, res) => {
        try {
            let rows;
            let legacy = false;
            try {
                [rows] = await db.query(
                    `SELECT ${VIEW_FIELDS}, scopes FROM user_api_tokens WHERE user_id = ? ORDER BY id DESC LIMIT 1000`,
                    [req.user.id]
                );
            } catch (err) {
                if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
                [rows] = await db.query(
                    `SELECT ${VIEW_FIELDS} FROM user_api_tokens WHERE user_id = ? ORDER BY id DESC LIMIT 1000`,
                    [req.user.id]
                );
                legacy = true;
            }
            res.json({ data: rows.map(row => toView(row, legacy)) });
        } catch (err) {
            safeLog('[Tokens] 查询失败', err);
            res.status(500).json({ error: '查询令牌失败' });
        }
    });

    router.post('/tokens', jwtOnly, createLimit, async (req, res) => {
        const body = req.body;
        if (!isObject(body) || typeof body.name !== 'string') return res.status(400).json({ error: '令牌名称必须是文本' });
        const name = body.name.trim();
        if (/[\u0000-\u001f\u007f]/.test(name)) return res.status(400).json({ error: '令牌名称不能包含控制字符' });
        if (!name) return res.status(400).json({ error: '令牌名称不能为空' });
        if (name.length > 50) return res.status(400).json({ error: '令牌名称不能超过 50 个字符' });
        const scopes = validateScopes(body.scopes === undefined ? ['upload'] : body.scopes);
        if (!scopes) return res.status(400).json({ error: '权限范围必须是 upload、read、write 中至少一项' });

        const token = generateToken();
        try {
            const [result] = await db.query(
                `INSERT INTO user_api_tokens (user_id, name, token_hash, token_prefix, scopes, status)
                 VALUES (?, ?, ?, ?, ?, 1)`,
                [req.user.id, name, hashToken(token), token.slice(0, TOKEN_PREFIX_LENGTH), scopes.join(',')]
            );
            const [rows] = await db.query(
                `SELECT ${VIEW_FIELDS}, scopes FROM user_api_tokens WHERE id = ? AND user_id = ? LIMIT 1`,
                [result.insertId, req.user.id]
            );
            // 明文令牌只在此次响应中返回一次，数据库仅保存哈希
            res.json({ success: true, token, data: toView(rows[0]) });
        } catch (err) {
            safeLog('[Tokens] 创建失败', err);
            // Never retry an INSERT without scopes: that could mint a full-scope
            // token after the caller explicitly requested a limited one.
            if (err.code === 'ER_BAD_FIELD_ERROR') return migrationRequired(res);
            res.status(500).json({ error: '创建令牌失败' });
        }
    });

    router.put('/tokens/:id', jwtOnly, async (req, res) => {
        if (!validNumericId(req.params.id)) return res.status(404).json({ error: '令牌不存在' });
        const body = req.body;
        if (!isObject(body)) return res.status(400).json({ error: '请求必须是 JSON 对象' });
        const hasStatus = Object.prototype.hasOwnProperty.call(body, 'status');
        const hasScopes = Object.prototype.hasOwnProperty.call(body, 'scopes');
        if (!hasStatus && !hasScopes) return res.status(400).json({ error: '请提供状态或权限范围' });
        if (hasStatus && ![0, 1, '0', '1'].includes(body.status)) return res.status(400).json({ error: '状态只能是 0 或 1' });
        const status = hasStatus ? Number(body.status) : undefined;
        const scopes = hasScopes ? validateScopes(body.scopes) : null;
        if (hasScopes && !scopes) return res.status(400).json({ error: '权限范围必须是 upload、read、write 中至少一项' });

        try {
            const fields = [];
            const params = [];
            if (hasStatus) { fields.push('status = ?'); params.push(status); }
            if (hasScopes) { fields.push('scopes = ?'); params.push(scopes.join(',')); }
            const [result] = await db.query(
                `UPDATE user_api_tokens SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`,
                [...params, req.params.id, req.user.id]
            );
            if (!result.affectedRows) return res.status(404).json({ error: '令牌不存在' });
            res.json({ success: true });
        } catch (err) {
            safeLog('[Tokens] 更新失败', err);
            if (hasScopes && err.code === 'ER_BAD_FIELD_ERROR') return migrationRequired(res);
            res.status(500).json({ error: '更新令牌失败' });
        }
    });

    router.delete('/tokens/:id', jwtOnly, async (req, res) => {
        if (!validNumericId(req.params.id)) return res.status(404).json({ error: '令牌不存在' });
        try {
            const [result] = await db.query(
                'DELETE FROM user_api_tokens WHERE id = ? AND user_id = ?',
                [req.params.id, req.user.id]
            );
            if (!result.affectedRows) return res.status(404).json({ error: '令牌不存在' });
            res.json({ success: true });
        } catch (err) {
            safeLog('[Tokens] 删除失败', err);
            res.status(500).json({ error: '删除令牌失败' });
        }
    });

    return router;
}

module.exports = { createTokenRouter, hashToken, generateToken };
