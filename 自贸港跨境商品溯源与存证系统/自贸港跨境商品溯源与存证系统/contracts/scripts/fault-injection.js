/**
 * PBFT 共识故障注入压测（单进程模拟 7 个全节点，可控网络层）
 *
 * 运行：node scripts/fault-injection.js [场景] [--json]
 *   场景：baseline | offline1 | offline2 | offline3 | byzantine | latency | reorder | mixed
 *         | partition | partitionMajority | primarySilent | all
 *   默认 all（依次跑全部场景并给出容错结论）
 *
 * 注入维度：
 *   - 节点掉线（含当前主节点）→ 触发 VIEW-CHANGE / NEW-VIEW 换主
 *   - 拜占庭 equivocation（同一序号签两个不同 blockHash 的合法签名票）+ 沉默不投票
 *   - 网络延迟（基础延迟 + 随机 jitter）
 *   - 乱序投票（消息投递顺序打乱，prepare/commit 可能早于 pre-prepare 到达）
 *   - 伪造签名票（验证验签拒绝）
 *   - 网络分区（隔离 ≤f / >f 个节点，验证 quorum=2f+1 的分区边界）
 *   - 主节点静默（吞掉初始主节点的 PRE_PREPARE，验证视图切换换主）
 *
 * 输出：各场景 TPS、确认延迟 P50/P95、视图切换轮次、状态根一致性、注入统计，
 *       以及 3f+1 容错边界结论。结果同时写入 contracts/data/fault-injection-report.json。
 *
 * 说明：与 bench.js 的"纯共识基准"不同，本脚本刻意制造异步与故障，
 *       用于答辩演示「f 个节点失效/作恶仍能出块，f+1 个则活性丧失」。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const Blockchain = require('../src/blockchain');
const { Transaction } = require('../src/models');
const { getKeyStore, sm3 } = require('../src/crypto');

const SCENARIOS = ['baseline', 'offline1', 'offline2', 'offline3', 'byzantine', 'latency', 'reorder', 'mixed',
  'partition', 'partitionMajority', 'primarySilent'];
// 边界反例场景：预期「活性丧失」，不参与「≤f 容错成功」的判定
const BOUNDARY_SCENES = ['offline3', 'partitionMajority'];
const argScene = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'all';
const asJson = process.argv.includes('--json');
const DEBUG = process.env.FI_DEBUG === '1';
const scenes = argScene === 'all' ? SCENARIOS : [argScene];
if (scenes.some(s => !SCENARIOS.includes(s))) {
  console.error(`未知场景：${scenes.filter(s => !SCENARIOS.includes(s)).join(',')}\n可选：${SCENARIOS.join(' | ')} | all`);
  process.exit(1);
}

const baseDir = path.resolve(__dirname, '..');
const baseConfig = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
const validators = baseConfig.validators;
const N = validators.length;
const f = Math.floor((N - 1) / 3);
const quorum = 2 * f + 1;
const TOTAL_TX = 20;      // 每场景提交交易数
const BATCH = 4;          // 每批交易数（≈每块交易数）
const ROUND_TIMEOUT = 9000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))];
}
const fmt = (n, w) => String(n).padStart(w, ' ');

/** 可控网络层：所有 P2P 广播经由它投递，故障在此注入 */
class FaultNetwork {
  constructor(opts, getInstances) {
    this.opts = opts;
    this.getInstances = getInstances;
    this.offline = new Set(opts.offline || []);
    this.byzantine = new Set(opts.byzantine || []);
    this.partitions = (opts.partitions || []).map(g => new Set(g));
    this.silentPrimary = typeof opts.silentPrimary === 'string' ? opts.silentPrimary : null;
    this.stats = { sent: 0, delivered: 0, dropped: 0, delayed: 0, reordered: 0, equivocated: 0, forged: 0, partitioned: 0, silentDropped: 0 };
    this.queue = [];
    this.seq = 0;
  }

  isOffline(id) { return this.offline.has(id); }
  groupOf(id) { return this.partitions.findIndex(g => g.has(id)); }
  sameGroup(a, b) { return !this.partitions.length || this.groupOf(a) === this.groupOf(b); }

