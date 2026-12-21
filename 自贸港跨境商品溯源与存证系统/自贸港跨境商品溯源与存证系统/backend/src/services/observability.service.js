/**
 * 可观测性聚合服务：并发拉取 7 个联盟节点的运行数据，
 * 输出「链浏览器概览 JSON」与「Prometheus exposition 文本」两种格式。
 *
 * 数据全部来自链上节点只读接口，不引入额外存储，也不改变共识路径。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');

const SCRAPE_TIMEOUT_MS = 2500;
const FAULT_REPORT = path.resolve(__dirname, '../../../contracts/data/fault-injection-report.json');
// 与链节点共享的接口令牌（默认开启）：与 contracts/src/node.js、services/chain.service.js 同源
const { resolveNodeToken } = require('../../../contracts/src/node-token');
const NODE_TOKEN = resolveNodeToken();

async function nodeGet(url, pathname) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SCRAPE_TIMEOUT_MS);
  try {
    const res = await fetch(url + pathname, {
      headers: NODE_TOKEN ? { 'x-node-token': NODE_TOKEN } : {},
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) { return null; }
  finally { clearTimeout(timer); }
}

function readFaultReport() {
  try {
    if (!fs.existsSync(FAULT_REPORT)) return null;
    const r = JSON.parse(fs.readFileSync(FAULT_REPORT, 'utf8'));
    return {
      formula: r.formula,
      tolerateF: r.tolerateF,
      loseLivenessBeyondF: r.loseLivenessBeyondF,
      byzantineRejected: r.byzantineRejected,
      viewChangeTriggered: r.viewChangeTriggered,
      maxObservedTps: r.maxObservedTps,
      generatedAt: r.generatedAt,
      scenarios: (r.results || []).map(x => ({
        scenario: x.scenario, converged: x.converged, tps: x.tps,
        latencyP95: x.latencyP95, viewRounds: x.viewRounds,
      })),
    };
  } catch (e) { return null; }
}

/** 由节点快照计算联盟一致性（高度 + 最新块哈希） */
function buildConsistency(nodes) {
  const onlineNodes = nodes.filter(n => n.online);
  const ref = onlineNodes.slice().sort((a, b) => (b.height || 0) - (a.height || 0))[0] || null;
  const mismatches = nodes
    .filter(n => !n.online || !ref || n.height !== ref.height || n.latestHash !== ref.latestHash)
    .map(n => ({
      id: n.id, role: n.role, online: n.online,
      height: n.height, expectedHeight: ref ? ref.height : null,
      latestHash: n.latestHash, expectedHash: ref ? ref.latestHash : null,
    }));
  return {
    consistent: !!ref && mismatches.length === 0,
    online: onlineNodes.length,
    total: nodes.length,
    height: ref ? ref.height : null,
    latestHash: ref ? ref.latestHash : null,
    latestStateRoot: ref ? ref.latestStateRoot : null,
    mismatches,
    note: '以最高在线节点为基准比较高度与最新块哈希；只要有节点掉线或分叉即判定不一致',
  };
}

/** 轻量一致性检查：只拉取 7 个节点的 /api/chain/info，不触发扩展/区块查询 */
async function consistency() {
  const nodes = await Promise.all(config.chainNodes.map(async n => {
    const info = await nodeGet(n.url, '/api/chain/info');
    return {
      ...n, online: !!info,
      height: info ? info.height : null,
      latestHash: info ? info.latestHash : null,
      latestStateRoot: info ? info.latestStateRoot : null,
    };
  }));
  return { ok: true, checkedAt: new Date().toISOString(), ...buildConsistency(nodes) };
}

