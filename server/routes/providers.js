const { Router } = require('express');
const crypto = require('crypto');
const { requireScope, denyToken, isAdminSession, requireAdmin } = require('../middleware/scope');
const { isObject, validId, validNumericId, safeLog, httpUrl, safeStoragePath } = require('../middleware/security');

const text = (value, max, empty = false) => typeof value === 'string' && (empty || value.trim().length > 0)
    && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const numericId = value => (typeof value === 'number' || typeof value === 'string') && validNumericId(String(value));
const flag = value => [0, 1, true, false].includes(value);
const generateKey = prefix => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;

function validateProvider(body) {
    if (!isObject(body) || !text(body.provider_name, 50) || !text(body.api_host, 255)) return false;
    try {
        const url = httpUrl(body.api_host);
        if (url.search || !safeStoragePath(url.pathname)) return false;
    } catch { return false; }
    if (body.status !== undefined && ![0, 1].includes(body.status)) return false;
    for (const [key, max] of [['api_token', 255], ['alist_username', 100], ['alist_password', 255]]) {
        if (body[key] !== undefined && body[key] !== null && !text(body[key], max, true)) return false;
    }
    return true;
}

function validateMount(body) {
    if (!isObject(body) || !numericId(body.provider_id) || !text(body.mount_name, 50)) return false;
    if (body.mount_path !== undefined && (!safeStoragePath(body.mount_path) || body.mount_path.length > 255)) return false;
    if (body.status !== undefined && ![0, 1].includes(body.status)) return false;
    if (['is_backup', 'is_public'].some(key => body[key] !== undefined && !flag(body[key]))) return false;
    if (body.backup_for !== undefined && body.backup_for !== null && body.backup_for !== '' && !validId(body.backup_for)) return false;
    return !body.is_backup || validId(body.backup_for);
}

