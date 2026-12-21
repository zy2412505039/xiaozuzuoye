/**
 * PBFT 三阶段共识单元测试（单进程模拟 7 个全节点，HTTP 广播用异步回调模拟）。
 * 运行：node scripts/test-pbft.js
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const Blockchain = require('../src/blockchain');
const { Transaction } = require('../src/models');
const { getKeyStore } = require('../src/crypto');

const baseDir = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
config.consensusMode = 'pbft';
config.viewChangeTimeoutMs = 60000; // 测试中禁用视图切换，专注三阶段收敛
const validators = config.validators;

const simRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pbft-sim-'));
const instances = {};
const keysMap = {};
validators.forEach(v => { keysMap[v.id] = getKeyStore(v.id, path.join(simRoot, 'keys')); });
// 用模拟密钥的公钥覆盖 config，保证验签公钥与签名私钥配套
const simConfig = JSON.parse(JSON.stringify(config));
simConfig.validators = simConfig.validators.map(v => ({ ...v, publicKey: keysMap[v.id].publicKey }));

validators.forEach(v => {
  instances[v.id] = new Blockchain({
    nodeId: v.id,
    keys: keysMap[v.id],
    config: simConfig,
    dataDir: path.join(simRoot, 'ledger', v.id),
    broadcast: (api, payload) => {
      if (api !== '/p2p/pbft') return;
      Object.entries(instances).forEach(([id, inst]) => {
        if (id !== v.id) setImmediate(() => inst.receivePbftMessage(payload));
      });
    },
  });
});

// 构造一笔由供应商签名的交易，投递到所有节点交易池
const tx = Transaction.create({
  contract: 'traceability',
  method: 'registerProduct',
  params: { productId: 'PBFT-SIM-001', name: '模拟测试商品', origin: '智利', quantity: '100', unit: 'kg' },
  caller: 'node-supplier',
  nonce: Date.now(),
  keys: keysMap['node-supplier'],
});
Object.values(instances).forEach(inst => inst.receiveTransaction(tx.toJSON()));

const primaryId = instances['node-supplier'].primary;
console.log(`视图=${instances['node-supplier'].view}, 主节点=${primaryId}, f=${instances['node-supplier'].f}, quorum=${instances['node-supplier'].quorum}`);
instances[primaryId].maybeStartPbft();

setTimeout(() => {
  const heights = Object.entries(instances).map(([id, inst]) => `${id.replace('node-', '')}:${inst.height}`);
  console.log('各节点高度:', heights.join(' '));
  const roots = Object.values(instances).map(inst => inst.latestBlock.stateRoot);
  const consistent = roots.every(r => r === roots[0]);
  const committed = Object.values(instances).every(inst => inst.height === 1);
  if (committed && consistent) {
    console.log('✓ PBFT 三阶段共识达成：7 节点全部提交区块 #1 且状态根一致');
  } else {
    console.log('✗ 共识未收敛：committed=' + committed + ', consistent=' + consistent);
    console.log('  各节点 PBFT 阶段:', Object.entries(instances).map(([id, inst]) => `${id.replace('node-','')}:${inst.pbft.phase}/p${inst.pbft.prepares.size}/c${inst.pbft.commits.size}`).join(' '));
    process.exitCode = 1;
  }
  fs.rmSync(simRoot, { recursive: true, force: true });
}, 1500);