/** 并发采集一次完整快照 */
async function collect() {
  const started = Date.now();
  const nodes = await Promise.all(config.chainNodes.map(async n => {
    const info = await nodeGet(n.url, '/api/chain/info');
    return {
      ...n,
      online: !!info,
      info: info || null,
      height: info ? info.height : null,
      latestHash: info ? info.latestHash : null,
      latestStateRoot: info ? info.latestStateRoot : null,
      mempoolSize: info ? info.mempoolSize : null,
      view: info && info.pbft ? info.pbft.view : null,
      mode: info && info.pbft ? info.pbft.viewState.mode : null,
      primary: info && info.pbft ? info.pbft.primary : null,
      storage: info ? info.storage : null,
    };
  }));
  const live = nodes.find(n => n.online);
  const base = live ? live.url : (config.chainNodes[0] ? config.chainNodes[0].url : null);
  const [view, timeline, ext, blocks] = base
    ? await Promise.all([
        nodeGet(base, '/api/chain/view'),
        nodeGet(base, '/api/chain/state/timeline'),
        nodeGet(base, '/api/chain/extensions'),
        nodeGet(base, '/api/chain/blocks?limit=60'),
      ])
    : [null, null, null, null];

  const info = live ? live.info : null;
  const tl = (timeline && timeline.timeline) || [];
  const txTotal = (blocks && blocks.total ? blocks.blocks : []).reduce((a, b) => a + (b.transactions ? b.transactions.length : 0), 0);
  const storage = nodes.find(n => n.storage) ? nodes.find(n => n.storage).storage : null;

  // 联盟一致性：以最高在线节点为基准，比较高度与最新块哈希；掉线节点同样计为不一致
  const consistency = buildConsistency(nodes);

  return {
    generatedAt: new Date().toISOString(),
    scrapeMs: Date.now() - started,
    nodes,
    consensus: info && info.pbft ? {
      view: info.pbft.view, primary: info.pbft.primary, f: info.pbft.f, quorum: info.pbft.quorum,
      phase: info.pbft.phase, prepares: info.pbft.prepares, commits: info.pbft.commits,
      mode: info.pbft.viewState.mode, rounds: info.pbft.viewState.rounds,
      stableIndex: info.pbft.checkpoint.stableIndex,
      proofSize: info.pbft.checkpoint.proofSize,
      evidence: view ? { mode: view.mode, rounds: view.rounds, newViewCert: view.newViewCert } : null,
    } : null,
    stateHistory: info ? info.stateHistory : null,
    timeline: tl.slice(-40),
    gas: ext && ext.contracts && ext.contracts.gas ? ext.contracts.gas : null,
    contracts: ext && ext.contracts ? {
      active: ext.contracts.active,
      versions: (ext.contracts.versions || []).length,
      sandboxResults: (ext.contracts.sandboxResults || []).length,
      lifecycle: ext.contracts.lifecycle || [],
    } : null,
    storage,
    consistency,
    txTotal,
    historyRoot: timeline ? timeline.historyRoot : null,
    fault: readFaultReport(),
    metricsEndpoint: '/api/observability/metrics',
  };
}

