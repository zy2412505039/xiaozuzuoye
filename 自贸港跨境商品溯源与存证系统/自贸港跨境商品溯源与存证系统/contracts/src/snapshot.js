/**
 * 状态快照与历史区块归档（账本剪枝存储层）
 *
 * 解决的痛点：原先每个节点把全量区块写进一个 chain-<nodeId>.json，
 * CHECKPOINT 只是 PBFT 共识里的证书概念，没有落盘成状态快照；
 * 链越长，启动时的全量回放和账本文件都线性膨胀。
 *
 * 设计（与共识状态解耦，不改变 stateRoot 与区块头格式）：
 *  1. 每 snapshotInterval 个区块，把该高度的世界状态、扩展状态、交易收据
 *     持久化成 snapshot-<index>.json，附带可独立复算的 digest；
 *  2. 被快照覆盖的历史区块按 archiveChunkSize 分片写入 archive-<from>-<to>.json，
 *     作为历史状态树的真实存储出口，可按需读回；
 *  3. 主账本文件改为紧凑格式 { base, blocks }，只保留快照高度之后的增量区块；
 *     节点启动时从归档分片 + 增量重建完整 blocks，并从快照恢复状态（跳过全量回放），
 *     最后用 stateRoot 做一致性校验，校验失败自动回退全量 replay。
 *  4. manifest.json 记录全部快照/归档分片索引与剪枝水位，供链浏览器展示。
 *
 * 确定性：快照内容全部由账本派生，digest 覆盖 state/扩展状态/收据数量，
 * 篡改或损坏的快照不会被采纳。
 */
const fs = require('fs');
const path = require('path');
const { sm3, canonical, hashObject } = require('./crypto');

const SNAPSHOT_VERSION = 1;

class SnapshotStore {
  constructor({ nodeId, dataDir, archiveChunkSize }) {
    this.nodeId = nodeId;
    this.dir = path.join(dataDir, 'snapshots', nodeId);
    fs.mkdirSync(this.dir, { recursive: true });
    this.manifestFile = path.join(this.dir, 'manifest.json');
    this.archiveChunkSize = Math.max(1, Number(archiveChunkSize) || 20);
    this.manifest = { nodeId, version: SNAPSHOT_VERSION, snapshots: [], archives: [], prunedThrough: -1 };
    this.loadManifest();
  }

  loadManifest() {
    try {
      if (fs.existsSync(this.manifestFile)) {
        const m = JSON.parse(fs.readFileSync(this.manifestFile, 'utf8'));
        if (m.version === SNAPSHOT_VERSION && Array.isArray(m.snapshots) && Array.isArray(m.archives)) {
          this.manifest = m;
        }
      }
    } catch (e) { /* 损坏则从空清单重建 */ }
  }

  saveManifest() {
    fs.writeFileSync(this.manifestFile, JSON.stringify(this.manifest, null, 2), 'utf8');
  }

  fileOf(kind, index) { return path.join(this.dir, `${kind}-${index}.json`); }

  /** 快照摘要：把高度、区块头、状态、扩展状态、收据数量绑成一个承诺 */
  static digestOf(s) {
    return sm3(canonical({
      version: SNAPSHOT_VERSION, index: s.index, blockHash: s.blockHash, stateRoot: s.stateRoot,
      stateDigest: hashObject(s.state), extDigest: sm3(canonical(s.extState || {})),
      receiptCount: Object.keys(s.receipts || {}).length,
    }));
  }

  /** 独立校验快照：摘要可复算 + 状态哈希与该高度区块头 stateRoot 一致 */
  verify(snap) {
    if (!snap || snap.version !== SNAPSHOT_VERSION || typeof snap.index !== 'number') return false;
    if (snap.digest !== SnapshotStore.digestOf(snap)) return false;
    if (!snap.state || !snap.blockHash || !snap.stateRoot) return false;
    return hashObject(snap.state) === snap.stateRoot;
  }

