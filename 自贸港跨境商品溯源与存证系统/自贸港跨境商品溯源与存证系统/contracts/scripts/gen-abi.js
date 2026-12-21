/**
 * 从链上合约源码生成合约 ABI 描述（机器可读，零外部依赖）
 *
 * 运行：node scripts/gen-abi.js
 * 产物：contracts/abi/traceability.abi.json
 *
 * 数据来源：直接 require('../src/contract') 读取 PERMISSIONS / TRANSITIONS / EVENT_META /
 * EXTENSION_METHODS，保证 ABI 与链上状态机不漂移；入参 schema 由下方 PARAMS 补充。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const c = require('../src/contract');

const baseDir = path.resolve(__dirname, '..');
const OUT = path.join(baseDir, 'abi', 'traceability.abi.json');

/** 各方法的主要入参（用于生成 params 描述；链上以 tx.params 为准） */
const PARAMS = {
  registerProduct: ['productId', 'name', 'hsCode', 'origin', 'quantity', 'unit', 'manufacturer', 'batchNo', 'description'],
  addQualityReport: ['productId', 'reportNo', 'result', 'inspector'],
  exportReady: ['productId', 'note'],
  exportManifest: ['productId', 'manifestNo'],
  warehouseInbound: ['productId', 'warehouse', 'location'],
  warehouseStorage: ['productId', 'temperature', 'humidity'],
  warehouseOutbound: ['productId', 'note'],
  logisticsPickup: ['productId', 'vehicle', 'driver'],
  lineHaulTransit: ['productId', 'from', 'to'],
  logisticsTransit: ['productId', 'location'],
  bondedTransfer: ['productId', 'bondedArea'],
  logisticsArrival: ['productId', 'port'],
  customsDeclare: ['productId', 'declarationNo'],
  customsInspect: ['productId', 'result'],
  customsRelease: ['productId', 'releaseNo'],
  logisticsDeliver: ['productId', 'receiver'],
  buyerAccept: ['productId', 'conclusion', 'reason'],
  resolveException: ['productId', 'disposal', 'note'],
  buyerSettle: ['productId', 'amount'],
  regulatorAudit: ['productId', 'note'],
  sensitiveDeposit: ['productId', 'docType', 'cipherRef'],
  iotTelemetry: ['productId', 'data{deviceId,ts,metric,value,unit,signature}'],
  autoSettle: ['productId'],
};

const methods = Object.keys(c.TRANSITIONS).map(name => {
  const t = c.TRANSITIONS[name] || {};
  return {
    name,
    label: (c.EVENT_META || {})[name] || name,
    roles: c.PERMISSIONS[name] || [],
    from: t.from === '*' ? 'ANY' : (t.from || []),
    to: t.to === null ? null : t.to,
    params: PARAMS[name] || [],
    mode: t.to === null ? 'evidence-only（只存证不改状态）' : 'state-transition（状态迁移）',
  };
});

const abi = {
  abiVersion: '1.0',
  contract: 'traceability',
  engine: 'JS 确定性状态机（自研联盟链，零外部依赖）',
  // 用源文件内容摘要代替生成时间：同一份合约源码必然生成同一份 ABI，避免无意义 diff
  sourceDigest: 'sm3:' + crypto.createHash('sm3').update(fs.readFileSync(path.join(baseDir, 'src', 'contract.js'))).digest('hex').slice(0, 16),
  source: 'contracts/src/contract.js（PERMISSIONS / TRANSITIONS / EVENT_META / EXTENSION_METHODS）',
  crypto: {
    signature: 'SM2（交易签名、出块者签名、设备签名、CA 多签）',
    digest: 'SM3（区块哈希、状态根、Merkle 根）',
    canonicalization: 'crypto.canonical（稳定序列化，所有节点一致）',
  },
  consensus: {
    default: 'pbft',
    plugins: ['poa', 'pbft', 'async'],
    quorum: '2f+1（f=⌊(N−1)/3⌋，N=7 → f=2，quorum=5）',
  },
  roleLabels: c.ROLE_LABELS,
  statusLabels: c.STATUS_LABELS,
  extensionMethods: c.EXTENSION_METHODS instanceof Set ? [...c.EXTENSION_METHODS] : Object.keys(c.EXTENSION_METHODS || {}),
  methodCount: methods.length,
  methods,
  note: 'ABI 为链上状态机的机器可读描述；调用统一经 /api/chain/transaction 提交，由业务角色对应节点 SM2 签名后进入 PBFT 共识。',
};

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(abi, null, 2), 'utf8');
console.log(`合约 ABI 已生成：${OUT}`);
console.log(`  方法 ${methods.length} 个；角色 ${Object.keys(c.ROLE_LABELS || {}).length} 类；扩展方法 ${abi.extensionMethods.length} 个`);