  /** 投递一条消息：按策略决定顺序与时刻 */
  deliver(from, msg, targets) {
    this.stats.sent++;
    const o = this.opts;
    // 主节点静默：吞掉该节点的 PRE_PREPARE，其余消息照常（模拟「不发提案但不掉线」）
    if (this.silentPrimary && from === this.silentPrimary && msg.kind === 'PRE_PREPARE') {
      this.stats.silentDropped++;
      this.stats.dropped++;
      return;
    }
    // 网络分区：跨组消息直接丢弃，不进入投递队列
    if (this.partitions.length) {
      const kept = targets.filter(to => this.sameGroup(from, to));
      this.stats.partitioned += targets.length - kept.length;
      this.stats.dropped += targets.length - kept.length;
      targets = kept;
      if (!targets.length) return;
    }
    let jitter = 0;
    if (o.latencyMs) {
      jitter = o.latencyMs + Math.floor(Math.random() * (o.jitterMs || 0));
      this.stats.delayed++;
    }
    let score = ++this.seq;
    if (o.reorder && Math.random() < o.reorderRatio) {
      score -= Math.floor(Math.random() * 12) + 1; // 打乱到达顺序
      this.stats.reordered++;
    }
    this.queue.push({ from, msg, targets, due: Date.now() + jitter, score });
  }

  /** 由共识循环驱动：把到期消息按 score 顺序投递 */
  flush() {
    if (!this.queue.length) return;
    const now = Date.now();
    const ready = this.queue.filter(x => x.due <= now);
    if (!ready.length) return;
    this.queue = this.queue.filter(x => x.due > now);
    ready.sort((a, b) => a.score - b.score);
    for (const item of ready) {
      const insts = this.getInstances();
      for (const to of item.targets) {
        if (to === item.from || this.isOffline(to)) { this.stats.dropped++; continue; }
        const inst = insts[to];
        if (!inst) { this.stats.dropped++; continue; }
        this.stats.delivered++;
        setImmediate(() => { try { inst.receivePbftMessage(item.msg); } catch (e) { /* 非法消息被拒绝 */ } });
      }
    }
  }

  /** 拜占庭 equivocation：用自己合法密钥对另一个 blockHash 再签一票，并沉默正常票 */
  injectByzantine(from, payload, targets) {
    if (!this.byzantine.has(from)) return false;
    if (!['PREPARE', 'COMMIT'].includes(payload.kind)) return false;
    const insts = this.getInstances();
    const voter = insts[from];
    if (!voter) return false;
    const evilHash = sm3('EQUIVOCATION:' + payload.blockHash);
    const evilSig = voter.signVote(payload.kind, payload.view, payload.index, evilHash);
    for (const to of targets) {
      if (to === from || this.isOffline(to)) continue;
      this.deliver(from, { ...payload, blockHash: evilHash, signature: evilSig }, [to]);
    }
    this.stats.equivocated++;
    // 额外注入一条伪造签名的票，验证验签拦截
    if (this.stats.forged < 3) {
      const to = targets.find(t => t !== from && !this.isOffline(t));
      if (to) {
        this.deliver(from, { ...payload, signature: 'deadbeef' }, [to]);
        this.stats.forged++;
      }
    }
    return true; // 正常票被吞掉
  }
}

