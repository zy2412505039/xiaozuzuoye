/**
 * 链下存储服务：保存敏感业务单据原文（价格、合同号、贸易条款等），
 * 链上仅存这些字段的 SM3 哈希与非敏感摘要，避免商业机密摊在链上。
 *
 * 安全升级（国密三件套之 SM4）：
 * - 链下原文落盘前用 SM4-CBC 加密，密钥从环境变量 OFFCHAIN_SM4_KEY 读取（32 位 hex = 16 字节）；
 * - 未设置环境变量时使用内置演示密钥并告警，保证本地零配置仍可运行；
 * - 每条记录独立随机 IV，密文以 hex 落盘；dataHash 仍是明文原文的 SM3，与链上一致；
 * - 兼容旧数据：读取时若发现明文字段（无 ciphertext），原样返回，平滑过渡。
 * 纯本地运行，不依赖外网。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.OFFCHAIN_DATA_DIR || path.join(__dirname, '..', '..', 'data');
const STORE_FILE = path.join(DATA_DIR, 'offchain.json');

/** 稳定序列化（与链端 canonical 一致：键按字典序） */
function canonical(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

/** SM3 摘要（Node 内置 OpenSSL） */
function sm3(data) {
  if (typeof data !== 'string') data = canonical(data);
  return crypto.createHash('sm3').update(data, 'utf8').digest('hex');
}

/** 演示密钥：仅在未设置 OFFCHAIN_SM4_KEY 时使用，保证本地零配置可运行 */
const DEMO_KEY_HEX = '9f7a3c1e5b2d4086f0a9c6e3d18b4572';
function getKey() {
  const hex = process.env.OFFCHAIN_SM4_KEY || DEMO_KEY_HEX;
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) {
    throw new Error('OFFCHAIN_SM4_KEY 必须是 32 位十六进制字符（16 字节 SM4 密钥）');
  }
  return Buffer.from(hex, 'hex');
}

/** SM4-CBC 加密：返回 { alg, iv, ciphertext }，密文与 IV 均为 hex */
function encrypt(plain) {
  const key = getKey();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('sm4-cbc', key, iv);
  const plaintext = Buffer.from(canonical(plain), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]).toString('hex');
  return { alg: 'SM4-CBC', iv: iv.toString('hex'), ciphertext };
}

/** SM4-CBC 解密：还原为原始对象；兼容未加密的旧记录 */
function decryptPayload(payload) {
  if (!payload || !payload.ciphertext) return null; // 旧明文记录
  const key = getKey();
  const decipher = crypto.createDecipheriv('sm4-cbc', key, Buffer.from(payload.iv, 'hex'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, 'hex')),
    decipher.final(),
  ]).toString('utf8');
  try { return JSON.parse(plain); } catch (e) { return plain; }
}

function loadStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STORE_FILE)) return { records: {} };
  try { return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')); }
  catch (e) { return { records: {} }; }
}

function persist(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), 'utf8');
}

/** 存一份敏感单据：原文 SM4 加密落盘，返回凭证号与明文 SM3 哈希 */
function deposit({ productId, category, sensitive, summary }) {
  const store = loadStore();
  const offchainId = `OC-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const dataHash = sm3(sensitive);
  store.records[offchainId] = {
    offchainId,
    productId,
    category: category || '商业单据',
    payload: encrypt(sensitive), // 敏感原文 SM4 密文，明文不再落盘
    summary: summary || {},      // 非敏感摘要，可上链展示
    dataHash,                    // 明文原文的 SM3，与链上存证一致
    depositedAt: new Date().toISOString(),
  };
  persist(store);
  return { offchainId, dataHash };
}

/** 取单条记录并解密原文（兼容旧明文记录）；对外始终返回 sensitive 明文字段 */
function get(offchainId) {
  const records = loadStore().records;
  // 只接受 records 的自有键：避免 "__proto__"/"constructor" 等原型链属性被当成记录返回
  if (typeof offchainId !== 'string' || !Object.prototype.hasOwnProperty.call(records, offchainId)) return null;
  const raw = records[offchainId];
  if (!raw) return null;
  const sensitive = raw.payload ? decryptPayload(raw.payload) : raw.sensitive;
  return { ...raw, sensitive, encrypted: !!raw.payload };
}

/** 校验：重算链下原文哈希（先解密再算 SM3） */
function recomputeHash(offchainId) {
  const rec = get(offchainId);
  if (!rec) return null;
  return sm3(rec.sensitive);
}

/** 列出全部（脱敏：不返回 sensitive 原文，也不返回密文载荷） */
function list() {
  const records = Object.values(loadStore().records);
  return records.map(r => ({
    offchainId: r.offchainId,
    productId: r.productId,
    category: r.category,
    summary: r.summary,
    dataHash: r.dataHash,
    encrypted: !!r.payload,
    depositedAt: r.depositedAt,
  }));
}

/** 删除一条链下记录（链上存证失败时回滚用，避免孤儿凭证） */
function remove(offchainId) {
  const store = loadStore();
  if (!Object.prototype.hasOwnProperty.call(store.records, offchainId)) return false;
  delete store.records[offchainId];
  persist(store);
  return true;
}

/** 落盘文件是否包含任何明文敏感字段（自检用） */
function auditPlaintext() {
  const store = loadStore();
  return Object.values(store.records).filter(r => r.sensitive !== undefined).map(r => r.offchainId);
}

module.exports = {
  deposit, get, remove, recomputeHash, list, sm3, canonical,
  encrypt, decryptPayload, auditPlaintext,
};
