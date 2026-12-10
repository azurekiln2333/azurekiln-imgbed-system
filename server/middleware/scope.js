function requireScope(...anyOf) {
    return (req, res, next) => {
        if (req.authType === 'jwt') return next();
        if (req.authType === 'token' && req.scopes instanceof Set && anyOf.some(scope => req.scopes.has(scope))) {
            return next();
        }
        return res.status(403).json({
            error: `令牌缺少 ${anyOf.join(' 或 ')} 权限`,
            code: 'insufficient_scope',
        });
    };
}

function denyToken(req, res, next) {
    if (req.authType === 'token') {
        return res.status(403).json({ error: '该接口仅限登录会话调用', code: 'token_not_allowed' });
    }
    return next();
}

function isAdminSession(req) {
    return req.authType === 'jwt' && req.user?.role === 'admin';
}

function requireAdmin(req, res, next) {
    if (!isAdminSession(req)) return res.status(403).json({ error: '仅管理员登录会话可调用此接口', code: 'admin_required' });
    return next();
}

module.exports = { requireScope, denyToken, isAdminSession, requireAdmin };
