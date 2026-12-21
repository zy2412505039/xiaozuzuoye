/**
 * 口令安全服务：国密 SM3 加盐多轮哈希（PBKDF 风格），零第三方依赖。
 *
 * 设计要点：
 * - 账号配置中只保存 passwordSalt / passwordHash / passwordRounds，不再保存明文口令；
 * - 哈希 = 反复迭代 rounds 次的 SM3("salt:password")，salt 为每账号独立随机值，
 *   即使两个账号口令相同，落盘摘要也完全不同，且无法用彩虹表直接反查；
 * - 口令比对使用 crypto.timingSafeEqual，避免按字节提前返回造成的时序侧信道。
 */
const crypto = require('crypto');

const DEFAULT_ROUNDS = 1200;

function sm3Hex(input) {
  return crypto.createHash('sm3').update(input, 'utf8').digest('hex');
}

/** 计算 SM3 加盐多轮哈希 */
function hashPassword(password, salt, rounds = DEFAULT_ROUNDS) {
  if (typeof password !== 'string' || !salt) return '';
  let digest = `${salt}:${password}`;
  for (let i = 0; i < rounds; i++) digest = sm3Hex(digest);
  return digest;
}

/** 生成新的随机盐与口令摘要（用于初始化账号或修改口令） */
function hashNewPassword(password, rounds = DEFAULT_ROUNDS) {
  const salt = crypto.randomBytes(12).toString('hex');
  return { passwordSalt: salt, passwordHash: hashPassword(password, salt, rounds), passwordRounds: rounds };
}

/** 常量时间比对口令，返回 boolean */
function verifyPassword(password, account) {
  if (!account || !account.passwordHash || !account.passwordSalt) return false;
  const computed = hashPassword(password, account.passwordSalt, account.passwordRounds || DEFAULT_ROUNDS);
  const a = Buffer.from(String(computed), 'utf8');
  const b = Buffer.from(String(account.passwordHash), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = { DEFAULT_ROUNDS, hashPassword, hashNewPassword, verifyPassword };
