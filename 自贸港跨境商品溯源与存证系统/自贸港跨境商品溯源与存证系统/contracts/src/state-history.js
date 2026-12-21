/**
 * 历史状态树（按区块高度查询世界状态）
 *
 * 解决的痛点：原先 stateRoot 只存在于每个区块头，链上只有一个"当前值"，
 * 无法回答"第 30 个区块时这个商品是什么状态"这类审计问题。
 *
 * 设计：
 *  - 每提交一个区块，记录一条历史条目 { index, blockHash, stateRoot, timestamp, txCount, summary }；
 *  - 以条目摘要为叶子构造 Merkle 历史树，根为 historyRoot；
 *  - getStateAt(height) 通过"从创世回放至该高度"确定性重建完整世界状态（不落盘大快照），
 *    并返回该高度的 stateRoot 与 Merkle 存在性证明，校验方可独立复算；
 *  - 条目轻量持久化，节点重启后若历史树落后于本地账本自动补齐。
 *
 * 与共识状态解耦：历史树是账本派生的确定性只读视图，不参与 stateRoot 计算，
 * 因此已有账本的区块头无需任何迁移。
 */
const fs = require('fs');
const path = require('path');
const { sm3, canonical, hashObject, merkleRoot, merkleProof, verifyMerkleProof } = require('./crypto');
const { Transaction } = require('./models');
const contract = require('./contract');

const HISTORY_DIR = path.join(__dirname, '..', 'data', 'state-history');

/** 历史树叶：把高度、状态根、区块哈希绑定成一个可校验的承诺 */
function leafHash(entry) {
  return sm3(canonical({ index: entry.index, stateRoot: entry.stateRoot, blockHash: entry.blockHash }));
}

function summarize(state) {
  const products = Object.values(state.products || {});
  const byStatus = {};
  products.forEach(p => { byStatus[p.status] = (byStatus[p.status] || 0) + 1; });
  return {
    productCount: products.length,
    eventCount: state.eventCount,
    productIds: products.map(p => p.productId),
    byStatus,
  };
}

class StateHistory {
  constructor({ nodeId, nodeRoles, dataDir }) {
    this.nodeId = nodeId;
    this.nodeRoles = nodeRoles;
    this.dir = dataDir || HISTORY_DIR;
    fs.mkdirSync(this.dir, { recursive: true });
    this.file = path.join(this.dir, `history-${nodeId}.json`);
    this.entries = [];
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.file)) {
        const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (Array.isArray(d.entries)) this.entries = d.entries;
      }
    } catch (e) { this.entries = []; }
  }

  persist() {
    fs.writeFileSync(this.file, JSON.stringify({ nodeId: this.nodeId, entries: this.entries }, null, 2), 'utf8');
  }

  /** 由本地账本补齐历史条目（幂等），返回新增条目数 */
  rebuild(blocks) {
    let added = 0;
    const have = new Set(this.entries.map(e => e.index));
    for (let i = 0; i < blocks.length; i++) {
      if (have.has(i)) continue;
      const b = blocks[i];
      // 回放至该高度以获得状态摘要（创世块状态为空）
      let state = contract.emptyState();
      for (let k = 1; k <= i; k++) {
        blocks[k].transactions.forEach(raw => {
          try { contract.execute(state, Transaction.fromJSON(raw), this.nodeRoles); } catch (e) { /* 忽略非法交易 */ }
        });
      }
      this.entries.push({
        index: b.index,
        blockHash: b.hash,
        stateRoot: b.stateRoot,
        timestamp: b.timestamp,
        txCount: b.transactions.length,
        summary: summarize(state),
      });
      added++;
    }
    this.entries.sort((a, b) => a.index - b.index);
    if (added) this.persist();
    return added;
  }

  /** 单块追加（由 applyBlock 调用，避免每次全量回放） */
  append(block, state) {
    if (this.entries.some(e => e.index === block.index)) return;
    this.entries.push({
      index: block.index,
      blockHash: block.hash,
      stateRoot: block.stateRoot,
      timestamp: block.timestamp,
      txCount: block.transactions.length,
      summary: summarize(state),
    });
    this.entries.sort((a, b) => a.index - b.index);
    this.persist();
  }

  /** 历史 Merkle 树根：锚定全部高度的状态根 */
  historyRoot() {
    return merkleRoot(this.entries.map(leafHash));
  }

  /** 某高度状态根的 Merkle 存在性证明 */
  getStateProof(height) {
    const entry = this.entries.find(e => e.index === Number(height));
    if (!entry) return { ok: false, error: `历史高度 ${height} 不存在` };
    const leaves = this.entries.map(leafHash);
    const p = merkleProof(leaves, leafHash(entry));
    return {
      ok: true,
      height: entry.index,
      stateRoot: entry.stateRoot,
      blockHash: entry.blockHash,
      leaf: leafHash(entry),
      leafIndex: p.index,
      leafCount: p.leafCount,
      proof: p.proof,
      historyRoot: p.root,
      verified: verifyMerkleProof(p.leaf, p.proof, p.root),
      timestamp: entry.timestamp,
      txCount: entry.txCount,
    };
  }

  /** 独立校验一份历史状态证明 */
  verifyStateProof(height, stateRoot, blockHash, proof, historyRoot) {
    const leaf = sm3(canonical({ index: Number(height), stateRoot, blockHash }));
    return leaf === (proof.leaf || leaf) && verifyMerkleProof(leaf, proof.proof, historyRoot);
  }

  /**
   * 按区块高度查询完整世界状态：从创世确定性回放至该高度。
   * 返回 stateRoot 便于与区块头比对，附 proof 便于第三方独立校验。
   */
  getStateAt(blocks, height, opts = {}) {
    const h = Number(height);
    const block = blocks[h];
    if (!block) return { ok: false, error: `区块高度 ${h} 不存在` };
    let state = contract.emptyState();
    for (let k = 1; k <= h; k++) {
      blocks[k].transactions.forEach(raw => {
        contract.execute(state, Transaction.fromJSON(raw), this.nodeRoles);
      });
    }
    const computed = hashObject(state);
    const proof = this.getStateProof(h);
    return {
      ok: true,
      height: h,
      blockHash: block.hash,
      stateRoot: block.stateRoot,
      computedStateRoot: computed,
      consistent: computed === block.stateRoot,
      historyRoot: proof.historyRoot,
      proof: proof.ok ? proof.proof : [],
      proofVerified: proof.verified,
      summary: summarize(state),
      products: opts.includeProducts ? Object.values(state.products).map(p => ({
        productId: p.productId, name: p.name, status: p.status,
        eventCount: p.events.length, updatedAt: p.updatedAt,
      })) : undefined,
      product: opts.productId ? contract.queryProduct(state, opts.productId) : undefined,
    };
  }

  /** 状态根随时间的变化轨迹（审计视图） */
  timeline() {
    return this.entries.map(e => ({
      index: e.index, stateRoot: e.stateRoot, blockHash: e.blockHash,
      txCount: e.txCount, productCount: e.summary.productCount, eventCount: e.summary.eventCount,
    }));
  }
}

module.exports = { StateHistory, HISTORY_DIR, leafHash, summarize };
