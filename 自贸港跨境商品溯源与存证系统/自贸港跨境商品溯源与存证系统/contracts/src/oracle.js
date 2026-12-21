/**
 * 预言机（权威外部数据源）模块
 *
 * 解决的痛点：原先海关申报、质检结论都是业务方自己填的，链上只有"谁填的"，
 * 没有"数据来自谁、有没有被改过"的证明。
 *
 * 设计：
 *  - 每个权威数据源（海关总署数据中心、第三方检测机构等）持有一把 SM2 密钥对，
 *    公钥登记在 nodes/oracle-sources.json（联盟共享），私钥仅模拟数据源本地持有；
 *  - 数据源对结构化断言 { sourceId, subjectType, subjectId, claim, value, ts, nonce }
 *    做 SM2 签名，形成"签名过的外部数据"；
 *  - 链上通过 oracleSubmit 交易验签、检查 scope 与重放，通过后写入扩展状态；
 *  - 业务方提交质检/申报时可携带 oracleRef（数据摘要），把自填数据锚定到权威断言。
 *
 * 纯 Node.js 内置 crypto，零外部依赖；数据源为本地模拟，不引入任何外部网络调用。
 */
const fs = require('fs');
const path = require('path');
const { sm3, canonical, verify, sign, generateKeyPair } = require('./crypto');

const ORACLE_DIR = path.join(__dirname, '..', 'data', 'oracle');
const SOURCES_FILE = path.join(__dirname, '..', 'nodes', 'oracle-sources.json');

/** 数据源签名的规范载荷：采集/提交/链上验签必须使用完全相同的字段 */
function oracleSignPayload(r) {
  return {
    sourceId: r.sourceId,
    subjectType: r.subjectType,
    subjectId: r.subjectId,
    claim: r.claim,
    value: r.value,
    unit: r.unit || '',
    ts: r.ts,
    nonce: r.nonce,
  };
}

function oracleDigest(r) {
  return sm3(canonical(oracleSignPayload(r)));
}

function loadSources(file) {
  try {
    const cfg = JSON.parse(fs.readFileSync(file || SOURCES_FILE, 'utf8'));
    const map = {};
    (cfg.sources || []).forEach(s => { map[s.id] = s; });
    return map;
  } catch (e) { return {}; }
}

/** 本地模拟数据源签名（私钥不出本机，仅用于生成演示数据） */
function signAsSource(record, privateKeyPem) {
  return { ...record, signature: sign(oracleSignPayload(record), privateKeyPem) };
}

/**
 * 验证一条权威数据：来源已注册 → scope 匹配 → SM2 验签 → 时间戳合理性。
 * 返回 { ok, reason, digest, source }
 */
function verifyOracleRecord(record, sources, opts = {}) {
  if (!record || typeof record !== 'object') return { ok: false, reason: '数据缺失' };
  const src = sources[record.sourceId];
  if (!src) return { ok: false, reason: `数据源 ${record.sourceId} 未在联盟登记` };
  if (src.revoked) return { ok: false, reason: `数据源 ${record.sourceId} 已被吊销` };
  if (!src.scopes.includes(record.claim)) {
    return { ok: false, reason: `数据源 ${record.sourceId} 无权出具「${record.claim}」类断言` };
  }
  if (!record.signature) return { ok: false, reason: '缺少数据源 SM2 签名' };
  if (!verify(oracleSignPayload(record), record.signature, src.publicKey)) {
    return { ok: false, reason: '数据源签名验签失败：数据被篡改或伪造' };
  }
  const ts = new Date(record.ts).getTime();
  if (!Number.isFinite(ts)) return { ok: false, reason: '时间戳格式错误' };
  const maxSkewMs = opts.maxSkewMs || 365 * 86400000; // 演示环境放宽到一年，生产应缩短
  if (ts > (opts.now || Date.now()) + maxSkewMs) return { ok: false, reason: '数据时间戳超前' };
  return { ok: true, reason: '权威数据源签名有效', digest: oracleDigest(record), source: { id: src.id, name: src.name } };
}

/** 生成/复用模拟数据源密钥对，并写出联盟共享的公钥注册表（幂等） */
function provision(opts = {}) {
  fs.mkdirSync(ORACLE_DIR, { recursive: true });
  const defs = opts.definitions || [
    { id: 'CUSTOMS-DATA-CENTER', name: '海关总署数据中心（模拟）', scopes: ['CUSTOMS_DECLARATION', 'CUSTOMS_RELEASE'] },
    { id: 'CNAS-INSPECTION-LAB', name: 'CNAS 认可第三方检测实验室（模拟）', scopes: ['QUALITY_RESULT'] },
  ];
  const sources = defs.map(d => {
    const keyFile = path.join(ORACLE_DIR, `${d.id}.keys.json`);
    let keys;
    if (fs.existsSync(keyFile)) keys = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
    else { keys = { ...generateKeyPair(), id: d.id }; fs.writeFileSync(keyFile, JSON.stringify(keys, null, 2), 'utf8'); }
    return { id: d.id, name: d.name, scopes: d.scopes, algorithm: 'SM2-SM3', publicKey: keys.publicKey };
  });
  fs.writeFileSync(SOURCES_FILE, JSON.stringify({ version: 'ORACLE-REGISTRY-V1', sources }, null, 2), 'utf8');
  return { sources, dir: ORACLE_DIR };
}

function getSourceKeys(id) {
  const p = path.join(ORACLE_DIR, `${id}.keys.json`);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
}

module.exports = {
  ORACLE_DIR, SOURCES_FILE,
  oracleSignPayload, oracleDigest, loadSources, signAsSource,
  verifyOracleRecord, provision, getSourceKeys,
};
