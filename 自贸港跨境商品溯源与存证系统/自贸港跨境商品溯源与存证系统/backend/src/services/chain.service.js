/**
 * 联盟链网关：后端所有链上读写统一经过此服务。
 * 写操作由「业务角色对应的联盟节点」签名提交，天然实现业务方与链节点的绑定。
 */
const path = require('path');
const config = require('../config');
const tlsTransport = require('../../../contracts/src/tls-transport');

const TIMEOUT_MS = 15000;
// 与链节点共享的接口令牌（默认开启）：取自 contracts/src/node-token.js 单一真值源，
// 无需配置即可与链端一致；可用 NODE_API_TOKEN 覆盖（须与链端同值）。
const { resolveNodeToken } = require('../../../contracts/src/node-token');
const NODE_TOKEN = resolveNodeToken();

// TLS 双向认证（可选开关）：TLS_ENABLED=1 且 contracts/data/tls 下后端凭据齐全时，
// 后端→链节点的全部调用走 HTTPS 双向认证；否则保持原有 HTTP，行为不变。
const TLS_DIR = path.resolve(__dirname, '../../../contracts/data/tls');
const tlsRequested = process.env.TLS_ENABLED === '1';
const creds = tlsRequested ? tlsTransport.loadCredentials(TLS_DIR, 'backend') : { enabled: false };
const tlsEnabled = !!creds.enabled;
if (tlsRequested && !tlsEnabled) console.warn(`[链网关] TLS 凭据不可用（${creds.reason}），已回退 HTTP`);
const { fetch: netFetch } = tlsTransport.createFetch(creds);

async function request(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await netFetch(tlsTransport.secureUrl(url, tlsEnabled), {
      ...options,
      headers: {
        'content-type': 'application/json',
        ...(NODE_TOKEN ? { 'x-node-token': NODE_TOKEN } : {}),
        ...(options.headers || {}),
      },
      signal: controller.signal,
    });
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function nodeForRole(role) {
  const node = config.chainNodes.find(n => n.role === role);
  if (!node) throw new Error(`角色 ${role} 没有对应的联盟链节点`);
  return node;
}

/** 调用合约方法：指定角色的节点签名 -> 共识出块 -> 等待回执 */
async function callContract(role, method, params = {}) {
  const node = nodeForRole(role);
  const result = await request(`${node.url}/api/chain/transaction`, {
    method: 'POST',
    body: JSON.stringify({ method, params, waitMs: 12000 }),
  });
  if (!result.ok) throw new Error(result.error || '交易提交失败');
  const receipt = result.receipt;
  if (!receipt || receipt.ok === null) throw new Error('交易超时，未能在规定时间内完成共识');
  if (!receipt.ok) throw new Error(receipt.error || '合约执行失败');
  return {
    txHash: result.txHash,
    blockIndex: receipt.blockIndex,
    blockHash: receipt.blockHash,
    event: receipt.event,
  };
}

/** 只读查询：任选一个在线节点（各节点状态一致） */
async function pickNode() {
  for (const node of config.chainNodes) {
    try {
      const health = await request(`${node.url}/health`);
      if (health.ok) return node;
    } catch (e) { /* 尝试下一个节点 */ }
  }
  throw new Error('没有可用的联盟链节点，请先启动区块链网络');
}

async function query(path, params = {}) {
  const node = await pickNode();
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  const qs = new URLSearchParams(clean).toString();
  return request(`${node.url}${path}${qs ? '?' + qs : ''}`);
}

async function verifyEvidence(productId, eventSeq, data) {
  const node = await pickNode();
  return request(`${node.url}/api/chain/query/verify`, {
    method: 'POST',
    body: JSON.stringify({ productId, eventSeq, data }),
  });
}

/** 查询某笔交易的 Merkle 存在性证明（含区块头锚定信息） */
async function proof(txHash) {
  const node = await pickNode();
  return request(`${node.url}/api/chain/proof?txHash=${encodeURIComponent(txHash)}`);
}

async function nodesStatus() {
  return Promise.all(config.chainNodes.map(async n => {
    try {
      const health = await request(`${n.url}/health`);
      const info = await request(`${n.url}/api/chain/info`);
      return { ...n, url: tlsTransport.secureUrl(n.url, tlsEnabled), online: true, height: health.height, mempoolSize: info.mempoolSize };
    } catch (e) {
      return { ...n, url: tlsTransport.secureUrl(n.url, tlsEnabled), online: false, height: null, error: e.message };
    }
  }));
}

/** 查询完整 PBFT 视图切换证据包（VIEW-CHANGE 票 / NEW-VIEW 证书 / 稳定检查点） */
async function viewEvidence() {
  const node = await pickNode();
  return request(`${node.url}/api/chain/view`);
}

/** 向链节点 POST 扩展交易（治理多签 / 预言机 / WASM 沙箱调用） */
async function postChain(path, body) {
  const node = await pickNode();
  return request(`${node.url}${path}`, {
    method: 'POST',
    body: JSON.stringify(body || {}),
  });
}

module.exports = { callContract, query, verifyEvidence, proof, nodesStatus, viewEvidence, postChain, nodeForRole, tlsEnabled };
