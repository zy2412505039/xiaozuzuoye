/**
 * 敏感字段链上加密（字段级隐私）
 *
 * 目标：商品登记时可指定「隐私字段」，这些字段在链上世界状态与事件存证中只保存 SM4-CBC 密文，
 * 账本文件被直接打开也看不到明文；授权角色（7 个联盟业务方）查询时由后端解密，
 * 社会公众/未登录只看到掩码。
 *
 * 确定性要求：
 * - 所有节点必须使用同一把联盟共享密钥（nodes/privacy-key.json，由 init.js 生成）；
 * - IV 由「交易哈希 + 字段名」经 SM3 派生，禁止随机 IV，否则各节点回放出的 stateRoot 不一致。
 *
 * 兼容性：历史区块没有 privateFields 字段，registerProduct 走原路径，
 * 因此新增本模块不改变既有账本的回放结果。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sm3 } = require('./crypto');

const KEY_FILE = path.join(__dirname, '..', 'nodes', 'privacy-key.json');
// 仅当未执行 init.js 且未设置环境变量时使用的演示密钥，保证单测/临时脚本可复现
const DEMO_KEY_HEX = '0123456789abcdeffedcba9876543210';

let cachedKey = null;
function loadKey() {
  if (cachedKey) return cachedKey;
  let hex = process.env.PRIVACY_SM4_KEY || '';
  if (!hex) {
    try {
      const file = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
      if (file && typeof file.key === 'string') hex = file.key;
    } catch (e) { /* 未初始化时回退演示密钥 */ }
  }
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) hex = DEMO_KEY_HEX;
  cachedKey = Buffer.from(hex, 'hex');
  return cachedKey;
}

/** 允许加密的商品字段白名单：productId / name 保持明文，作为链上主键与展示名 */
const PRIVATE_FIELD_WHITELIST = [
  'hsCode', 'batchNo', 'origin', 'destination', 'quantity', 'unit',
  'producer', 'description', 'imageHash',
];

function normalizePrivateFields(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(x => String(x)).filter(f => PRIVATE_FIELD_WHITELIST.includes(f)))];
}

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith('sm4:v1:');
}

/**
 * 明文类型标记：非字符串字段（数字、布尔、对象、数组）在加密前用该前缀编码 JSON，
 * 解密时还原为原始类型，避免 quantity:100 解密后变成字符串 "100"。
 * 历史密文不含此前缀，解密后仍按原行为返回字符串，完全向后兼容。
 */
const TYPE_PREFIX = 'ftz-t1:';
function encodePlain(value) {
  if (typeof value === 'string' && !value.startsWith(TYPE_PREFIX)) return value;
  return TYPE_PREFIX + JSON.stringify(value);
}
function decodePlain(text) {
  if (typeof text === 'string' && text.startsWith(TYPE_PREFIX)) {
    try { return JSON.parse(text.slice(TYPE_PREFIX.length)); } catch (e) { return text; }
  }
  return text;
}

/** 加密单个字符串值；ivSeed 必须确定（交易哈希 + 字段名） */
function encryptValue(value, ivSeed) {
  if (value === undefined || value === null) return value;
  const text = encodePlain(value);
  const iv = Buffer.from(sm3(String(ivSeed)).slice(0, 32), 'hex');
  const cipher = crypto.createCipheriv('sm4-cbc', loadKey(), iv);
  const ct = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString('hex');
  return `sm4:v1:${iv.toString('hex')}:${ct}`;
}

/** 解密单值；非法密文返回 null（调用方决定展示掩码还是报错） */
function decryptValue(value) {
  if (!isEncrypted(value)) return value;
  const parts = value.split(':');
  try {
    const iv = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('sm4-cbc', loadKey(), iv);
    return decodePlain(Buffer.concat([decipher.update(Buffer.from(parts[3], 'hex')), decipher.final()]).toString('utf8'));
  } catch (e) { return null; }
}

/** 按字段列表加密对象，返回新对象（原对象不被修改） */
function encryptFields(obj, fields, seedPrefix) {
  const out = { ...obj };
  for (const f of fields) {
    if (out[f] === undefined) continue;
    out[f] = encryptValue(out[f], `${seedPrefix}:${f}`);
  }
  return out;
}

/** 按字段列表解密对象；失败字段保留掩码而不是抛错，避免一条坏数据阻断整条溯源 */
function decryptFields(obj, fields) {
  const out = { ...obj };
  for (const f of fields) {
    if (!isEncrypted(out[f])) continue;
    out[f] = decryptValue(out[f]) ?? '***（密文损坏，无法解密）';
  }
  return out;
}

/** 公开视图掩码：保留密文不可读，统一替换为占位符 */
const MASK = '***（隐私字段，仅联盟成员可解密）';
function maskFields(obj, fields) {
  const out = { ...obj };
  for (const f of fields) {
    if (isEncrypted(out[f])) out[f] = MASK;
  }
  return out;
}

module.exports = {
  PRIVATE_FIELD_WHITELIST, MASK,
  normalizePrivateFields, isEncrypted, encryptValue, decryptValue,
  encryptFields, decryptFields, maskFields,
};