function createProviderRouter(db, authMiddleware) {
    const router = Router();
    const admin = [authMiddleware, denyToken, requireAdmin];

    router.get('/providers', authMiddleware, denyToken, async (req, res) => {
        try {
            const [rows] = await db.query(
                'SELECT id, provider_key, provider_name, api_host, alist_username, status, created_at FROM image_providers ORDER BY id ASC LIMIT 1000'
            );
            res.json({ data: rows.map(({ api_token, alist_password, api_host, alist_username, ...provider }) => ({
                ...provider, ...(isAdminSession(req) ? { api_host, alist_username } : {}),
            })) });
        } catch (err) {
            safeLog('[Providers] 查询失败', err);
            res.status(500).json({ error: '查询存储节点失败' });
        }
    });

    router.post('/providers', ...admin, async (req, res) => {
        if (!validateProvider(req.body)) return res.status(400).json({ error: '存储节点配置无效，地址必须为 HTTP(S) 来源' });
        const { provider_name, api_host, api_token, alist_username, alist_password } = req.body;
        const provider_key = generateKey('alist');
        try {
            const [result] = await db.query(
                `INSERT INTO image_providers (provider_key, provider_name, api_host, api_token, alist_username, alist_password)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [provider_key, provider_name, httpUrl(api_host).href.replace(/\/+$/, ''), api_token || '', alist_username || '', alist_password || '']
            );
            res.json({ success: true, id: result.insertId, provider_key });
        } catch (err) {
            safeLog('[Providers] 新增失败', err);
            res.status(500).json({ error: '新增存储节点失败' });
        }
    });

    router.put('/providers/:id', ...admin, async (req, res) => {
        if (!validNumericId(req.params.id)) return res.status(404).json({ error: '存储节点不存在' });
        if (!validateProvider(req.body)) return res.status(400).json({ error: '存储节点配置无效' });
        const { provider_name, api_host, api_token, alist_username, alist_password, status } = req.body;
        try {
            const [result] = await db.query(
                `UPDATE image_providers
                 SET provider_name=?, api_host=?, api_token=COALESCE(?, api_token), alist_username=?, alist_password=COALESCE(?, alist_password), status=?
                 WHERE id=?`,
                [provider_name, httpUrl(api_host).href.replace(/\/+$/, ''), api_token ?? null, alist_username || '', alist_password ?? null, status ?? 1, req.params.id]
            );
            if (!result.affectedRows) return res.status(404).json({ error: '存储节点不存在' });
            res.json({ success: true });
        } catch (err) {
            safeLog('[Providers] 更新失败', err);
            res.status(500).json({ error: '更新存储节点失败' });
        }
    });

    router.delete('/providers/:id', ...admin, async (req, res) => {
        if (!validNumericId(req.params.id)) return res.status(404).json({ error: '存储节点不存在' });
        try {
            const [result] = await db.query('DELETE FROM image_providers WHERE id = ?', [req.params.id]);
            if (!result.affectedRows) return res.status(404).json({ error: '存储节点不存在' });
            res.json({ success: true });
        } catch (err) {
            safeLog('[Providers] 删除失败', err);
            res.status(500).json({ error: '删除存储节点失败' });
        }
    });

    router.get('/mounts', authMiddleware, requireScope('upload', 'read'), async (req, res) => {
        try {
            const [rows] = await db.query(
                `SELECT m.id, m.provider_id, m.mount_key, m.mount_name, m.mount_path, m.is_backup, m.backup_for,
                        m.is_public, m.owner_id, m.status, m.created_at, p.provider_key, p.provider_name
                 FROM image_mounts m JOIN image_providers p ON m.provider_id = p.id
                 ${isAdminSession(req) ? '' : 'WHERE (m.is_public = 1 OR m.owner_id = ?) AND m.status = 1 AND p.status = 1'}
                 ORDER BY m.is_public DESC, m.is_backup ASC, m.id ASC LIMIT 1000`,
                isAdminSession(req) ? [] : [req.user.id]
            );
            res.json({ data: rows.map(({ api_token, alist_password, api_host, alist_username, ...mount }) => mount) });
        } catch (err) {
            safeLog('[Mounts] 查询失败', err);
            res.status(500).json({ error: '查询挂载点失败' });
        }
    });

    router.post('/mounts', ...admin, async (req, res) => {
        if (!validateMount(req.body)) return res.status(400).json({ error: '挂载点配置无效，路径必须是无穿越的绝对路径' });
        const { provider_id, mount_name, mount_path, is_backup, backup_for, is_public } = req.body;
        const mount_key = generateKey('mount');
        try {
            const [result] = await db.query(
                `INSERT INTO image_mounts (provider_id, mount_key, mount_name, mount_path, is_backup, backup_for, is_public, owner_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [provider_id, mount_key, mount_name, mount_path || '/', is_backup ? 1 : 0, backup_for || null, is_public ? 1 : 0, is_public ? null : req.user.id]
            );
            res.json({ success: true, id: result.insertId, mount_key });
        } catch (err) {
            safeLog('[Mounts] 新增失败', err);
            res.status(500).json({ error: '新增挂载点失败' });
        }
    });

    router.put('/mounts/:id', ...admin, async (req, res) => {
        if (!validNumericId(req.params.id)) return res.status(404).json({ error: '挂载点不存在' });
        if (!validateMount(req.body)) return res.status(400).json({ error: '挂载点配置无效' });
        const { provider_id, mount_name, mount_path, is_backup, backup_for, is_public, status } = req.body;
        try {
            const [result] = await db.query(
                `UPDATE image_mounts
                 SET provider_id=?, mount_name=?, mount_path=?, is_backup=?, backup_for=?, is_public=?, owner_id=?, status=?
                 WHERE id=?`,
                [provider_id, mount_name, mount_path || '/', is_backup ? 1 : 0, backup_for || null, is_public ? 1 : 0, is_public ? null : req.user.id, status ?? 1, req.params.id]
            );
            if (!result.affectedRows) return res.status(404).json({ error: '挂载点不存在' });
            res.json({ success: true });
        } catch (err) {
            safeLog('[Mounts] 更新失败', err);
            res.status(500).json({ error: '更新挂载点失败' });
        }
    });

    router.delete('/mounts/:id', ...admin, async (req, res) => {
        if (!validNumericId(req.params.id)) return res.status(404).json({ error: '挂载点不存在' });
        try {
            const [result] = await db.query('DELETE FROM image_mounts WHERE id = ?', [req.params.id]);
            if (!result.affectedRows) return res.status(404).json({ error: '挂载点不存在' });
            res.json({ success: true });
        } catch (err) {
            safeLog('[Mounts] 删除失败', err);
            res.status(500).json({ error: '删除挂载点失败' });
        }
    });
    return router;
}

module.exports = { createProviderRouter };
