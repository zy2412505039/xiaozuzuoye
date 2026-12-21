/**
 * 轻量内存限流器（零依赖，适合本地单进程演示）：
 *  - createLimiter：固定时间窗口内按 key 计数，超过阈值返回 429；
 *  - 登录专用：按 IP + 用户名统计「失败次数」，连续失败达到阈值后锁定窗口期，
 *    登录成功后清零，避免撞库/暴力破解。
 */
function createLimiter({ windowMs = 60_000, max = 300, message = '请求过于频繁，请稍后再试' } = {}) {
  const buckets = new Map(); // key -> { count, resetAt }

  // 定期清理过期桶，避免长期运行内存增长
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
  }, windowMs);
  if (timer.unref) timer.unref();

  function hit(key, cost = 1) {
    const now = Date.now();
    let b = buckets.get(key);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(key, b);
    }
    b.count += cost;
    return { count: b.count, resetAt: b.resetAt };
  }

  function middleware(req, res, next) {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const { count, resetAt } = hit(key);
    if (count > max) {
      res.setHeader('Retry-After', String(Math.ceil((resetAt - Date.now()) / 1000)));
      return res.status(429).json({ error: message });
    }
    next();
  }

  return { middleware, hit, buckets, reset: (key) => (key ? buckets.delete(key) : buckets.clear()) };
}

/** 登录失败限流：窗口内同一 IP+账号失败次数达到 max 次后，锁定到窗口结束 */
function createLoginGuard({ windowMs = 60_000, max = 5 } = {}) {
  const failures = new Map(); // key -> { count, resetAt }
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of failures) if (v.resetAt <= now) failures.delete(k);
  }, windowMs);
  if (timer.unref) timer.unref();

  function keyOf(req, username) {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    return `${ip}|${String(username || '').toLowerCase()}`;
  }

  /** 返回 { blocked, retryAfterSec } */
  function check(req, username) {
    const now = Date.now();
    const b = failures.get(keyOf(req, username));
    if (b && b.resetAt > now && b.count >= max) {
      return { blocked: true, retryAfterSec: Math.ceil((b.resetAt - now) / 1000) };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  function fail(req, username) {
    const k = keyOf(req, username);
    const now = Date.now();
    let b = failures.get(k);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + windowMs };
      failures.set(k, b);
    }
    b.count += 1;
    return { count: b.count, remaining: Math.max(0, max - b.count) };
  }

  function succeed(req, username) {
    failures.delete(keyOf(req, username));
  }

  return { check, fail, succeed, windowMs, max };
}

module.exports = { createLimiter, createLoginGuard };
