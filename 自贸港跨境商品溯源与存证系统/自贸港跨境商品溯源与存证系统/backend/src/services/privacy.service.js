/**
 * 业务层隐私预处理：商品登记时在「提交交易之前」就把隐私字段加密。
 *
 * 这样账本里的交易明文（params）也不会泄漏敏感字段；
 * 合约端只做纯存储与状态机，无需知道密钥。历史交易没有 privateFields，路径完全不变。
 */
const crypto = require('crypto');
const privacy = require('../../../contracts/src/privacy');
const { sm3, canonical } = require('../../../contracts/src/crypto');

/** 与合约 registerProduct 的 evidence 构造保持一致，保证存证哈希可在授权方用明文复算 */
function defaultEvidence(p) {
  return {
    name: p.name, hsCode: p.hsCode, batchNo: p.batchNo, origin: p.origin,
    destination: p.destination, quantity: p.quantity, unit: p.unit,
    producer: p.producer, description: p.description, imageHash: p.imageHash,
  };
}

/**
 * 若声明了 privateFields：加密 params 中对应字段与 evidence，并附带明文 evidence 的 SM3 哈希。
 * 返回值可直接作为链上合约参数。
 */
function prepareRegister(params) {
  const fields = privacy.normalizePrivateFields(params.privateFields);
  if (!fields.length) return params;
  // 每次登记使用独立种子（不落链，只影响密文内容，解密不需要它）
  const seed = crypto.randomBytes(8).toString('hex');
  const out = privacy.encryptFields(params, fields, seed);
  const evidence = params.evidence && typeof params.evidence === 'object' ? params.evidence : defaultEvidence(params);
  out.evidence = privacy.encryptFields(evidence, fields.filter(f => evidence[f] !== undefined), seed);
  out.evidenceHash = sm3(canonical(evidence));
  out.privateFields = fields;
  return out;
}

module.exports = { prepareRegister };
