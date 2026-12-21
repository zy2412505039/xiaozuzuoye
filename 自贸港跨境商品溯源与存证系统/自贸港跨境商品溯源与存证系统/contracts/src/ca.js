/**
 * 联盟 CA 证书体系 + 治理多签（国密 SM2/SM3）
 *
 * 解决的痛点：原先节点身份只是 validators.json 里的 role 字符串 + 一把公钥，
 * 没有签发者、没有有效期、没有吊销机制，敏感操作也无法要求多方共同授权。
 *
 * 本模块提供：
 *  1. 根 CA 密钥对（落盘复用）与节点证书签发：证书绑定 nodeId / role / 节点 SM2 公钥 /
 *     序列号 / 有效期 / chainId，由根 CA 私钥签名；
 *  2. 证书校验：签名、有效期、chainId、吊销列表；
 *  3. 治理多签：合约注册/激活/冻结、CA 吊销等操作需 >= quorum(2f+1) 个
 *     持有效证书的联盟节点共同签名，投票人去重、逐票 SM2 验签。
 *
 * 纯 Node.js 内置 crypto，零外部依赖。
 */
const fs = require('fs');
const path = require('path');
const { canonical, sm3, hashObject, generateKeyPair, sign, verify } = require('./crypto');

const CA_DIR = path.join(__dirname, '..', 'data', 'ca');
const ROOT_KEY_FILE = path.join(CA_DIR, 'root.keys.json');
const REVOCATION_FILE = path.join(CA_DIR, 'revocations.json');

/** 证书被签名的载荷（不含 signature） */
function certificatePayload(cert) {
  return {
    serial: cert.serial,
    chainId: cert.chainId,
    nodeId: cert.nodeId,
    role: cert.role,
    roleLabel: cert.roleLabel || '',
    publicKey: cert.publicKey,
    issuedAt: cert.issuedAt,
    expiresAt: cert.expiresAt,
    issuer: cert.issuer,
  };
}

function ensureRootCA() {
  fs.mkdirSync(CA_DIR, { recursive: true });
  if (fs.existsSync(ROOT_KEY_FILE)) {
    const root = JSON.parse(fs.readFileSync(ROOT_KEY_FILE, 'utf8'));
    if (root.algorithm === 'SM2-SM3' && root.publicKey && root.privateKey) return root;
  }
  const kp = generateKeyPair();
  const root = {
    issuer: 'FTZ-TRACE-ROOT-CA',
    algorithm: 'SM2-SM3',
    createdAt: new Date().toISOString(),
    ...kp,
  };
  fs.writeFileSync(ROOT_KEY_FILE, JSON.stringify(root, null, 2), 'utf8');
  return root;
}

/** 用根 CA 为一个联盟节点签发证书（幂等：相同输入得到相同证书） */
function issueCertificate(root, validator, chainId, opts = {}) {
  const issuedAt = opts.issuedAt || '2026-01-01T00:00:00.000Z';
  const years = opts.years || 10;
  const expiresAt = opts.expiresAt || new Date(new Date(issuedAt).getTime() + years * 365 * 86400000).toISOString();
  const cert = {
    serial: `FTZ-CA-${sm3(chainId + '|' + validator.id).slice(0, 16).toUpperCase()}`,
    chainId,
    nodeId: validator.id,
    role: validator.role,
    roleLabel: validator.roleLabel || '',
    publicKey: validator.publicKey,
    issuedAt,
    expiresAt,
    issuer: root.issuer,
    algorithm: 'SM2-SM3',
  };
  cert.signature = sign(certificatePayload(cert), root.privateKey);
  return cert;
}

function readRevocations() {
  try { return JSON.parse(fs.readFileSync(REVOCATION_FILE, 'utf8')).serials || []; }
  catch (e) { return []; }
}
function writeRevocations(serials) {
  fs.mkdirSync(CA_DIR, { recursive: true });
  fs.writeFileSync(REVOCATION_FILE, JSON.stringify({ serials }, null, 2), 'utf8');
}

/**
 * 校验证书：CA 签名 → 有效期 → chainId → 吊销列表。
 * 返回 { ok, reason }，便于节点启动与多签验票时给出明确拒绝原因。
 */
