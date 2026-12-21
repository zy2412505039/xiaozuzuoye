/**
 * 单个联盟链节点服务（HTTP + P2P），基于 Node.js 内置 http，无外部依赖。
 * 用法：node src/node.js <nodeId>
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const Blockchain = require('./blockchain');
const { getKeyStore } = require('./crypto');
const contract = require('./contract');
const ca = require('./ca');
const tlsTransport = require('./tls-transport');
const consensus = require('./consensus');

const nodeId = process.argv[2] || process.env.NODE_ID;
if (!nodeId) {
  console.error('用法: node src/node.js <nodeId>');
  process.exit(1);
}

const baseDir = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
const self = config.validators.find(v => v.id === nodeId);
if (!self) {
  console.error(`节点 ${nodeId} 不在联盟成员列表中`);
  process.exit(1);
}

const keys = getKeyStore(nodeId, path.join(baseDir, 'data', 'keys'));

// TLS 双向认证（可选开关）：TLS_ENABLED=1 时节点间与后端→节点通信全部走 HTTPS 双向认证；
// 未开启或凭据缺失时保持原有 HTTP，确保解压即运行的行为不变。
const tlsRequested = process.env.TLS_ENABLED === '1';
const tlsDir = path.join(baseDir, 'data', 'tls');
const creds = tlsRequested ? tlsTransport.loadCredentials(tlsDir, nodeId) : { enabled: false, reason: 'TLS_ENABLED 未开启' };
const tlsEnabled = !!creds.enabled;
if (tlsRequested && !tlsEnabled) console.warn(`[${nodeId}] TLS 凭据不可用（${creds.reason}），已回退 HTTP；可执行 node scripts/gen-tls.js 生成`);
const { fetch: netFetch, serverOptions, mode: transportMode } = tlsTransport.createFetch(creds);
const peers = config.validators.filter(v => v.id !== nodeId).map(v => tlsTransport.secureUrl(v.url, tlsEnabled));

// 节点间共享令牌（默认开启）：/p2p/* 与写链接口必须携带 x-node-token。
// 默认值来自 contracts/src/node-token.js 单一真值源，后端取同一值，保持「解压即运行、零配置」；
// 可用 NODE_API_TOKEN 覆盖（链端与后端必须设置为同一个值）。
const { resolveNodeToken } = require('./node-token');
const apiToken = resolveNodeToken();
function tokenOk(req) {
  return !apiToken || req.headers['x-node-token'] === apiToken;
}

// 启动前置：节点必须持有根 CA 签发的有效证书，仅靠 role 字符串不再足以入网
if (config.ca && config.ca.publicKey) {
  const check = ca.verifyCertificate(self.certificate, config.ca.publicKey, config.chainId, Date.now(), []);
  if (!check.ok) {
    console.error(`[${nodeId}] CA 证书校验失败：${check.reason}，节点拒绝启动`);
    process.exit(1);
  }
  console.log(`[${nodeId}] CA 证书有效：${self.certificate.serial}（${check.reason}）`);
}

function broadcast(api, payload) {
  peers.forEach(url => {
    netFetch(url + api, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(apiToken ? { 'x-node-token': apiToken } : {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(2500),
    }).catch(() => {});
  });
}

const chain = new Blockchain({
  nodeId,
  keys,
  config,
  dataDir: path.join(baseDir, 'data', 'ledger'),
  broadcast,
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type, x-node-token',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  });
  res.end(data);
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  const method = req.method;
  const q = url.searchParams;

  if (method === 'OPTIONS') return send(res, 200, { ok: true });

  // 令牌鉴权（默认开启，NODE_API_TOKEN 可覆盖）：P2P 入站与写链接口必须携带共享令牌
  const protectedWrite = method === 'POST' && [
    '/api/chain/transaction', '/api/chain/governance',
    '/api/chain/oracle/submit', '/api/chain/contract/call',
  ].includes(p);
  if ((p.startsWith('/p2p/') || protectedWrite) && !tokenOk(req)) {
    return send(res, 401, { ok: false, error: '节点接口令牌缺失或错误（x-node-token）' });
  }

  if (p === '/health' || p === '/api/health') {
    return send(res, 200, { ok: true, nodeId, role: self.role, roleLabel: self.roleLabel, height: chain.height });
  }

  if (p === '/api/chain/info') return send(res, 200, chain.chainInfo());

  // 完整 PBFT 视图切换证据包：VIEW-CHANGE 票、NEW-VIEW 证书、稳定检查点
  if (p === '/api/chain/view') return send(res, 200, chain.viewChangeEvidence());

  // 状态快照 / 历史区块归档 / 账本剪枝水位
  if (p === '/api/chain/storage') return send(res, 200, chain.storageView());

  if (p === '/api/chain/blocks') {
    // 分页语义：offset 表示「从最新区块往回跳过的数量」，limit 为本次返回数量，结果按高度倒序（最新在前）。
    // 例：limit=6 → 最新 6 个区块；limit=60&offset=60 → 再往前 60 个区块。
    const limit = Math.min(Math.max(1, Number(q.get('limit') || 50)), 500);
    const offset = Math.max(0, Number(q.get('offset') || 0));
    const end = Math.max(0, chain.blocks.length - offset);
    const start = Math.max(0, end - limit);
    return send(res, 200, { total: chain.blocks.length, blocks: chain.blocks.slice(start, end).reverse() });
  }

  if (p === '/api/chain/block') {
    const hash = q.get('hash');
    const b = chain.blocks.find(x => x.hash === hash || String(x.index) === hash);
    return b ? send(res, 200, b) : send(res, 404, { error: '区块不存在' });
  }

  if (p === '/api/chain/tx') {
    const hash = q.get('hash');
    const loc = chain.txLocation(hash);
    return loc ? send(res, 200, loc.tx) : send(res, 404, { error: '交易不存在' });
  }

  // Merkle 存在性证明：交易 → Merkle 根 → 区块头 → 出块者签名
  if (p === '/api/chain/proof') {
    const proof = chain.getTransactionProof(q.get('txHash'));
    return send(res, proof.ok ? 200 : 404, proof);
  }

  // ===== 扩展能力 API：CA / 合约生命周期 / 预言机 / 历史状态树 =====
  if (p === '/api/chain/extensions') return send(res, 200, chain.extensionView());
  if (p === '/api/chain/ca') return send(res, 200, chain.caView());
  if (p === '/api/chain/oracle') return send(res, 200, chain.oracleView());
  if (p === '/api/chain/contracts') return send(res, 200, chain.extensionView().contracts);
  if (p === '/api/chain/state/timeline') return send(res, 200, chain.historyTimeline());
  if (p === '/api/chain/state/proof') {
    const r = chain.getStateProof(q.get('height') === null ? chain.height : q.get('height'));
    return send(res, r.ok ? 200 : 404, r);
  }
  if (p === '/api/chain/state') {
    const h = q.get('height') === null ? chain.height : q.get('height');
    const r = chain.getStateAt(h, {
      includeProducts: q.get('includeProducts') === '1',
      productId: q.get('productId') || undefined,
    });
    return send(res, r.ok ? 200 : 404, r);
  }

  /**
   * 回执里的区块高度以交易索引为准：提交瞬间的预执行回执可能携带出块前的高度，
   * 直接返回会让前端出现“提示区块 #A、溯源页显示 #B”的口径不一致。
   */
  function anchorReceipt(txHash, receipt) {
    if (!receipt) return receipt;
    const loc = chain.txLocation(txHash);
    return loc ? { ...receipt, blockIndex: loc.blockIndex, blockHash: loc.blockHash } : receipt;
  }

  /** 统一提交扩展交易并等待回执 */
  async function submitExtension(methodName, params, waitMs) {
    const submitted = chain.createAndSubmit({ method: methodName, params });
    if (!submitted.ok) return { status: 400, body: submitted };
    const deadline = Date.now() + Math.min(Number(waitMs || 8000), 20000);
    let receipt = null;
    while (Date.now() < deadline) {
      receipt = chain.getReceipt(submitted.txHash);
      if (receipt) {
        receipt = anchorReceipt(submitted.txHash, receipt);
        break;
      }
      await sleep(120);
    }
    return {
      status: 200,
      body: { ok: true, txHash: submitted.txHash, receipt: receipt || { ok: null, note: '交易已广播，等待共识出块' } },
    };
  }

  if (p === '/api/chain/governance' && method === 'POST') {
    const body = await readBody(req);
    if (!body.op) return send(res, 400, { ok: false, error: '缺少 op（contractRegister/Activate/Freeze/Deprecate/caRevoke）' });
    const r = await submitExtension(body.op, body.params || {}, body.waitMs);
    return send(res, r.status, r.body);
  }
  if (p === '/api/chain/oracle/submit' && method === 'POST') {
    const body = await readBody(req);
    if (!body.record) return send(res, 400, { ok: false, error: '缺少 record（签名过的权威数据）' });
    const r = await submitExtension('oracleSubmit', { record: body.record }, body.waitMs);
    return send(res, r.status, r.body);
  }
  if (p === '/api/chain/contract/call' && method === 'POST') {
    const body = await readBody(req);
    const r = await submitExtension('contractCall', { args: body.args || [] }, body.waitMs);
    return send(res, r.status, r.body);
  }

  if (p === '/api/chain/transaction' && method === 'POST') {
    const body = await readBody(req);
    if (!body.method) return send(res, 400, { ok: false, error: '缺少 method' });
    const submitted = chain.createAndSubmit({ method: body.method, params: body.params || {} });
    if (!submitted.ok) return send(res, 400, submitted);
    const waitMs = Math.min(Number(body.waitMs || 8000), 20000);
    const deadline = Date.now() + waitMs;
    let receipt = null;
    while (Date.now() < deadline) {
      receipt = chain.getReceipt(submitted.txHash);
      if (receipt) {
        receipt = anchorReceipt(submitted.txHash, receipt);
        break;
      }
      await sleep(120);
    }
    return send(res, 200, {
      ok: true,
      txHash: submitted.txHash,
      receipt: receipt || { ok: null, note: '交易已广播，等待共识出块' },
    });
  }

  if (p === '/api/chain/query/product') {
    const product = contract.queryProduct(chain.state, q.get('productId'));
    if (!product) return send(res, 404, { error: '商品不存在' });
    // 事件 seq 是合约内的全局事件序号（按业务事件计数），不等于所在区块高度；
    // 用交易索引 O(1) 回填真实的区块高度与区块哈希，前端/报告一律以 blockIndex 作为区块锚点。
    product.events = product.events.map(ev => {
      const loc = chain.txLocation(ev.txHash);
      return { ...ev, blockIndex: loc ? loc.blockIndex : null, blockHash: loc ? loc.blockHash : null };
    });
    return send(res, 200, product);
  }

  if (p === '/api/chain/query/products') return send(res, 200, contract.queryAll(chain.state));
  if (p === '/api/chain/query/stats') return send(res, 200, contract.queryStats(chain.state));

  if (p === '/api/chain/query/verify' && method === 'POST') {
    const body = await readBody(req);
    return send(res, 200, contract.verifyEvidence(chain.state, body.productId, body.eventSeq, body.data));
  }

  // ===== 节点间 P2P 接口 =====
  // 轻量状态交换：只返回高度与最新块哈希，供对账循环判断是否需要拉取区块（避免每次全量拉链）
  if (p === '/p2p/status') {
    return send(res, 200, {
      ok: true, nodeId, height: chain.height,
      latestHash: chain.latestBlock.hash,
      latestStateRoot: chain.latestBlock.stateRoot,
      prunedThrough: chain.snapshotStore.manifest.prunedThrough,
    });
  }
  if (p === '/p2p/tx' && method === 'POST') {
    const tx = await readBody(req);
    return send(res, 200, { ok: chain.receiveTransaction(tx) });
  }
  if (p === '/p2p/block' && method === 'POST') {
    const block = await readBody(req);
    return send(res, 200, chain.applyBlock(block));
  }
  // PBFT 三阶段投票消息统一入口（含异步到达缓冲）
  if (p === '/p2p/pbft' && method === 'POST') {
    const msg = await readBody(req);
    return send(res, 200, chain.receivePbftMessage(msg));
  }
  if (p === '/p2p/blocks') {
    // 区间同步：?from=<起始高度>&to=<结束高度>；不传参数时返回完整账本（兼容旧脚本）
    const total = chain.blocks.length;
    const hasRange = q.get('from') !== null || q.get('to') !== null;
    if (!hasRange) return send(res, 200, { total, blocks: chain.blocks });
    const from = Math.max(1, Number(q.get('from') || 1));
    const to = Math.min(total - 1, Number(q.get('to') || total - 1));
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      return send(res, 200, { total, from, to, blocks: [] });
    }
    return send(res, 200, { total, from, to, blocks: chain.blocks.slice(from, to + 1) });
  }

  return send(res, 404, { error: '未找到接口', path: p });
}

