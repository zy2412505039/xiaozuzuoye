const express = require('express');
const config = require('../config');
const { issue } = require('../services/auth.service');
const { verifyPassword } = require('../services/password.service');
const { createLoginGuard } = require('../middleware/rateLimit');
const { requireAuth } = require('../middleware/auth');
const { body } = require('../middleware/validate');

const router = express.Router();
const loginGuard = createLoginGuard({
  windowMs: config.security.loginWindowMs,
  max: config.security.loginMaxFailures,
});

const loginSchema = {
  username: { type: 'string', required: true, min: 1, max: 64, label: '账号' },
  password: { type: 'string', required: true, min: 1, max: 128, trim: false, label: '密码' },
};

router.post('/login', body(loginSchema), (req, res) => {
  const { username, password } = req.body || {};
  const name = typeof username === 'string' ? username.trim() : '';

  // 登录失败限流：同一 IP + 账号 1 分钟内失败 5 次即锁定，防暴力破解
  const guard = loginGuard.check(req, name);
  if (guard.blocked) {
    res.setHeader('Retry-After', String(guard.retryAfterSec));
    return res.status(429).json({ error: `登录失败次数过多，请 ${guard.retryAfterSec} 秒后再试` });
  }

  const account = config.accounts.find(a => a.username === name);
  // 统一错误信息，不区分「账号不存在」与「密码错误」，避免账号枚举
  if (!account || typeof password !== 'string' || !verifyPassword(password, account)) {
    const f = loginGuard.fail(req, name);
    const suffix = f.remaining > 0 ? `（还可尝试 ${f.remaining} 次）` : '（尝试次数过多，已临时锁定）';
    return res.status(401).json({ error: `账号或密码错误${suffix}` });
  }

  loginGuard.succeed(req, name);
  const node = config.nodeIdentity(account.role);
  return res.json({
    token: issue(account),
    expiresIn: config.tokenTtlMs,
    user: {
      username: account.username,
      role: account.role,
      roleLabel: config.roleMeta[account.role].label,
      name: account.name,
      contact: account.contact,
      node,
    },
  });
});

router.get('/me', requireAuth, (req, res) => res.json({ user: req.user }));

module.exports = router;
