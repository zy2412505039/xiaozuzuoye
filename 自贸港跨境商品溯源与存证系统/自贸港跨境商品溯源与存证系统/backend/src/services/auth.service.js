/** 轻量令牌服务：HMAC-SHA256 签名，无第三方依赖，满足本地演示需要。 */
const crypto = require('crypto');
const config = require('../config');

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function sign(data) {
  return crypto.createHmac('sha256', config.jwtSecret).update(data).digest('base64url');
}

function issue(user) {
  // 人 -> 企业(角色) -> 联盟节点 -> CA 证书：令牌携带节点与证书序列号，
  // 由链端合约的节点权限与 CA 校验共同兜底，单纯伪造 role 字符串不再足够。
  const identity = config.nodeIdentity(user.role);
  const payload = {
    username: user.username,
    role: user.role,
    name: user.name,
    contact: user.contact,
    nodeId: identity ? identity.id : null,
    certSerial: identity ? identity.certificateSerial : null,
    certIssuer: identity ? identity.certificateIssuer : null,
    exp: Date.now() + config.tokenTtlMs,
  };
  const body = base64url(JSON.stringify(payload));
  return `${body}.${sign(body)}`;
}

function verify(token) {
  if (!token || typeof token !== 'string') return null;
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;
  const expected = sign(body);
  if (signature.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.exp < Date.now()) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

module.exports = { issue, verify };
