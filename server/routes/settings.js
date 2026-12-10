const { Router } = require('express');
const { getCompressionPolicy, validateCompressionPolicy, saveCompressionPolicy } = require('../utils/settings');
const { safeLog } = require('../middleware/security');
const { requireScope, denyToken, isAdminSession } = require('../middleware/scope');

function createSettingsRouter(db, authMiddleware) {
    const router = Router();

    router.get('/settings/compression', authMiddleware, requireScope('upload', 'read'), async (_req, res) => {
        try {
            res.json({ data: await getCompressionPolicy(db) });
        } catch (err) {
            safeLog('[Settings] 查询压缩策略失败', err);
            res.status(500).json({ error: '查询压缩策略失败' });
        }
    });

    router.put('/settings/compression', authMiddleware, denyToken, async (req, res) => {
        if (!isAdminSession(req)) {
            return res.status(403).json({ error: '仅管理员可通过登录会话修改压缩策略' });
        }

        try {
            const current = await getCompressionPolicy(db);
            const result = validateCompressionPolicy(req.body, current);
            if (!result.ok) return res.status(400).json({ error: result.error });

            const value = await saveCompressionPolicy(db, result.value, req.user.id);
            res.json({ success: true, data: value });
        } catch (err) {
            safeLog('[Settings] 保存压缩策略失败', err);
            if (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR') {
                return res.status(503).json({ error: '压缩策略表尚未升级，请先执行数据库迁移' });
            }
            res.status(500).json({ error: '保存压缩策略失败' });
        }
    });

    return router;
}

module.exports = { createSettingsRouter };
