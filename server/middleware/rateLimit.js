const crypto = require('node:crypto');

function createRateLimiter({ windowMs, max, key = req => req.ip || req.socket?.remoteAddress || 'unknown', maxEntries = 10000, now = Date.now }) {
    const buckets = new Map();
    let lastSweep = 0;
    return (req, res, next) => {
        const time = now();
        if (time - lastSweep >= Math.min(windowMs, 60000)) {
            for (const [id, bucket] of buckets) if (bucket.resetAt <= time) buckets.delete(id);
            lastSweep = time;
        }
        const id = crypto.createHash('sha256').update(String(key(req))).digest('hex');
        let bucket = buckets.get(id);
        if (!bucket || bucket.resetAt <= time) {
            // Fail closed at capacity; arbitrary usernames/IPs cannot evict an
            // existing hot bucket and reset a brute-force budget.
            if (!bucket && buckets.size >= maxEntries) {
                res.setHeader('Retry-After', String(Math.ceil(windowMs / 1000)));
                return res.status(429).json({ error: '请求过于频繁，请稍后重试', code: 'rate_limited' });
            }
            bucket = { count: 0, resetAt: time + windowMs };
            buckets.set(id, bucket);
        }
        bucket.count += 1;
        if (bucket.count > max) {
            res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - time) / 1000))));
            return res.status(429).json({ error: '请求过于频繁，请稍后重试', code: 'rate_limited' });
        }
        next();
    };
}

module.exports = { createRateLimiter };
