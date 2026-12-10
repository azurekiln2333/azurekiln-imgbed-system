const { Router } = require('express');
const bcrypt = require('bcryptjs');
const { denyToken, requireAdmin } = require('../middleware/scope');
const { isObject, validUsername, validPassword, newUserId, validId, safeLog, withUserLock } = require('../middleware/security');

function createUserRouter(db, authMiddleware) {
    const router = Router();
    router.use('/users', authMiddleware, denyToken, requireAdmin);
    router.get('/users', async (_req, res) => {
        try {
            const [rows] = await db.query('SELECT id, username, status, created_at FROM users ORDER BY id LIMIT 1000');
            res.json({ data: rows });
        } catch (err) {
            safeLog('[Users] 查询失败', err);
            res.status(500).json({ error: '查询用户失败' });
        }
    });
    router.post('/users', async (req, res) => {
        const body = req.body;
        if (!isObject(body) || !validUsername(body.username) || !validPassword(body.password)) {
            return res.status(400).json({ error: '用户名须为 3–20 位安全字符；密码至少 12 个字符且不超过 72 个 UTF-8 字节' });
        }
        try {
            const id = newUserId();
            const hash = await bcrypt.hash(body.password, 12);
            await withUserLock(db, connection => connection.query(
                'INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)',
                [id, body.username, hash, 'user']
            ));
            res.json({ success: true, id });
        } catch (err) {
            safeLog('[Users] 新增失败', err);
            res.status(err.code === 'ER_DUP_ENTRY' ? 400 : 500).json({ error: '新增用户失败' });
        }
    });

    const mutateUser = async (req, res, remove) => {
        if (!validId(req.params.id)) return res.status(404).json({ error: '用户不存在' });
        if (!remove && (!isObject(req.body) || ![0, 1].includes(req.body.status))) {
            return res.status(400).json({ error: '状态只能是 0 或 1' });
        }
        try {
            const result = await withUserLock(db, async connection => {
                const [rows] = await connection.query('SELECT id, role, status FROM users WHERE id = ? LIMIT 1', [req.params.id]);
                const user = rows[0];
                if (!user) return 'missing';
                if (user.role === 'admin' && Number(user.status) === 1 && (remove || req.body.status === 0)) {
                    const [[{ total }]] = await connection.query("SELECT COUNT(*) AS total FROM users WHERE role = 'admin' AND status = 1");
                    if (Number(total) <= 1) return 'last_admin';
                }
                // Recheck the actor while holding the same cross-process lock.
                // A concurrent ban/delete must not race a privileged mutation.
                const [actors] = await connection.query('SELECT id, role, status FROM users WHERE id = ? LIMIT 1', [req.user.id]);
                if (actors[0]?.role !== 'admin' || Number(actors[0]?.status) !== 1) return 'denied';
                if (remove) {
                    await connection.query('DELETE FROM user_api_tokens WHERE user_id = ?', [user.id]);
                    await connection.query('DELETE FROM users WHERE id = ?', [user.id]);
                } else {
                    await connection.query('UPDATE users SET status = ? WHERE id = ?', [req.body.status, user.id]);
                }
                return 'ok';
            });
            if (result === 'missing') return res.status(404).json({ error: '用户不存在' });
            if (result === 'last_admin') return res.status(409).json({ error: '不能禁用或删除最后一位有效管理员', code: 'last_admin' });
            if (result === 'denied') return res.status(403).json({ error: '管理员权限已失效' });
            res.json({ success: true });
        } catch (err) {
            safeLog('[Users] 更新失败', err);
            res.status(500).json({ error: '更新用户失败' });
        }
    };
    router.put('/users/:id/status', (req, res) => mutateUser(req, res, false));
    router.delete('/users/:id', (req, res) => mutateUser(req, res, true));
    return router;
}

module.exports = { createUserRouter };
