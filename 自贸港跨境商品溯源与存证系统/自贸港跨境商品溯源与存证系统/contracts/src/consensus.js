/**
 * 共识插件层（零外部依赖）
 *
 * 把「共识模式」从 Blockchain 内部的 if/else 抽成可注册的插件：
 *   - 每个插件声明 id / label / 确认语义 / 活性前提 / tick(chain, now) 调度行为
 *   - node.js 的共识循环只调用 consensus.tick(chain, now)，不再写死分支
 *   - 切换方式：validators.runtime.json 的 consensusMode 或环境变量 CONSENSUS_MODE
 *     （环境变量仅用于本地演示与脚本，不改变落盘配置）
 *
 * 严谨边界：'async' 是教学演示用的「简化异步」模式——轮值出块不等待同步投票，
 * 最终一致性由出块者 SM2 签名、状态根校验与 /p2p/blocks 对账同步共同保证；
 * 它不等价于 ABFT，不提供异步网络下的 BFT 活性证明。生产级共识应使用 pbft 模式。
 */
const MODES = {
  poa: {
    id: 'poa',
    label: 'PoA 轮值出块',
    finality: '即时（出块者 SM2 签名 + 状态根校验）',
    liveness: '轮值出块者在线即可出块',
    byzantineTolerance: '不具备 BFT 容错（依赖 CA 身份与轮值顺序）',
    tick(chain) { return chain.maybeProduceBlock(); },
  },
  pbft: {
    id: 'pbft',
    label: '简化 PBFT 三阶段 + 完整视图切换',
    finality: 'quorum=2f+1 票提交后确认，附 VIEW-CHANGE / NEW-VIEW 证据包',
    liveness: '≤f 个节点失效仍可经视图切换换主出块',
    byzantineTolerance: 'f=⌊(N−1)/3⌋，N=3f+1',
    tick(chain, now) { chain.maybeStartPbft(); return chain.maybeViewChange(now); },
  },
  async: {
    id: 'async',
    label: '简化异步（轮值出块 + 异步对账）',
    finality: '出块不等待投票；由 SM2 出块者签名、状态根与 /p2p/blocks 对账达成最终一致',
    liveness: '出块不阻塞，网络分区恢复后靠对账同步收敛',
    byzantineTolerance: '不提供 ABFT 活性证明，仅作教学对比',
    tick(chain) { return chain.maybeProduceBlock(); },
  },
};

/** 解析生效模式：环境变量仅用于演示/脚本，配置为准，未知值回退 poa */
function resolveMode(config = {}) {
  const id = process.env.CONSENSUS_MODE || config.consensusMode || 'poa';
  return MODES[id] || MODES.poa;
}

/** 共识循环统一入口：node.js 每个 tick 调用一次 */
function tick(chain, now = Date.now()) {
  return resolveMode(chain.config).tick(chain, now);
}

/** 对外可查的模式描述（链信息 / 文档 / 前端） */
function describe(id) {
  const m = MODES[id] || MODES.poa;
  return {
    mode: m.id, label: m.label, finality: m.finality,
    liveness: m.liveness, byzantineTolerance: m.byzantineTolerance,
    available: Object.keys(MODES),
  };
}

module.exports = { MODES, resolveMode, tick, describe };
