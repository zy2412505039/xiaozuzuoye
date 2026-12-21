/** 身份认证与基于角色的访问控制 */
const { verify } = require('../services/auth.service');

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const user = verify(token);
  if (!user) return res.status(401).json({ error: '登录已失效，请重新登录' });
  req.user = user;
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: `当前角色无权执行该操作，需要角色：${roles.join(' / ')}` });
    }
    next();
  };
}

module.exports = { requireAuth, requireRole };