async function runScene(name) {
  const opt = {
    baseline:   { offline: [], byzantine: [] },
    offline1:   { offline: ['node-supplier'], byzantine: [] },
    offline2:   { offline: ['node-supplier', 'node-exporter'], byzantine: [] },
    offline3:   { offline: ['node-supplier', 'node-exporter', 'node-warehouse'], byzantine: [] },
    byzantine:  { offline: [], byzantine: ['node-logistics', 'node-customs'] },
    latency:    { offline: [], byzantine: [], latencyMs: 25, jitterMs: 35 },
    reorder:    { offline: [], byzantine: [], reorder: true, reorderRatio: 0.65, latencyMs: 8, jitterMs: 12 },
    mixed:      { offline: ['node-buyer'], byzantine: ['node-customs'], latencyMs: 15, jitterMs: 25, reorder: true, reorderRatio: 0.4 },
    // 分区 ≤f=2 个节点：主分区 5 节点恰好达到 quorum，应仍可出块
    partition:  { offline: [], byzantine: [],
      partitions: [['node-supplier', 'node-exporter'],
        ['node-logistics', 'node-customs', 'node-regulator', 'node-buyer', 'node-warehouse']],
      convergeGroup: ['node-logistics', 'node-customs', 'node-regulator', 'node-buyer', 'node-warehouse'] },
    // 分区 >f=3 个节点：主分区仅 4 节点 < quorum，应活性丧失（边界反例）
    partitionMajority: { offline: [], byzantine: [],
      partitions: [['node-supplier', 'node-exporter', 'node-warehouse'],
        ['node-logistics', 'node-customs', 'node-regulator', 'node-buyer']],
      convergeGroup: ['node-logistics', 'node-customs', 'node-regulator', 'node-buyer'] },
    // 主节点静默：吞掉初始主节点的 PRE_PREPARE，靠视图切换换主后应继续出块
    primarySilent: { offline: [], byzantine: [], silentPrimary: true },
  }[name];

  const config = JSON.parse(JSON.stringify(baseConfig));
  config.consensusMode = 'pbft';
  config.viewChangeTimeoutMs = 1200;  // 与链上 blockIntervalMs 同量级，避免切换票风暴造成视图漂移
  config.checkpointInterval = 3;

  const simRoot = fs.mkdtempSync(path.join(os.tmpdir(), `fi-${name}-`));
  const keysMap = {};
  validators.forEach(v => { keysMap[v.id] = getKeyStore(v.id, path.join(simRoot, 'keys')); });
  config.validators = config.validators.map(v => ({ ...v, publicKey: keysMap[v.id].publicKey }));

  const instances = {};
  let net = null;
  const allIds = validators.map(v => v.id);
  net = new FaultNetwork(opt, () => instances);
  validators.forEach(v => {
    instances[v.id] = new Blockchain({
      nodeId: v.id, keys: keysMap[v.id], config,
      dataDir: path.join(simRoot, 'ledger', v.id),
      broadcast: (api, payload) => {
        if (api !== '/p2p/pbft') return;
        if (net.isOffline(v.id)) return;                 // 掉线节点不发声
        const targets = allIds.filter(id => id !== v.id);
        if (net.injectByzantine(v.id, payload, targets)) return;
        net.deliver(v.id, payload, targets);
      },
    });
  });

  const onlineIds = allIds.filter(id => !net.isOffline(id));
  // 分区场景：全网在线节点仍各自运行共识循环，但收敛/一致性只考察主分区（convergeGroup）
  const convergeIds = (opt.convergeGroup || onlineIds).filter(id => !net.isOffline(id));
  const allOnline = () => onlineIds.map(id => instances[id]);
  const online = () => convergeIds.map(id => instances[id]);
  const any = () => instances[convergeIds[0]];
  if (opt.silentPrimary) net.silentPrimary = any().primary;

  // 模拟 node.js 的共识循环 + 网络层投递
  let running = true;
  let debugAt = 0;
  function loop() {
    if (!running) return;
    net.flush();
    allOnline().forEach(inst => {
      try { inst.maybeStartPbft(); inst.maybeViewChange(Date.now()); }
      catch (e) { /* 记录但不中断 */ }
    });
    if (DEBUG && Date.now() - debugAt > 400) {
      debugAt = Date.now();
      console.error('[DEBUG] ' + allOnline().map(i =>
        `${i.nodeId.replace('node-', '')}:v${i.view}/${i.viewState.mode[0]}/${i.pbft.phase}/P${i.pbft.prepares.size}/C${i.pbft.commits.size}/m${i.mempool.size}/h${i.height}`).join(' '));
    }
    setTimeout(loop, 5);
  }
  loop();

  const submitTime = new Map();
  const latencies = [];
  const start = Date.now();
  let submitted = 0;
  let converged = true;
  let seq = 0;

  while (submitted < TOTAL_TX) {
    const count = Math.min(BATCH, TOTAL_TX - submitted);
    const txs = [];
    for (let i = 0; i < count; i++) {
      seq++;
      const tx = Transaction.create({
        contract: 'traceability', method: 'registerProduct',
        params: { productId: `FI-${name}-${String(seq).padStart(4, '0')}`, name: `故障注入商品 ${seq}` },
        caller: 'node-regulator', nonce: Date.now() + seq,
        keys: keysMap['node-regulator'],
      });
      txs.push(tx);
      submitTime.set(tx.hash(), Date.now());
    }
    txs.forEach(tx => online().forEach(inst => inst.receiveTransaction(tx.toJSON())));
    submitted += count;

    const before = any().height;
    const deadline = Date.now() + ROUND_TIMEOUT;
    while (Date.now() < deadline) {
      if (online().every(inst => inst.height > before)) break;
      await sleep(8);
    }
    if (!online().every(inst => inst.height > before)) { converged = false; break; }

    const commitAt = Date.now();
    const block = any().blocks[any().blocks.findIndex(b => b.index === before + 1)];
    if (block) block.transactions.forEach(t => {
      const st = submitTime.get(t.hash);
      if (st !== undefined) latencies.push(commitAt - st);
    });
  }

  const elapsed = Date.now() - start;
  const roots = online().map(inst => inst.latestBlock.stateRoot);
  const consistent = roots.every(r => r === roots[0]);
  const heights = online().map(inst => inst.height);
  const result = {
    scenario: name,
    nodes: N, online: onlineIds.length, f, quorum,
    offline: opt.offline || [], byzantine: opt.byzantine || [],
    latencyMs: opt.latencyMs || 0, jitterMs: opt.jitterMs || 0,
    reorder: !!opt.reorder,
    partitionGroups: opt.partitions ? opt.partitions.map(g => g.slice()) : [],
    convergeGroup: opt.convergeGroup || null,
    silentPrimary: net.silentPrimary,
    converged,
    submitted,
    committed: converged ? TOTAL_TX : latencies.length,
    height: Math.max(...heights),
    heightsConsistent: heights.every(h => h === heights[0]),
    stateRootConsistent: consistent,
    tps: +(latencies.length / (elapsed / 1000)).toFixed(1),
    elapsedMs: elapsed,
    latencyP50: percentile(latencies, 0.5),
    latencyP95: percentile(latencies, 0.95),
    latencyMax: latencies.length ? Math.max(...latencies) : 0,
    viewRounds: Math.max(...online().map(inst => inst.viewState.rounds)),
    newViewCert: !!any().viewState.newViewCert,
    stableCheckpoint: any().stableCheckpoint.index,
    network: { ...net.stats },
  };
  running = false;
  await sleep(20); // 让在途 setImmediate 收敛
  fs.rmSync(simRoot, { recursive: true, force: true });
  return result;
}