function verifyCertificate(cert, rootPublicKey, chainId, now = Date.now(), revoked = []) {
  if (!cert || typeof cert !== 'object') return { ok: false, reason: '证书缺失' };
  if (cert.issuer !== 'FTZ-TRACE-ROOT-CA') return { ok: false, reason: '签发者不是联盟根 CA' };
  if (cert.algorithm !== 'SM2-SM3') return { ok: false, reason: '证书算法非国密 SM2-SM3' };
  if (cert.chainId !== chainId) return { ok: false, reason: '证书 chainId 与当前链不匹配' };
  if (!verify(certificatePayload(cert), cert.signature, rootPublicKey)) {
    return { ok: false, reason: 'CA 签名验签失败（证书被篡改或伪造）' };
  }
  const t = new Date(cert.expiresAt).getTime();
  const s = new Date(cert.issuedAt).getTime();
  if (!Number.isFinite(t) || !Number.isFinite(s)) return { ok: false, reason: '证书有效期格式错误' };
  if (now < s) return { ok: false, reason: '证书尚未生效' };
  if (now > t) return { ok: false, reason: '证书已过期' };
  if (revoked.includes(cert.serial)) return { ok: false, reason: '证书已被吊销' };
  return { ok: true, reason: '证书有效' };
}

/** 治理操作签名载荷：绑定操作类型与参数，防止签名被挪用到别的操作 */
function governancePayload(op, params) {
  return { domain: 'FTZ-GOVERNANCE-V1', op, params: params || {} };
}

/** 单个联盟节点对治理操作签名 */
function signGovernance(op, params, keys, nodeId) {
  return { voter: nodeId, signature: sign(governancePayload(op, params), keys.privateKey) };
}

/**
 * 校验多签：逐票验 SM2 签名 + 投票人证书有效性 + 去重 + 达到 quorum。
 * certificates: { [nodeId]: cert }；publicKeys: { [nodeId]: pem }
 */
function verifyMultiSig(op, params, signatures, quorum, publicKeys, certificates, opts = {}) {
  const rootPublicKey = opts.rootPublicKey;
  const chainId = opts.chainId;
  const revoked = opts.revoked || [];
  const now = opts.now || Date.now();
  if (!Array.isArray(signatures) || signatures.length === 0) {
    return { ok: false, count: 0, quorum, signers: [], reason: '缺少多签签名' };
  }
  const seen = new Set();
  const signers = [];
  const problems = [];
  for (const s of signatures) {
    if (!s || !s.voter || !s.signature) { problems.push('存在格式非法的签名项'); continue; }
    if (seen.has(s.voter)) { problems.push(`${s.voter} 重复投票`); continue; }
    const pub = publicKeys[s.voter];
    if (!pub) { problems.push(`${s.voter} 不是联盟节点`); continue; }
    if (!verify(governancePayload(op, params), s.signature, pub)) {
      problems.push(`${s.voter} 签名验签失败`); continue;
    }
    if (rootPublicKey && certificates) {
      const cr = verifyCertificate(certificates[s.voter], rootPublicKey, chainId, now, revoked);
      if (!cr.ok) { problems.push(`${s.voter} ${cr.reason}`); continue; }
    }
    seen.add(s.voter);
    signers.push(s.voter);
  }
  return {
    ok: signers.length >= quorum,
    count: signers.length,
    quorum,
    signers,
    problems,
    reason: signers.length >= quorum ? '多签法定票数达标' : `有效签名 ${signers.length}/${quorum}，未达法定票数`,
  };
}

/** 为 validators.runtime.json 生成/补齐 CA 根公钥与全部节点证书（幂等） */
function provision(configPath, opts = {}) {
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const root = ensureRootCA();
  const chainId = cfg.chainId;
  const certificates = {};
  cfg.validators.forEach(v => {
    certificates[v.id] = issueCertificate(root, v, chainId, opts);
    v.certificate = certificates[v.id];
  });
  cfg.ca = {
    issuer: root.issuer,
    algorithm: 'SM2-SM3',
    publicKey: root.publicKey,
    rootCertDigest: sm3(canonical({ issuer: root.issuer, publicKey: root.publicKey, chainId })),
    issuedCertificates: cfg.validators.length,
  };
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  return { root, certificates, config: cfg };
}

module.exports = {
  CA_DIR, ROOT_KEY_FILE, REVOCATION_FILE,
  certificatePayload, ensureRootCA, issueCertificate,
  readRevocations, writeRevocations, verifyCertificate,
  governancePayload, signGovernance, verifyMultiSig, provision,
};
