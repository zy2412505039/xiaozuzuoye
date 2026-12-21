/**
 * PBFT 共识性能压测（单进程模拟 7 个全节点，HTTP 广播用异步回调模拟）
 * 分批投递交易驱动多轮共识，统计 TPS 与确认延迟分布。
 *
 * 运行：node scripts/bench.js [交易总数=40] [每块交易数=5]
 * 说明：这是"纯共识处理"基准——由脚本主动驱动出块，不含真实网络 1500ms 出块间隔等待。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const Blockchain = require('../src/blockchain');
const { Transaction } = require('../src/models');
const { getKeyStore } = require('../src/crypto');

const TOTAL_TX = Math.max(1, Number(process.argv[2]) || 40);
const BATCH_SIZE = Math.max(1, Number(process.argv[3]) || 5);

const baseDir = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
config.consensusMode = 'pbft';
config.viewChangeTimeoutMs = 60000; // 禁用视图切换，专注吞吐测量
const validators = config.validators;

const simRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-pbft-'));
const keysMap = {};
validators.forEach(v => { keysMap[v.id] = getKeyStore(v.id, path.join(simRoot, 'keys')); });
const simConfig = JSON.parse(JSON.stringify(config));
simConfig.validators = simConfig.validators.map(v => ({ ...v, publicKey: keysMap[v.id].publicKey }));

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
        if (id !== v.id) setImmediate(() => inst.receivePbftMessage(payload));
      });
    },
  });
});

const any = () => Object.values(instances)[0];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitHeight(target, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (Object.values(instances).every(inst => inst.height >= target)) return true;
    await sleep(3);
  }
  return false;
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.floor((s.length - 1) * p));
  return s[idx];
}

(async () => {
  console.log('PBFT 共识性能压测');
  console.log(`参数：节点=${validators.length}，f=${any().f}，quorum=${any().quorum}，交易总数=${TOTAL_TX}，每块交易=${BATCH_SIZE}\n`);

  const submitTime = new Map();   // txHash -> 提交时刻(ms)
  const latencies = [];           // 确认延迟(ms)
  const blockSizes = [];
  let seq = 0;
  let submitted = 0;
  const consensusStart = Date.now();

  while (submitted < TOTAL_TX) {
    const currentBatch = Math.min(BATCH_SIZE, TOTAL_TX - submitted);
    const batchTxs = [];
    for (let i = 0; i < currentBatch; i++) {
      seq++;
      const tx = Transaction.create({
        contract: 'traceability',
        method: 'registerProduct',
        params: { productId: `BENCH-${String(seq).padStart(5, '0')}`, name: `压测商品 ${seq}` },
        caller: 'node-supplier',
        nonce: Date.now() + seq,
        keys: keysMap['node-supplier'],
      });
      batchTxs.push(tx);
      submitTime.set(tx.hash(), Date.now());
    }
    // 投递到所有节点交易池
    batchTxs.forEach(tx => Object.values(instances).forEach(inst => inst.receiveTransaction(tx.toJSON())));
    submitted += currentBatch;

    // 当前视图主节点发起 pre-prepare，驱动一轮共识
    const primaryId = any().primary;
    const before = any().height;
    instances[primaryId].maybeStartPbft();
    const ok = await waitHeight(before + 1);
    if (!ok) {
      console.error(`✗ 第 ${submitted} 笔后共识未收敛（目标高度 ${before + 1}）`);
      process.exitCode = 1;
      break;
    }

    // 统计本块交易的确认延迟
    const newBlock = any().blocks[before + 1];
    blockSizes.push(newBlock.transactions.length);
    const commitTime = Date.now();
    newBlock.transactions.forEach(t => {
      const st = submitTime.get(t.hash);
      if (st !== undefined) latencies.push(commitTime - st);
    });
  }

  const consensusMs = Date.now() - consensusStart;
  const heights = Object.entries(instances).map(([id, inst]) => `${id.replace('node-', '')}:${inst.height}`);
  const roots = Object.values(instances).map(inst => inst.latestBlock.stateRoot);
  const consistent = roots.every(r => r === roots[0]);
  const allCommitted = Object.values(instances).every(inst => inst.height === blockSizes.length);

  console.log('──────────────────── 压测结果 ────────────────────');
  console.log(`提交交易总数　　: ${submitted}`);
  console.log(`共识区块数　　　: ${blockSizes.length}`);
  console.log(`共识总耗时　　　: ${consensusMs} ms`);
  console.log(`吞吐量 (TPS)　　: ${(submitted / (consensusMs / 1000)).toFixed(1)} tx/s`);
  console.log(`平均每块交易　　: ${(blockSizes.reduce((a, b) => a + b, 0) / blockSizes.length).toFixed(1)}`);
  console.log(`确认延迟 最小　　: ${Math.min(...latencies)} ms`);
  console.log(`确认延迟 平均　　: ${(latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(1)} ms`);
  console.log(`确认延迟 P50　　: ${percentile(latencies, 0.5)} ms`);
  console.log(`确认延迟 P95　　: ${percentile(latencies, 0.95)} ms`);
  console.log(`确认延迟 最大　　: ${Math.max(...latencies)} ms`);
  console.log(`各节点高度　　　: ${heights.join(' ')}`);
  console.log(`视图切换次数　　: ${any().pbft.timeouts}`);

  if (allCommitted && consistent && latencies.length === submitted) {
    console.log('\n✓ 压测通过：全部交易上链，7 节点高度与状态根一致');
  } else {
    console.log(`\n✗ 压测异常：allCommitted=${allCommitted} consistent=${consistent} 统计数=${latencies.length}/${submitted}`);
    process.exitCode = 1;
  }

  fs.rmSync(simRoot, { recursive: true, force: true });
})();