(async () => {
  if (!asJson) {
    console.log('PBFT 共识故障注入压测');
    console.log(`节点=${N}  f=${f}  quorum=${quorum}  每场景交易=${TOTAL_TX}  每批=${BATCH}\n`);
  }
  const results = [];
  for (const s of scenes) {
    const r = await runScene(s);
    results.push(r);
    if (!asJson) {
      const flag = BOUNDARY_SCENES.includes(r.scenario) ? (r.converged ? '✗ 超 f 仍出块（异常）' : '✓ 超 f 活性丧失（符合理论）')
        : (r.converged && r.stateRootConsistent ? '✓ 容错成功' : '✗ 容错失败');
      console.log(`[${s}] ${flag}`);
      console.log(`  在线 ${r.online}/${r.nodes}  掉线 ${r.offline.length}  作恶 ${r.byzantine.length}  延迟 ${r.latencyMs}+${r.jitterMs}ms  乱序 ${r.reorder}  分区组 ${r.partitionGroups.length}  静默主节点 ${r.silentPrimary || '无'}`);
      console.log(`  上链 ${r.committed}/${TOTAL_TX}  高度 ${r.height}  TPS ${r.tps}  延迟 P50/P95 ${r.latencyP50}/${r.latencyP95}ms`);
      console.log(`  视图切换轮次 ${r.viewRounds}  NEW-VIEW ${r.newViewCert ? '有' : '无'}  稳定检查点 #${r.stableCheckpoint}`);
      console.log(`  状态根一致 ${r.stateRootConsistent}  网络：投递 ${r.network.delivered} 丢弃 ${r.network.dropped} 延迟 ${r.network.delayed} 乱序 ${r.network.reordered} 双签 ${r.network.equivocated} 伪造 ${r.network.forged}\n`);
    }
  }

  // 容错结论
  const okScenes = results.filter(r => !BOUNDARY_SCENES.includes(r.scenario));
  const boundaryScenes = results.filter(r => BOUNDARY_SCENES.includes(r.scenario));
  const allTolerate = okScenes.every(r => r.converged && r.stateRootConsistent && r.heightsConsistent);
  const allBoundariesLoseLiveness = boundaryScenes.every(r => !r.converged);
  const boundary = results.find(r => r.scenario === 'offline3');
  const pMinor = results.find(r => r.scenario === 'partition');
  const pMajor = results.find(r => r.scenario === 'partitionMajority');
  const pSilent = results.find(r => r.scenario === 'primarySilent');
  const conclusion = {
    formula: `N=${N} (3f+1), f=${f}, quorum=2f+1=${quorum}`,
    tolerateF: allTolerate,
    loseLivenessBeyondF: boundary ? !boundary.converged : null,
    byzantineRejected: (results.find(r => r.scenario === 'byzantine') || {}).stateRootConsistent === true,
    viewChangeTriggered: okScenes.some(r => r.viewRounds > 0 || r.newViewCert),
    partitionWithinF: pMinor ? { tolerated: pMinor.converged && pMinor.stateRootConsistent, isolated: pMinor.partitionGroups[0].length } : null,
    partitionBeyondF: pMajor ? { livenessLost: !pMajor.converged, convergeGroupSize: pMajor.convergeGroup?.length } : null,
    primarySilentRecovered: pSilent ? { converged: pSilent.converged, viewRounds: pSilent.viewRounds, silentPrimary: pSilent.silentPrimary } : null,
    maxObservedTps: Math.max(...results.map(r => r.tps)),
    generatedAt: new Date().toISOString(),
    results,
  };

  const reportPath = path.join(baseDir, 'data', 'fault-injection-report.json');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(conclusion, null, 2), 'utf8');

  if (asJson) {
    console.log(JSON.stringify(conclusion, null, 2));
  } else {
    console.log('────────────────── 容错结论 ──────────────────');
    console.log(`公式　　　　　　: ${conclusion.formula}`);
    console.log(`≤ f 个节点故障仍出块: ${allTolerate ? '是' : '否'}`);
    console.log(`> f 个节点故障活性丧失: ${conclusion.loseLivenessBeyondF === null ? '未测' : (conclusion.loseLivenessBeyondF ? '是' : '否')}`);
    console.log(`拜占庭双签未污染状态: ${conclusion.byzantineRejected ? '是' : '否'}`);
    console.log(`视图切换被触发　: ${conclusion.viewChangeTriggered ? '是' : '否'}`);
    console.log(`分区隔离 ≤f 仍可出块: ${conclusion.partitionWithinF ? (conclusion.partitionWithinF.tolerated ? '是' : '否') : '未测'}`);
    console.log(`分区隔离 >f 活性丧失: ${conclusion.partitionBeyondF ? (conclusion.partitionBeyondF.livenessLost ? '是' : '否') : '未测'}`);
    console.log(`主节点静默后换主恢复: ${conclusion.primarySilentRecovered ? (conclusion.primarySilentRecovered.converged && conclusion.primarySilentRecovered.viewRounds > 0 ? '是' : '否') : '未测'}`);
    console.log(`最高吞吐　　　　: ${conclusion.maxObservedTps} tx/s`);
    console.log(`报告已写入　　　: ${reportPath}`);
  }

  if (!allTolerate || !allBoundariesLoseLiveness ||
      (conclusion.partitionWithinF && !conclusion.partitionWithinF.tolerated) ||
      (conclusion.primarySilentRecovered && (!conclusion.primarySilentRecovered.converged || conclusion.primarySilentRecovered.viewRounds === 0))) process.exitCode = 1;
})();
