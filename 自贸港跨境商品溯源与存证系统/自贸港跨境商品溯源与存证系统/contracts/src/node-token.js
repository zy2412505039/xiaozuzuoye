/**
 * 联盟链节点接口的共享令牌（单一真值源）。
 *
 * 背景：链节点只监听 127.0.0.1，但 /p2p/* 与写链接口此前本地任何人可调。
 * 默认开启一个内置的联盟共享令牌，链端（src/node.js）与后端
 * （services/chain.service.js、services/observability.service.js）从本文件取同一值，
 * 因此「解压即运行」无需额外配置，也不会出现两端令牌不一致。
 *
 * 换部署环境时可用 NODE_API_TOKEN 环境变量覆盖：链端与后端必须设置同一个值。
 * 注意：该令牌用于本地信任边界内的接口防误调，不代表公网级安全；
 * 需要强身份认证时叠加 TLS_ENABLED=1 的双向认证（CA 证书体系）。
 */
const DEFAULT_NODE_TOKEN = 'ftz-alliance-node-2026';

function resolveNodeToken(env) {
  const e = env || process.env;
  return e.NODE_API_TOKEN || DEFAULT_NODE_TOKEN;
}

module.exports = { DEFAULT_NODE_TOKEN, resolveNodeToken };