/** Prometheus 标签值转义 */
function esc(v) {
  return String(v === undefined || v === null ? '' : v)
    .replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
function num(v) { return Number.isFinite(Number(v)) ? Number(v) : 0; }

/** 生成 Prometheus exposition format 文本 */
function metrics(s) {
  const out = [];
  const def = (name, type, help) => {
    out.push(`# HELP ${name} ${help}`);
    out.push(`# TYPE ${name} ${type}`);
  };
  const line = (name, labels, value) => {
    const lb = Object.entries(labels || {}).map(([k, v]) => `${k}="${esc(v)}"`).join(',');
    out.push(`${name}${lb ? '{' + lb + '}' : ''} ${num(value)}`);
  };

  def('ftz_exporter_scrape_duration_seconds', 'gauge', '本次采集耗时（秒）');
  line('ftz_exporter_scrape_duration_seconds', {}, s.scrapeMs / 1000);

  def('ftz_node_up', 'gauge', '联盟链节点是否在线');
  def('ftz_chain_height', 'gauge', '节点当前区块高度');
  def('ftz_node_mempool_size', 'gauge', '节点交易池待打包交易数');
  def('ftz_node_pbft_view', 'gauge', '节点当前 PBFT 视图');
  def('ftz_node_ledger_bytes', 'gauge', '节点主账本文件字节数');
  def('ftz_node_snapshot_count', 'gauge', '节点已落盘状态快照数');
  def('ftz_node_archive_shards', 'gauge', '节点历史区块归档分片数');
  for (const n of s.nodes) {
    const lb = { node: n.id, role: n.role, name: n.name };
    line('ftz_node_up', lb, n.online ? 1 : 0);
    if (!n.online) continue;
    line('ftz_chain_height', lb, n.height);
    line('ftz_node_mempool_size', lb, n.mempoolSize);
    line('ftz_node_pbft_view', lb, n.view);
    if (n.storage) {
      line('ftz_node_ledger_bytes', lb, n.storage.ledgerBytes);
      line('ftz_node_snapshot_count', lb, n.storage.snapshotCount);
      line('ftz_node_archive_shards', lb, n.storage.archiveShards);
    }
  }

  // 容错参数始终输出：即使全部节点离线（拿不到任何节点的 pbft 信息）也要有 f / quorum，
  // 否则「离线数超过 f」「低于 quorum」两条 critical 规则在整网中断时会因右侧缺失而静默。
  const nodeCount = s.nodes.length;
  const f = s.consensus ? s.consensus.f : Math.floor((nodeCount - 1) / 3);
  const quorum = s.consensus ? s.consensus.quorum : 2 * f + 1;
  def('ftz_consortium_consistent', 'gauge', '联盟节点高度与最新块哈希是否一致（1=一致）');
  def('ftz_consortium_online_nodes', 'gauge', '在线联盟节点数');
  line('ftz_consortium_consistent', {}, s.consistency && s.consistency.consistent ? 1 : 0);
  line('ftz_consortium_online_nodes', {}, s.consistency ? s.consistency.online : 0);
  def('ftz_pbft_f', 'gauge', '可容忍拜占庭节点数');
  def('ftz_pbft_quorum', 'gauge', 'PBFT 法定票数 2f+1');
  line('ftz_pbft_f', {}, f);
  line('ftz_pbft_quorum', {}, quorum);

  if (s.consensus) {
    const c = s.consensus;
    def('ftz_pbft_view_rounds', 'counter', '累计视图切换轮次');
    def('ftz_pbft_stable_checkpoint', 'gauge', '稳定检查点高度');
    def('ftz_pbft_checkpoint_proof_size', 'gauge', '稳定检查点证书签名数');
    line('ftz_pbft_view_rounds', {}, c.rounds);
    line('ftz_pbft_stable_checkpoint', {}, c.stableIndex);
    line('ftz_pbft_checkpoint_proof_size', {}, c.proofSize);
  }

  if (s.stateHistory) {
    def('ftz_state_history_entries', 'gauge', '历史状态树条目数');
    line('ftz_state_history_entries', {}, s.stateHistory.entries);
  }
  def('ftz_chain_tx_total', 'counter', '最近 60 个区块中的交易总数');
  line('ftz_chain_tx_total', {}, s.txTotal);
  def('ftz_chain_timeline_points', 'gauge', '本次导出的高度轨迹点数');
  line('ftz_chain_timeline_points', {}, (s.timeline || []).length);
  if (s.timeline && s.timeline.length) {
    def('ftz_block_tx_count', 'gauge', '各高度区块交易数');
    def('ftz_block_product_count', 'gauge', '各高度世界状态商品数');
    def('ftz_block_event_count', 'gauge', '各高度累计事件数');
    for (const p of s.timeline.slice(-20)) {
      line('ftz_block_tx_count', { height: p.index }, p.txCount);
      line('ftz_block_product_count', { height: p.index }, p.productCount);
      line('ftz_block_event_count', { height: p.index }, p.eventCount);
    }
  }
  if (s.contracts) {
    def('ftz_contract_versions', 'gauge', '已注册合约版本数');
    def('ftz_contract_sandbox_calls', 'counter', 'WASM 沙箱调用总次数');
    def('ftz_contract_lifecycle_events', 'counter', '合约治理生命周期事件数');
    line('ftz_contract_versions', {}, s.contracts.versions);
    line('ftz_contract_sandbox_calls', {}, s.contracts.sandboxResults);
    line('ftz_contract_lifecycle_events', {}, s.contracts.lifecycle.length);
  }
  if (s.gas) {
    def('ftz_gas_limit', 'gauge', 'WASM 合约单次调用 Gas 配额');
    def('ftz_gas_used_total', 'counter', 'WASM 合约累计消耗 Gas');
    def('ftz_gas_used_max', 'gauge', '单次调用最大 Gas 消耗');
    line('ftz_gas_limit', {}, s.gas.limit);
    line('ftz_gas_used_total', {}, s.gas.totalUsed);
    line('ftz_gas_used_max', {}, s.gas.maxUsed);
  }
  if (s.storage) {
    def('ftz_pruned_through', 'gauge', '账本剪枝水位');
    line('ftz_pruned_through', {}, s.storage.prunedThrough);
  }
  if (s.fault) {
    def('ftz_fault_tolerance_ok', 'gauge', '故障注入压测：≤f 个节点故障仍可出块');
    def('ftz_fault_liveness_lost_beyond_f', 'gauge', '故障注入压测：>f 个节点故障活性丧失');
    def('ftz_fault_max_tps', 'gauge', '故障注入压测观测到的最高 TPS');
    line('ftz_fault_tolerance_ok', {}, s.fault.tolerateF ? 1 : 0);
    line('ftz_fault_liveness_lost_beyond_f', {}, s.fault.loseLivenessBeyondF ? 1 : 0);
    line('ftz_fault_max_tps', {}, s.fault.maxObservedTps);
  }
  return out.join('\n') + '\n';
}

module.exports = { collect, consistency, metrics, nodeGet };