  load(index) {
    try {
      const f = this.fileOf('snapshot', Number(index));
      if (!fs.existsSync(f)) return null;
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch (e) { return null; }
  }

  latest() {
    const list = this.manifest.snapshots;
    return list.length ? this.load(list[list.length - 1].index) : null;
  }

  /** 落盘一个高度的状态快照 */
  capture({ index, block, state, extState, receipts }) {
    const snap = {
      version: SNAPSHOT_VERSION,
      nodeId: this.nodeId,
      index,
      blockHash: block.hash,
      stateRoot: block.stateRoot,
      timestamp: block.timestamp,
      state: JSON.parse(JSON.stringify(state)),
      extState: JSON.parse(JSON.stringify(extState || {})),
      receipts: JSON.parse(JSON.stringify(receipts || {})),
      createdAt: new Date().toISOString(),
    };
    snap.digest = SnapshotStore.digestOf(snap);
    fs.writeFileSync(this.fileOf('snapshot', index), JSON.stringify(snap), 'utf8');
    this.manifest.snapshots = this.manifest.snapshots.filter(s => s.index !== index);
    this.manifest.snapshots.push({
      index, blockHash: snap.blockHash, stateRoot: snap.stateRoot,
      digest: snap.digest, file: path.basename(this.fileOf('snapshot', index)),
      createdAt: snap.createdAt,
    });
    this.manifest.snapshots.sort((a, b) => a.index - b.index);
    this.saveManifest();
    return snap;
  }

  /**
   * 把 [0..upTo] 中尚未归档的区块写成连续分片，幂等可重复调用。
   * 只有被快照覆盖的区块才归档（保守水位，保证任何时刻都能完整重建账本）。
   */
  archiveUpTo(upTo, blocks) {
    const start = this.manifest.prunedThrough + 1;
    if (upTo < start) return [];
    const created = [];
    let from = start;
    while (from <= upTo) {
      const to = Math.min(from + this.archiveChunkSize - 1, upTo);
      const slice = blocks.filter(b => b.index >= from && b.index <= to);
      if (slice.length !== to - from + 1) break; // 区块缺失，留待下次
      const file = `archive-${from}-${to}.json`;
      fs.writeFileSync(path.join(this.dir, file), JSON.stringify({ from, to, blocks: slice }), 'utf8');
      this.manifest.archives.push({ from, to, count: slice.length, file });
      created.push({ from, to, count: slice.length, file });
      this.manifest.prunedThrough = to;
      from = to + 1;
    }
    if (created.length) this.saveManifest();
    return created;
  }

  /** 从归档分片读回 [0..prunedThrough] 的完整历史区块 */
  archivedBlocks() {
    const out = [];
    for (const a of this.manifest.archives) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(this.dir, a.file), 'utf8'));
        if (Array.isArray(d.blocks)) out.push(...d.blocks);
      } catch (e) { return null; } // 分片损坏 → 无法安全重建
    }
    const expected = this.manifest.prunedThrough + 1;
    return out.length === expected ? out : null;
  }

  /** 完整账本重建：归档分片 + 紧凑账本中的增量区块 */
  rebuildBlocks(increments) {
    const archived = this.archivedBlocks();
    if (archived === null) return null;
    return archived.concat(increments || []);
  }

  /** 按高度惰性读取归档中的某个区块（供历史状态查询按需加载） */
  getBlock(index) {
    const a = this.manifest.archives.find(x => index >= x.from && index <= x.to);
    if (!a) return null;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(this.dir, a.file), 'utf8'));
      return d.blocks.find(b => b.index === Number(index)) || null;
    } catch (e) { return null; }
  }

  /** 只读摘要：供 /api/chain/storage 与链浏览器展示 */
  view(ledgerFile) {
    let ledgerBytes = 0;
    try { ledgerBytes = fs.statSync(ledgerFile).size; } catch (e) { /* 尚未落盘 */ }
    let archiveBytes = 0;
    this.manifest.archives.forEach(a => {
      try { archiveBytes += fs.statSync(path.join(this.dir, a.file)).size; } catch (e) { /* 忽略 */ }
    });
    return {
      nodeId: this.nodeId,
      version: SNAPSHOT_VERSION,
      snapshotCount: this.manifest.snapshots.length,
      latestSnapshot: this.manifest.snapshots.length ? this.manifest.snapshots[this.manifest.snapshots.length - 1] : null,
      archiveShards: this.manifest.archives.length,
      archivedBlocks: this.manifest.prunedThrough + 1,
      prunedThrough: this.manifest.prunedThrough,
      archiveChunkSize: this.archiveChunkSize,
      ledgerBytes,
      archiveBytes,
      compact: this.manifest.archives.length > 0,
      snapshots: this.manifest.snapshots,
      archives: this.manifest.archives,
    };
  }
}

module.exports = { SnapshotStore, SNAPSHOT_VERSION };
