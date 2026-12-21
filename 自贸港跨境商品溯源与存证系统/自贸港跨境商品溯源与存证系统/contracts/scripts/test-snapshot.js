/**
 * 状态快照 / 历史区块归档 / 紧凑账本重启一致性测试
 * 运行：node scripts/test-snapshot.js
 *
 * 覆盖：
 *  1. 按间隔触发快照落盘、归档分片、主账本切换为紧凑格式
 *  2. 快照 digest 可独立复算、状态哈希与区块头 stateRoot 一致
 *  3. 模拟节点重启：从归档分片 + 增量区块重建完整账本，从快照恢复状态（fastLoad）
 *     并与重启前的 height / stateRoot / state / 扩展状态 / 收据 / 历史树逐项比对
 *  4. 篡改快照 digest → 自动回退全量 replay，状态依然一致
 *  5. 归档分片可按高度惰性读回，历史状态查询在紧凑账本下仍可用
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const Blockchain = require('../src/blockchain');
const { Block, Transaction } = require('../src/models');
const { getKeyStore, hashObject } = require('../src/crypto');
const { SnapshotStore } = require('../src/snapshot');

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg); }
}

const baseDir = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
config.consensusMode = 'pbft';
config.checkpointInterval = 2;
config.snapshotInterval = 5;
config.archiveChunkSize = 4;
const validators = config.validators;
const nodeId = 'node-supplier';

const simRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-test-'));
const keysMap = {};
validators.forEach(v => { keysMap[v.id] = getKeyStore(v.id, path.join(simRoot, 'keys')); });
config.validators = config.validators.map(v => ({ ...v, publicKey: keysMap[v.id].publicKey }));

function makeChain() {
  return new Blockchain({
    nodeId, keys: keysMap[nodeId], config,
    dataDir: path.join(simRoot, 'ledger'),
    broadcast: () => {},
    historyDir: path.join(simRoot, 'history'),
  });
}

/** 直接构造并追加一个合法区块（applyBlock 会做验签 + 状态根校验） */
function addBlock(chain, pid) {
  const tx = Transaction.create({
    contract: 'traceability', method: 'registerProduct',
    params: { productId: pid, name: '快照测试商品' },
    caller: 'node-supplier', nonce: Date.now() + Math.floor(Math.random() * 1e6),
    keys: keysMap['node-supplier'],
  });
  chain.receiveTransaction(tx.toJSON());
  const index = chain.blocks.length;
  const producer = validators[index % validators.length].id;
  const candidate = chain.buildCandidateBlock(index, producer);
  const block = Block.create({ index, ...candidate.block, keys: keysMap[producer] });
  const r = chain.applyBlock(block.toJSON(), { skipRotation: true });
  if (!r.ok) throw new Error(`区块 #${index} 追加失败: ${r.error}`);
  chain.mempool.clear();
  return r.block;
}

