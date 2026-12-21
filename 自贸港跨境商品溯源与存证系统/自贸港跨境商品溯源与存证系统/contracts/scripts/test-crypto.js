/**
 * 国密密码学单元测试：SM3 已知向量、SM2 签名/验签、篡改检测、算法一致性。
 * 运行：node scripts/test-crypto.js
 */
const crypto = require('../src/crypto');
const { Transaction, Block } = require('../src/models');
const assert = require('assert');

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

console.log('国密密码学单元测试');

ok('SM3 已知向量 ("abc")', () => {
  assert.strictEqual(
    crypto.sm3('abc'),
    '66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0'
  );
});

ok('SM3 摘要为 32 字节(64 hex)', () => {
  assert.strictEqual(crypto.sm3('anything').length, 64);
});

const keys = crypto.generateKeyPair();
ok('SM2 密钥对生成并标记算法', () => {
  assert.strictEqual(keys.algorithm, 'SM2-SM3');
  assert.ok(keys.publicKey.includes('BEGIN PUBLIC KEY'));
  assert.ok(keys.privateKey.includes('PRIVATE KEY'));
});

const payload = { productId: 'FTZ-TEST', name: '智利车厘子', amount: 12800, settled: true };
const sig = crypto.sign(payload, keys.privateKey);
ok('SM2 签名 + 验签通过', () => {
  assert.ok(crypto.verify(payload, sig, keys.publicKey));
});

ok('篡改字段后验签失败', () => {
  const tampered = { ...payload, amount: 1 };
  assert.strictEqual(crypto.verify(tampered, sig, keys.publicKey), false);
});

ok('签名无法被伪造(空签名/ corrupt)', () => {
  assert.strictEqual(crypto.verify(payload, 'deadbeef', keys.publicKey), false);
});

ok('canonical 序列化顺序无关', () => {
  assert.strictEqual(crypto.hashObject({ b: 2, a: 1 }), crypto.hashObject({ a: 1, b: 2 }));
});

ok('Merkle 根可确定性复现', () => {
  const hs = [crypto.sm3('a'), crypto.sm3('b'), crypto.sm3('c')];
  assert.strictEqual(crypto.merkleRoot(hs), crypto.merkleRoot(hs));
  assert.notStrictEqual(crypto.merkleRoot(hs), crypto.merkleRoot([crypto.sm3('x')]));
});

ok('sha256 别名实际调用 SM3', () => {
  assert.strictEqual(crypto.sha256('x'), crypto.sm3('x'));
});

ok('交易数据结构使用国密签名可验签', () => {
  const tx = Transaction.create({
    contract: 'traceability',
    method: 'registerProduct',
    params: { productId: 'FTZ-TEST' },
    caller: 'node-supplier',
    nonce: 1,
    keys,
  });
  assert.ok(tx.isValid());
  const json = tx.toJSON();
  assert.strictEqual(Transaction.fromJSON(json).isValid(), true);
  json.params.productId = 'TAMPERED';
  assert.strictEqual(Transaction.fromJSON(json).isValid(), false);
});

console.log(`\n全部通过：${passed} 项断言。`);
