/**
 * 共识插件化回归：验证 poa / pbft / async 三种模式均可切换、可出块、7 节点账本一致
 *
 * 运行：node scripts/test-consensus-modes.js
 * 说明：临时目录单进程模拟 7 个全节点，不读写真实账本；每模式 12 笔交易、3 批。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const Blockchain = require('../src/blockchain');
const consensus = require('../src/consensus');
const { Transaction } = require('../src/models');
const { getKeyStore } = require('../src/crypto');

const baseDir = path.resolve(__dirname, '..');
const baseConfig = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
const validators = baseConfig.validators;
const TOTAL_TX = 12;
const BATCH = 4;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function runMode(mode) {
  const config = JSON.parse(JSON.stringify(baseConfig));
  config.consensusMode = mode;
  config.viewChangeTimeoutMs = 60000;
  const simRoot = fs.mkdtempSync(path.join(os.tmpdir(), `cm-${mode}-`));
  const keysMap = {};
  validators.forEach(v => { keysMap[v.id] = getKeyStore(v.id, path.join(simRoot, 'keys')); });
  config.validators = config.validators.map(v => ({ ...v, publicKey: keysMap[v.id].publicKey }));

  const instances = {};
  validators.forEach(v => {
    instances[v.id] = new Blockchain({
      nodeId: v.id, keys: keysMap[v.id], config,
      dataDir: path.join(simRoot, 'ledger', v.id),
      broadcast: (api, payload) => {
        const handler = api === '/p2p/pbft' ? 'receivePbftMessage' : api === '/p2p/block' ? 'applyBlock' : null;
        if (!handler) return;
        Object.entries(instances).forEach(([id, inst]) => {
          if (id !== v.id) setImmediate(() => { try { inst[handler](payload); } catch (e) { /* 非法消息被拒绝 */ } });
        });
      },
    });
  });
  const all = () => Object.values(instances);
  const any = () => all()[0];

  let running = true;
  function loop() {
    if (!running) return;
    all().forEach(inst => { try { consensus.tick(inst, Date.now()); } catch (e) { /* 记录但不中断 */ } });
    setTimeout(loop, 5);
  }
  loop();

  let submitted = 0, seq = 0, converged = true;
  const start = Date.now();
  while (submitted < TOTAL_TX) {
    const count = Math.min(BATCH, TOTAL_TX - submitted);
    const txs = [];
    for (let i = 0; i < count; i++) {
      seq++;
      const tx = Transaction.create({
        contract: 'traceability', method: 'registerProduct',
        params: { productId: `CM-${mode}-${String(seq).padStart(4, '0')}`, name: `插件测试 ${seq}` },
        caller: 'node-supplier', nonce: Date.now() + seq, keys: keysMap['node-supplier'],
      });
      txs.push(tx);
    }
    txs.forEach(tx => all().forEach(inst => inst.receiveTransaction(tx.toJSON())));
    submitted += count;
    const before = any().height;
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      if (all().every(inst => inst.height > before)) break;
      // async 模式额外模拟「异步对账」：落后节点从最长链同步
      if (mode === 'async') {
        const longest = all().reduce((a, b) => (b.height > a.height ? b : a));
        all().forEach(inst => { if (inst.height < longest.height) inst.syncFrom(longest.blocks); });
      }
      await sleep(6);
    }
    if (!all().every(inst => inst.height > before)) { converged = false; break; }
  }

  const heights = all().map(i => i.height);
  const roots = all().map(i => i.latestBlock.stateRoot);
  const result = {
    mode, plugin: consensus.describe(mode),
    converged, submitted,
    height: Math.max(...heights),
    heightsConsistent: heights.every(h => h === heights[0]),
    stateRootConsistent: roots.every(r => r === roots[0]),
    viewRounds: Math.max(...all().map(i => i.viewState.rounds)),
    elapsedMs: Date.now() - start,
    tps: +(submitted / ((Date.now() - start) / 1000)).toFixed(1),
  };
  running = false;
  await sleep(20);
  fs.rmSync(simRoot, { recursive: true, force: true });
  return result;
}

(async () => {
  console.log('共识插件化回归：poa / pbft / async');
  console.log(`节点=${validators.length}  f=${Math.floor((validators.length - 1) / 3)}  quorum=${2 * Math.floor((validators.length - 1) / 3) + 1}  每模式 ${TOTAL_TX} 笔交易\n`);
  const results = [];
  for (const mode of Object.keys(consensus.MODES)) {
    const r = await runMode(mode);
    results.push(r);
    const ok = r.converged && r.heightsConsistent && r.stateRootConsistent;
    console.log(`[${mode}] ${ok ? '✓ 通过' : '✗ 失败'}  ${r.plugin.label}`);
    console.log(`  上链 ${r.submitted}/${TOTAL_TX}  高度 ${r.height}  TPS ${r.tps}  耗时 ${r.elapsedMs}ms  视图切换轮次 ${r.viewRounds}`);
    console.log(`  7 节点高度一致=${r.heightsConsistent}  状态根一致=${r.stateRootConsistent}  确认语义=${r.plugin.finality}`);
  }
  const ok = results.every(r => r.converged && r.heightsConsistent && r.stateRootConsistent);
  const report = {
    generatedAt: new Date().toISOString(),
    modes: Object.keys(consensus.MODES),
    allPassed: ok,
    results,
  };
  const out = path.join(baseDir, 'data', 'consensus-modes-report.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n结论：${ok ? '✓ 三种共识插件均可切换且账本一致' : '✗ 存在失败模式'}；报告 ${out}`);
  if (!ok) process.exitCode = 1;
})();
