/**
 * 完整 PBFT 视图切换测试（单进程模拟 7 个全节点）
 * 运行：node scripts/test-viewchange.js
 *
 * 覆盖：
 *  1. 正常共识两轮 + 稳定检查点证书（≥2f+1 个 SM2 签名）
 *  2. 主节点失效：VIEW-CHANGE 法定人数 → NEW-VIEW 证据包 → 全网换主 → 活性恢复
 *  3. 抗拜占庭活性攻击：伪造 NEW-VIEW / 无签名 VIEW_CHANGE 不能单方面推高视图
 *  4. prepared 证明的生成、校验与证书汇总（保证视图切换不丢已 prepared 请求）
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const Blockchain = require('../src/blockchain');
const { Transaction, Block } = require('../src/models');
const { getKeyStore } = require('../src/crypto');

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg); }
}

const baseDir = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
config.consensusMode = 'pbft';
config.viewChangeTimeoutMs = 1200;  // 与生产 blockIntervalMs 同量级；过短会因视图切换票风暴造成视图漂移
config.checkpointInterval = 2;      // 每 2 个区块生成检查点
const validators = config.validators;

const simRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-sim-'));
const keysMap = {};
validators.forEach(v => { keysMap[v.id] = getKeyStore(v.id, path.join(simRoot, 'keys')); });
const simConfig = JSON.parse(JSON.stringify(config));
simConfig.validators = simConfig.validators.map(v => ({ ...v, publicKey: keysMap[v.id].publicKey }));

const offline = new Set();
const instances = {};
validators.forEach(v => {
  instances[v.id] = new Blockchain({
    nodeId: v.id,
    keys: keysMap[v.id],
    config: simConfig,
    dataDir: path.join(simRoot, 'ledger', v.id),
    broadcast: (api, payload) => {
      if (api !== '/p2p/pbft') return;
      Object.entries(instances).forEach(([id, inst]) => {
        if (id !== v.id && !offline.has(id)) setImmediate(() => inst.receivePbftMessage(payload));
      });
    },
  });
});

const any = () => instances['node-supplier'];
const online = () => Object.entries(instances).filter(([id]) => !offline.has(id));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 模拟 node.js 的共识循环：每 10ms 驱动一次出块与超时检测
let running = true;
function consensusLoop() {
  if (!running) return;
  online().forEach(([, inst]) => {
    try { inst.maybeStartPbft(); inst.maybeViewChange(Date.now()); }
    catch (e) { console.error('共识循环异常:', e.message); }
  });
  setTimeout(consensusLoop, 10);
}
consensusLoop();

async function waitFor(fn, label, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await sleep(10);
  }
  console.log('  ! 等待超时: ' + label);
  return false;
}

function submitTx(pid) {
  const tx = Transaction.create({
    contract: 'traceability',
    method: 'registerProduct',
    params: { productId: pid, name: '视图切换测试商品' },
    caller: 'node-supplier',
    nonce: Date.now() + Math.floor(Math.random() * 1e6),
    keys: keysMap['node-supplier'],
  });
  online().forEach(([, inst]) => inst.receiveTransaction(tx.toJSON()));
  return tx.hash();
}

(async () => {
  console.log('完整 PBFT 视图切换测试');
  console.log(`节点=${validators.length} f=${any().f} quorum=${any().quorum} 检查点间隔=${any().checkpointInterval}\n`);

  // ── 1. 正常共识 + 稳定检查点 ──
  console.log('[1] 正常共识与稳定检查点');
  submitTx('VC-001');
  await waitFor(() => online().every(([, i]) => i.height === 1), '区块 #1');
  assert(online().every(([, i]) => i.height === 1), '区块 #1 全节点提交');

  submitTx('VC-002');
  await waitFor(() => online().every(([, i]) => i.height === 2), '区块 #2');
  assert(online().every(([, i]) => i.height === 2), '区块 #2 全节点提交');

  await waitFor(() => online().every(([, i]) => i.stableCheckpoint.index === 2
    && i.stableCheckpoint.proof.length >= any().quorum), '稳定检查点 #2');
  assert(any().stableCheckpoint.index === 2, '检查点 #2 达到稳定');
  assert(any().stableCheckpoint.proof.length >= any().quorum, '稳定检查点证书含 ≥quorum 个 SM2 签名');
  // 不写死具体视图编号：主节点也会广播自己的 PREPARE 票，共识时序变化可能多推一轮视图。
  // 这里验证不变量：视图随高度推进，且主节点始终由 view % N 决定。
  assert(any().view >= 3 && any().primary === validators[any().view % validators.length].id,
    `视图随高度推进且主节点一致 view=${any().view} primary=${any().primary}`);

  // ── 2. 主节点失效 → 完整视图切换 ──
  console.log('\n[2] 主节点失效与视图切换');
  const oldView = any().view;
  offline.add('node-regulator'); // 当前主节点掉线
  submitTx('VC-003');

  // 视图切换在毫秒级完成，因此验证最终状态与证据包，而非瞬时中间态
  await waitFor(() => online().every(([, i]) => i.viewState.newViewCert && i.view > oldView), 'NEW-VIEW 采纳');
  assert(online().every(([, i]) => i.viewState.rounds >= 1), '在线节点超时后确实触发过视图切换');
  assert(online().every(([, i]) => i.view === any().view), 'VIEW-CHANGE 收敛，全网视图一致');
  const cert = any().viewState.newViewCert;
  assert(cert.view >= 1 && cert.view >= oldView && cert.view <= any().view,
    `NEW-VIEW 证据包对应已发生的视图（cert=${cert.view}, oldView=${oldView}, 当前=${any().view}）`);
  assert(cert.votes >= any().quorum, 'NEW-VIEW 证据包含 ≥quorum 个合法 VIEW-CHANGE 票');
  assert(cert.producer === validators[cert.view % validators.length].id,
    `证据包签发者确为该视图主节点（view=${cert.view}, producer=${cert.producer}）`);
  assert(cert.checkpoint >= 0 && cert.checkpoint <= any().stableCheckpoint.index,
    `NEW-VIEW 携带合法检查点水位 #${cert.checkpoint}（稳定水位 #${any().stableCheckpoint.index}）`);
  assert(any().validateCheckpointCert(any().stableCheckpoint), '稳定检查点证书可独立复验');

  await waitFor(() => online().every(([, i]) => i.height === 3), '新视图出块 #3');
  assert(online().every(([, i]) => i.height === 3), '新主节点出块 #3，活性恢复');
  const roots = online().map(([, i]) => i.latestBlock.stateRoot);
  assert(roots.every(r => r === roots[0]), '视图切换后各节点状态根一致');

  // ── 3. 抗拜占庭活性攻击 ──
  console.log('\n[3] 证据包伪造攻击');
  const viewBefore = any().view;
  const fakeNewView = {
    kind: 'NEW_VIEW', view: viewBefore + 9, producer: 'node-buyer', signature: 'deadbeef',
    viewChangeCert: [], checkpoint: any().stableCheckpoint, prepared: [],
  };
  const rejected = online().map(([, i]) => i.onNewView(fakeNewView));
  assert(rejected.every(r => !r.ok), '证书不足且签名无效的 NEW-VIEW 被全部拒绝');
  assert(online().every(([, i]) => i.view === viewBefore), '无效证据包无法推高视图');

  const fakeVc = {
    kind: 'VIEW_CHANGE', newView: viewBefore + 5, voter: 'node-buyer', signature: 'deadbeef',
    checkpoint: any().stableCheckpoint, prepared: [],
  };
  const vcRejected = online().map(([, i]) => i.onViewChange(fakeVc));
  assert(vcRejected.every(r => !r.ok), '无 SM2 签名的 VIEW_CHANGE 被拒绝');
  assert(online().every(([, i]) => i.view === viewBefore), '单节点无法单方面推进视图');

  // ── 4. prepared 证明（不丢已达成法定人数的请求）──
  console.log('\n[4] prepared 证明与证书汇总');
  const inst = any();
  const view = inst.view;
  const index = inst.blocks.length;
  const cand = inst.buildCandidateBlock(index, inst.primary);
  const block = Block.create({ index, ...cand.block, keys: keysMap[inst.primary] });
  const bh = block.hash();
  const pp = {
    view, index, blockHash: bh, producer: inst.primary,
    signature: instances[inst.primary].signVote('PRE_PREPARE', view, index, bh),
  };
  const prepareVotes = validators.slice(0, inst.quorum).map(v => ({
    voter: v.id, signature: instances[v.id].signVote('PREPARE', view, index, bh),
  }));
  const proof = { view, index, blockHash: bh, prePrepare: pp, prepares: prepareVotes };
  assert(inst.validatePreparedProof(proof), '合法 prepared 证明通过校验（pre-prepare + quorum prepare 票）');
  const tampered = { ...proof, prepares: [...prepareVotes.slice(0, -1), { voter: 'node-buyer', signature: 'deadbeef' }] };
  assert(!inst.validatePreparedProof(tampered), '篡改 prepare 票的证明被拒绝');
  const merged = inst.mergePreparedProofs([{ checkpoint: inst.stableCheckpoint, prepared: [proof] }]);
  assert(merged.length === 1 && merged[0].index === index, 'NEW-VIEW 证书正确汇总待重放的 prepared 请求');
  assert(Blockchain.preparedDigest([proof]) === Blockchain.preparedDigest(merged), '证据摘要绑定 prepared 集合，可防增删');

  // 收尾
  running = false;
  console.log(`\n结果：${pass} 项通过，${fail} 项失败`);
  if (fail > 0) process.exitCode = 1;
  fs.rmSync(simRoot, { recursive: true, force: true });
})();
