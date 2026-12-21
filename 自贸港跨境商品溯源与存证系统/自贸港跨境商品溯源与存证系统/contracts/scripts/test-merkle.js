/**
 * Merkle 存在性证明单元测试
 * 覆盖：proof 生成/校验、篡改检出、奇数叶子复制、区块级 getTransactionProof。
 * 运行：node scripts/test-merkle.js
 */
const { sm3, merkleRoot, merkleProof, verifyMerkleProof } = require('../src/crypto');
const Blockchain = require('../src/blockchain');
const { Transaction } = require('../src/models');
const { getKeyStore } = require('../src/crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error('断言失败：' + msg);
  console.log('  ✓ ' + msg);
  passed++;
}

console.log('Merkle 存在性证明测试');

// 1) 基础：偶数个叶子
const leaves = ['a', 'b', 'c', 'd'].map(sm3);
const root = merkleRoot(leaves);
for (let i = 0; i < leaves.length; i++) {
  const p = merkleProof(leaves, leaves[i]);
  assert(verifyMerkleProof(p.leaf, p.proof, root), `叶子 ${i} 的 proof 重算出正确根`);
}
// 2) 奇数个叶子（复制最后一个）
const odd = ['a', 'b', 'c'].map(sm3);
const oddRoot = merkleRoot(odd);
const pOdd = merkleProof(odd, odd[2]);
assert(verifyMerkleProof(pOdd.leaf, pOdd.proof, oddRoot), '奇数叶子（复制）场景 proof 校验通过');
// 3) 篡改叶子后校验失败
const tampered = sm3('tampered');
assert(!verifyMerkleProof(tampered, merkleProof(leaves, leaves[0]).proof, root), '篡改叶子后校验失败');
// 4) 篡改 proof 路径失败
const badProof = merkleProof(leaves, leaves[0]).proof.map((s, i) => i === 0 ? { ...s, hash: sm3('bad') } : s);
assert(!verifyMerkleProof(leaves[0], badProof, root), '篡改 proof 兄弟哈希后校验失败');
// 5) 单叶子树
const single = [sm3('only')];
assert(verifyMerkleProof(single[0], merkleProof(single, single[0]).proof, merkleRoot(single)), '单叶子树 proof 校验通过');

// 6) 区块级：真实交易打包后生成证明
const baseDir = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
config.consensusMode = 'poa';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'merkle-chain-'));
// PoA 下 index=1 的预期出块者是 node-logistics（validators[1]），用它建链并出块；
// 交易则由 supplier 密钥签名（registerProduct 仅 supplier 可调用），两把密钥各自独立。
const allKeys = {};
config.validators.forEach(v => { allKeys[v.id] = getKeyStore(v.id, path.join(tmp, 'keys')); });
// 用模拟密钥公钥覆盖 config，保证验签公钥与签名私钥配套
config.validators = config.validators.map(v => ({ ...v, publicKey: allKeys[v.id].publicKey }));
const producerId = config.validators[1 % config.validators.length].id;
const producerKeys = allKeys[producerId];
const supplierKeys = allKeys['node-supplier'];
const chain = new Blockchain({ nodeId: producerId, keys: producerKeys, config, dataDir: path.join(tmp, 'ledger') });
const tx = Transaction.create({
  contract: 'traceability', method: 'registerProduct',
  params: { productId: 'MERKLE-001', name: '证明测试商品' },
  caller: 'node-supplier', nonce: Date.now(), keys: supplierKeys,
});
chain.receiveTransaction(tx.toJSON());
// 再加 3 笔交易，构造多叶子区块，proof 路径才非空
['MERKLE-002', 'MERKLE-003', 'MERKLE-004'].forEach((pid, i) => {
  const t = Transaction.create({
    contract: 'traceability', method: 'registerProduct',
    params: { productId: pid, name: '商品' + i },
    caller: 'node-supplier', nonce: Date.now() + i + 1, keys: supplierKeys,
  });
  chain.receiveTransaction(t.toJSON());
});
chain.maybeProduceBlock();
const proof = chain.getTransactionProof(tx.hash());
assert(proof.ok === true && proof.verified === true, '区块内交易 proof 校验通过');
assert(proof.blockIndex === 1 && proof.blockHash && proof.blockHeader.merkle === proof.merkleRoot,
  '证明含区块头锚定信息（高度/区块哈希/Merkle根）');
assert(proof.proof.length >= 1, 'proof 路径非空');
const missing = chain.getTransactionProof(sm3('not-exist'));
assert(missing.ok === false, '不存在的交易返回失败');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n全部通过：${passed} 项断言。`);