const requestHandler = (req, res) => {
  handle(req, res).catch(err => send(res, 500, { error: err.message }));
};
const server = tlsEnabled && serverOptions
  ? https.createServer(serverOptions, requestHandler)
  : http.createServer(requestHandler);

server.listen(self.port, '127.0.0.1', () => {
  console.log(`[联盟链节点] ${self.name} | ${self.roleLabel} | ${self.url} | 出块者索引=${chain.validatorIds.indexOf(nodeId)} | 传输=${transportMode}`);
});

// 共识循环：统一经 consensus 插件层调度（poa / pbft / async 可切换）
setInterval(() => {
  try {
    consensus.tick(chain, Date.now());
  } catch (e) { console.error(`[${nodeId}] 共识异常:`, e.message); }
}, config.blockIntervalMs || 1500);

// 对账同步循环：先交换轻量状态，只有落后时才按区间拉取缺失区块。
// 旧实现每 5 秒向每个 peer 拉取完整账本（800+ 块约 1.1 MB），空转流量大且随账本线性增长。
const SYNC_CHUNK = 500;

async function p2pFetch(url, pathname, timeoutMs = 2500) {
  const res = await netFetch(url + pathname, {
    headers: apiToken ? { 'x-node-token': apiToken } : {},
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function syncFromPeer(url) {
  const status = await p2pFetch(url, '/p2p/status');
  if (!status || !status.ok || Number(status.height) <= chain.height) return false;
  const from = chain.height + 1;
  const to = Math.min(Number(status.height), from + SYNC_CHUNK - 1);
  const data = await p2pFetch(url, `/p2p/blocks?from=${from}&to=${to}`, 5000);
  const list = Array.isArray(data.blocks) ? data.blocks : [];
  if (!list.length) return false;
  // 首块前序与本地区块不衔接（分叉或本地归档不一致）：回退全量账本校验
  if (list[0].prevHash !== chain.latestBlock.hash) {
    const full = await p2pFetch(url, '/p2p/blocks', 8000);
    const synced = chain.syncFrom(full.blocks);
    if (synced) console.log(`[${nodeId}] 前序不衔接，已全量对齐到高度 ${chain.height}`);
    return synced;
  }
  const synced = chain.syncFrom(chain.blocks.concat(list));
  if (synced) console.log(`[${nodeId}] 增量同步 ${list.length} 个区块 → 高度 ${chain.height}（来自 ${url}）`);
  return synced;
}

setInterval(async () => {
  for (const url of peers) {
    try { if (await syncFromPeer(url)) break; } catch (e) { /* 节点暂不可用，尝试下一个 */ }
  }
}, 5000);
