/**
 * SM4 链下加密存储单元测试（不依赖后端服务，使用临时数据目录）
 * 运行：node scripts/test-sm4.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm4-offchain-'));
process.env.OFFCHAIN_DATA_DIR = tmp;
process.env.OFFCHAIN_SM4_KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

const svc = require('../src/services/offchain.service');

let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error('断言失败：' + msg);
  console.log('  ✓ ' + msg);
  passed++;
}

console.log('SM4 链下加密存储测试');

const sensitive = {
  contractNo: 'HT-2026-晶圆-0891',
  unitPrice: 128000,
  currency: 'CNY',
  tradeTerms: 'CIF 洋浦港',
  buyerContact: '采购部 张经理 138****6621',
};
const { offchainId, dataHash } = svc.deposit({
  productId: 'FTZ-2026-9001',
  category: '采购合同',
  sensitive,
  summary: { currency: 'CNY', amountRange: '10万-15万' },
});

// 1) 落盘文件不含任何明文敏感字段
const raw = fs.readFileSync(path.join(tmp, 'offchain.json'), 'utf8');
assert(!raw.includes('HT-2026-晶圆-0891'), '明文合同号未落盘');
assert(!raw.includes('CIF 洋浦港'), '明文贸易条款未落盘');
assert(!raw.includes('138****6621'), '明文联系人未落盘');
assert(/"alg":"SM4-CBC"/.test(raw.replace(/\s/g, '')), '记录标记为 SM4-CBC 加密');
assert(svc.auditPlaintext().length === 0, '自检未发现明文敏感记录');

// 2) 密文载荷结构正确
const stored = JSON.parse(raw).records[offchainId];
assert(stored.payload && /^[0-9a-f]+$/.test(stored.payload.ciphertext), '密文为 hex 字符串');
assert(/^[0-9a-f]{32}$/.test(stored.payload.iv), 'IV 为 16 字节随机值');

// 3) get() 解密后原文完整还原
const rec = svc.get(offchainId);
assert(rec.encrypted === true, 'get() 标记为已加密记录');
assert(rec.sensitive.contractNo === sensitive.contractNo && rec.sensitive.unitPrice === sensitive.unitPrice,
  'get() 解密后原文与存入一致');

// 4) 哈希链：解密原文重算 SM3 与落盘 dataHash 一致
assert(svc.recomputeHash(offchainId) === dataHash, '解密原文重算 SM3 与链上哈希一致');

// 5) 密钥错误时解密失败（篡改密钥场景）
const goodKey = process.env.OFFCHAIN_SM4_KEY;
process.env.OFFCHAIN_SM4_KEY = '00000000000000000000000000000000';
let threw = false;
try { svc.get(offchainId); } catch (e) { threw = true; }
process.env.OFFCHAIN_SM4_KEY = goodKey;
assert(threw, '错误密钥无法解密（密钥隔离有效）');

// 6) list() 脱敏：不返回原文也不返回密文
const item = svc.list()[0];
assert(item.sensitive === undefined && item.payload === undefined && item.encrypted === true,
  'list() 返回脱敏且带加密标记');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n全部通过：${passed} 项断言。`);
