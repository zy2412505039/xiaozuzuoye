/**
 * 密码学工具模块（国密版）
 * 提供：稳定序列化(canonical JSON)、SM3 哈希、Merkle 树、SM2 签名/验签、密钥持久化
 * 纯 Node.js 内置 crypto 实现，无外部依赖。
 *
 * 国密合规说明：
 * - 摘要算法采用 SM3（GB/T 32905-2016），输出 32 字节；
 * - 非对称算法采用 SM2（GB/T 32918），基于椭圆曲线；
 * - 依赖 Node.js 内置 OpenSSL 3.x 国密实现，无需引入第三方库。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/** 稳定的 JSON 序列化：对象键按字典序排列，保证任意节点得到完全一致的字节流 */
function canonical(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

/** SM3 摘要，输出 64 位 hex（32 字节） */
function sm3(data) {
  if (typeof data !== 'string') data = canonical(data);
  return crypto.createHash('sm3').update(data, 'utf8').digest('hex');
}

/** sha256 作为兼容别名保留：内部实际为 SM3，避免漏改调用点造成算法混用 */
const sha256 = sm3;

function hashObject(obj) {
  return sm3(canonical(obj));
}

/** 由交易哈希列表构造 Merkle 根。奇数个节点时复制最后一个节点。 */
function merkleRoot(hashes) {
  if (!hashes || hashes.length === 0) return sm3('');
  let layer = hashes.slice();
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i];
      const right = layer[i + 1] || layer[i];
      next.push(sm3(left + right));
    }
    layer = next;
  }
  return layer[0];
}

/**
 * 为指定叶子生成 Merkle 存在性证明。
 * 规则与 merkleRoot 完全一致：两两拼接做 SM3，奇数个节点复制最后一个。
 * proof 每一项记录兄弟节点的哈希与自身所处位置（left/right），
 * 校验方只需 leaf + proof 即可重算出 root，无需整棵树。
 */
function merkleProof(hashes, targetHash) {
  if (!Array.isArray(hashes)) return null;
  const index = hashes.indexOf(targetHash);
  if (index < 0) return null;
  let idx = index;
  let layer = hashes.slice();
  const proof = [];
  while (layer.length > 1) {
    const isLeft = idx % 2 === 0;
    let sibling;
    if (isLeft) sibling = layer[idx + 1] !== undefined ? layer[idx + 1] : layer[idx]; // 奇数复制
    else sibling = layer[idx - 1];
    proof.push({ hash: sibling, position: isLeft ? 'right' : 'left' });
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i];
      const right = layer[i + 1] || layer[i];
      next.push(sm3(left + right));
    }
    layer = next;
    idx = Math.floor(idx / 2);
  }
  return { leaf: targetHash, index, proof, root: layer[0], leafCount: hashes.length };
}

/** 用 leaf + proof 重算 Merkle 根，与给定 root 比对 */
function verifyMerkleProof(leaf, proof, root) {
  if (!leaf || !Array.isArray(proof) || !root) return false;
  let h = leaf;
  for (const step of proof) {
    h = step.position === 'left' ? sm3(step.hash + h) : sm3(h + step.hash);
  }
  return h === root;
}

/** 生成 SM2 密钥对（命名曲线 SM2，PEM 格式持久化） */
function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'SM2',
  });
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    algorithm: 'SM2-SM3',
  };
}

/**
 * 对任意对象做 SM2 签名（以 SM3 作为摘要），返回 DER 编码的 hex 字符串。
 * SM2 必须搭配 SM3 摘要，不可与 SHA-256 混用。
 */
function sign(payload, privateKeyPem) {
  const data = Buffer.from(canonical(payload), 'utf8');
  return crypto.sign('sm3', data, privateKeyPem).toString('hex');
}

function verify(payload, signatureHex, publicKeyPem) {
  try {
    const data = Buffer.from(canonical(payload), 'utf8');
    const sig = Buffer.from(signatureHex, 'hex');
    return crypto.verify('sm3', data, publicKeyPem, sig);
  } catch (e) {
    return false;
  }
}

/**
 * 每个节点拥有独立密钥对。首次运行生成并落盘，重启后复用，保证身份稳定。
 * 若检测到旧算法密钥（secp256k1），自动升级重建，防止算法混用。
 */
function getKeyStore(nodeId, keyDir) {
  fs.mkdirSync(keyDir, { recursive: true });
  const file = path.join(keyDir, `${nodeId}.keys.json`);
  if (fs.existsSync(file)) {
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (store.algorithm === 'SM2-SM3' && store.publicKey && store.privateKey) return store;
    console.warn(`[${nodeId}] 检测到旧算法密钥，已升级为 SM2-SM3`);
  }
  const kp = generateKeyPair();
  const store = { nodeId, ...kp };
  fs.writeFileSync(file, JSON.stringify(store, null, 2), 'utf8');
  return store;
}

module.exports = {
  canonical,
  sm3,
  sha256,
  hashObject,
  merkleRoot,
  merkleProof,
  verifyMerkleProof,
  generateKeyPair,
  sign,
  verify,
  getKeyStore,
};