(async () => {
  console.log('状态快照与账本剪枝测试');
  console.log(`节点=${nodeId}  快照间隔=${config.snapshotInterval}  归档分片=${config.archiveChunkSize}  检查点间隔=${config.checkpointInterval}\n`);

  // ── 1. 产生区块触发快照 ──
  console.log('[1] 快照落盘与紧凑账本');
  const chain = makeChain();
  for (let i = 1; i <= 13; i++) addBlock(chain, `SNAP-${String(i).padStart(3, '0')}`);
  assert(chain.height === 13, `已产生 13 个区块（实际 ${chain.height}）`);

  const store = new SnapshotStore({ nodeId, dataDir: path.join(simRoot, 'ledger'), archiveChunkSize: config.archiveChunkSize });
  const m = store.manifest;
  assert(m.snapshots.length >= 2, `已生成 ${m.snapshots.length} 个状态快照（≥2）`);
  assert(m.archives.length >= 2, `已生成 ${m.archives.length} 个归档分片（≥2）`);
  assert(m.prunedThrough >= 10, `剪枝水位 #${m.prunedThrough}（≥10）`);
  assert(chain.snapshotBase !== null, '运行中已切换到紧凑账本基线');

  const snap = store.latest();
  assert(store.verify(snap), '最新快照 digest 可复算且状态哈希与区块头一致');
  assert(hashObject(snap.state) === snap.stateRoot, '快照世界状态哈希 == 该高度 stateRoot');

  const ledger = JSON.parse(fs.readFileSync(chain.dataFile, 'utf8'));
  assert(!!ledger.base && Array.isArray(ledger.blocks), '主账本为紧凑格式 { base, blocks }');
  assert(ledger.blocks.every(b => b.index > ledger.base.snapshotIndex), '主账本只保留快照高度之后的增量区块');
  assert(ledger.blocks.length < chain.blocks.length, `主账本增量 ${ledger.blocks.length} 块 < 全量 ${chain.blocks.length} 块（文件已缩小）`);

  const before = {
    height: chain.height,
    latestHash: chain.latestBlock.hash,
    stateRoot: chain.latestBlock.stateRoot,
    stateHash: hashObject(chain.state),
    extDigest: chain.ext.digest(),
    receipts: Object.keys(chain.receipts).length,
    historyRoot: chain.history.historyRoot(),
    historyEntries: chain.history.entries.length,
    blocksHash: hashObject(chain.blocks),
  };

  // ── 2. 模拟重启 ──
  console.log('\n[2] 重启后从快照快速恢复');
  const restarted = makeChain();
  assert(restarted.snapshotBase !== null, '重启时命中快照基线（fastLoad）');
  assert(restarted.height === before.height, `高度一致 ${restarted.height}`);
  assert(restarted.latestBlock.hash === before.latestHash, '最新区块哈希一致');
  assert(hashObject(restarted.state) === before.stateHash, '世界状态一致');
  assert(restarted.ext.digest() === before.extDigest, '扩展状态摘要一致');
  assert(Object.keys(restarted.receipts).length === before.receipts, `交易收据数一致（${before.receipts}）`);
  assert(restarted.history.historyRoot() === before.historyRoot, '历史状态树根一致');
  assert(restarted.history.entries.length === before.historyEntries, '历史条目数一致');
  assert(hashObject(restarted.blocks) === before.blocksHash, '完整账本逐块一致（归档+增量重建）');
  assert(restarted.storageView().fastLoad === true, 'storageView 报告 fastLoad=true');

  // ── 3. 归档按需读回 + 历史状态查询 ──
  console.log('\n[3] 归档分片与历史状态查询');
  assert(store.getBlock(3) !== null && store.getBlock(3).index === 3, '归档分片可按高度读回区块 #3');
  assert(store.getBlock(before.height + 99) === null, '超出归档范围的区块返回 null');
  const st = restarted.getStateAt(3, { includeProducts: true });
  assert(st.ok && st.consistent && st.proofVerified, '紧凑账本下历史状态 #3 仍可回放且证明有效');
  assert(st.summary.productCount === 3, `历史高度 #3 商品数为 3（实际 ${st.summary.productCount}）`);

  // ── 4. 快照篡改回退 ──
  console.log('\n[4] 快照损坏回退全量回放');
  const snapFile = path.join(simRoot, 'ledger', 'snapshots', nodeId, `snapshot-${snap.index}.json`);
  const original = fs.readFileSync(snapFile, 'utf8');
  const broken = JSON.parse(original);
  broken.digest = 'deadbeef';
  fs.writeFileSync(snapFile, JSON.stringify(broken), 'utf8');
  const recovered = makeChain();
  assert(recovered.snapshotBase === null, 'digest 被篡改的快照不被采纳，回退全量格式');
  assert(hashObject(recovered.state) === before.stateHash, '回退后世界状态依然一致');
  assert(recovered.height === before.height, '回退后高度依然一致');
  fs.writeFileSync(snapFile, original, 'utf8');

  // ── 5. 继续出块不影响紧凑账本 ──
  console.log('\n[5] 紧凑账本上继续出块');
  addBlock(restarted, 'SNAP-014');
  assert(restarted.height === 14, '紧凑账本上可继续追加区块');
  const ledger2 = JSON.parse(fs.readFileSync(restarted.dataFile, 'utf8'));
  assert(ledger2.blocks.length === ledger.blocks.length + 1, '增量账本只新增 1 个区块');
  assert(hashObject(restarted.state) === restarted.latestBlock.stateRoot, '新状态根与区块头一致');

  console.log(`\n结果：${pass} 项通过，${fail} 项失败`);
  if (fail > 0) process.exitCode = 1;
  fs.rmSync(simRoot, { recursive: true, force: true });
})();
