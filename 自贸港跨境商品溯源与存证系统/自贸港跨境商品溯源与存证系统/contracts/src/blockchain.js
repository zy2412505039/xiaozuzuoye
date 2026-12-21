/**
 * 区块链核心：账本、状态机回放、共识出块、P2P 交易/区块广播与同步。
 * 支持三种可切换共识插件（注册表见 consensus.js）：
 *  - PoA-RoundRobin：按 index % N 轮值出块（简单、快）；
 *  - PBFT：三阶段投票（pre-prepare / prepare / commit）+ 3f+1 容错 + 视图切换；
 *  - async：简化异步，轮值出块不等待投票，靠出块者签名、状态根与对账同步最终一致（教学对比用）。
 * 三者共用「确定性执行 + 状态根校验」，所有节点回放区块重建一致的合约状态。
 */
const fs = require('fs');
const path = require('path');
const { Transaction, Block } = require('./models');
const { sm3, merkleRoot, merkleProof, verifyMerkleProof, hashObject, sign, verify } = require('./crypto');
const contract = require('./contract');
const { Extensions } = require('./extensions');
const oracle = require('./oracle');
const runtime = require('./contract-runtime');
const ca = require('./ca');
const { StateHistory } = require('./state-history');
const { SnapshotStore } = require('./snapshot');
const consensus = require('./consensus');

class Blockchain {
  constructor({ nodeId, keys, config, dataDir, broadcast, historyDir, skipDerived }) {
    this.nodeId = nodeId;
    this.keys = keys;
    this.config = config;
    this.validators = config.validators;
    this.nodeRoles = {};
    this.publicKeys = {};
    this.validatorUrls = {};
    this.validators.forEach(v => {
      this.nodeRoles[v.id] = v.role;
      this.publicKeys[v.id] = v.publicKey;
      this.validatorUrls[v.id] = v.url;
    });
    this.validatorIds = this.validators.map(v => v.id);
    this.broadcast = broadcast || (() => {});
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    this.dataFile = path.join(dataDir, `chain-${nodeId}.json`);
    this.mempool = new Map();
    this.blocks = [];
    this.state = contract.emptyState();
    this.receipts = {};
    // 交易哈希 -> 所在区块的索引：避免 /api/chain/tx、Merkle 证明、事件回填每次全链扫描
    this.txIndex = new Map();
    // ===== 共识配置 =====
    this.consensusMode = consensus.resolveMode(config).id; // 'poa' | 'pbft' | 'async'（插件注册表见 consensus.js）
    this.f = Math.floor((this.validatorIds.length - 1) / 3); // 可容忍的拜占庭节点数
    this.quorum = 2 * this.f + 1; // PBFT 法定票数
    this._viewOffset = 0; // 视图偏移；视图 = 链高度 + 偏移。只能由有效 NEW-VIEW 证书推进
    this.pbft = this.newPbftState();
    this.pendingVotes = []; // 阶段未就绪时暂存的 prepare/commit 票，就绪后重放
    this.lastCommitTime = Date.now(); // 最近一次区块提交时间，用于检测主节点失效
    // ===== 完整视图切换状态 =====
    this.checkpointInterval = config.checkpointInterval || 5; // 每 K 个区块生成一次检查点
    this.checkpoints = new Map(); // index -> { stateRoot, blockHash, votes: Map<voter, signature> }
    this.stableCheckpoint = null; // { index, stateRoot, blockHash, proof } 稳定检查点证书
    this.viewState = {
      mode: 'ACTIVE', // ACTIVE | VIEW_CHANGING
      targetView: null, // 正在切换到的目标视图
      lastActivity: Date.now(),
      votes: new Map(), // voter -> VIEW_CHANGE 消息（当前 targetView）
      newViewCert: null, // 最近一次被采纳的 NEW-VIEW 证据包摘要
      needCatchUp: false, // 新视图检查点高于本地高度，需状态同步
      rounds: 0, // 已完成的视图切换轮次
    };
    // ===== 扩展能力：CA 证书 / 合约生命周期 / 预言机 / 历史状态树 =====
    // 这些状态由账本确定性派生，独立于 contract.state，因此不改变 stateRoot 计算。
    this.certificates = {};
    this.validators.forEach(v => { if (v.certificate) this.certificates[v.id] = v.certificate; });
    this.ext = new Extensions({
      nodeId, config, publicKeys: this.publicKeys, certificates: this.certificates,
      quorum: this.quorum, sources: oracle.loadSources(),
    });
    this.history = new StateHistory({ nodeId, nodeRoles: this.nodeRoles, dataDir: historyDir });
    // ===== 状态快照与历史区块归档（账本剪枝存储层）=====
    this.snapshotInterval = config.snapshotInterval || (this.checkpointInterval * 2);
    this.snapshotStore = new SnapshotStore({
      nodeId, dataDir, archiveChunkSize: config.archiveChunkSize,
    });
    this.snapshotBase = null; // 启动时从快照恢复的基线；非空表示账本已是紧凑格式
    // 仅用于 syncFrom 校验候选链的临时实例：跳过扩展状态与历史树重建（O(n²) 会拖垮共识循环）
    this.skipDerived = !!skipDerived;
    this.load();
    // 创世块视为天然稳定检查点（无需证书）
    this.stableCheckpoint = {
      index: 0,
      stateRoot: this.blocks[0].stateRoot,
      blockHash: this.blocks[0].hash,
      proof: [],
    };
  }

  /** 初始化/重置 PBFT 单区块共识的易失状态（不持久化） */
  newPbftState() {
    return {
      phase: 'IDLE', // IDLE | PRE_PREPARED | PREPARED
      blockIndex: null,
      blockHash: null,
      candidate: null, // 待提交区块对象
      prePrepare: null, // { view, index, blockHash, producer, signature }
      prepares: new Map(), // nodeId -> signature
      commits: new Map(), // nodeId -> signature
      lastActivity: Date.now(),
      timeouts: 0,
    };
  }

  /** 当前视图：由链高度派生，保证各节点高度一致时视图天然一致 */
  get view() { return this.blocks.length + this._viewOffset; }

  /** 当前视图的主节点：view % N 轮值 */
  get primary() {
    return this.validatorIds[this.view % this.validatorIds.length];
  }
  get isPrimary() { return this.primary === this.nodeId; }

  genesis() {
    const validators = this.validatorIds;
    const genesis = {
      hash: '',
      index: 0,
      timestamp: '2026-01-01T00:00:00.000Z',
      transactions: [],
      prevHash: '0'.repeat(64),
      merkle: merkleRoot([]),
      stateRoot: hashObject(contract.emptyState()),
      producer: validators[0],
      signature: sm3('GENESIS:' + validators.join(',')),
    };
    genesis.hash = hashObject({
      index: genesis.index, timestamp: genesis.timestamp, transactions: genesis.transactions,
      prevHash: genesis.prevHash, merkle: genesis.merkle, stateRoot: genesis.stateRoot,
      producer: genesis.producer,
    });
    return genesis;
  }

  load() {
    let data = null;
    if (fs.existsSync(this.dataFile)) {
      try {
        data = JSON.parse(fs.readFileSync(this.dataFile, 'utf8'));
      } catch (e) {
        console.error(`[${this.nodeId}] 账本文件损坏，将从创世块重建:`, e.message);
      }
    }
    if (data && data.base) {
      // 紧凑账本：归档分片 + 增量区块重建完整 blocks（保持 blocks[i].index === i 的既有语义）
      const rebuilt = this.snapshotStore.rebuildBlocks(data.blocks);
      const snap = this.snapshotStore.load(data.base.snapshotIndex);
      if (rebuilt && snap && this.snapshotStore.verify(snap)) {
        this.blocks = rebuilt;
        this.snapshotBase = snap;
      } else {
        // 快照损坏时归档分片通常仍完好：仍按归档+增量重建全量账本，再走全量 replay
        console.warn(`[${this.nodeId}] 快照不可用，回退全量回放（归档 ${rebuilt ? '可用' : '不可用'}）`);
        this.blocks = rebuilt || (Array.isArray(data.blocks) ? data.blocks : []);
      }
    } else if (data && Array.isArray(data.blocks) && data.blocks.length > 0) {
      this.blocks = data.blocks;
    }
    if (this.blocks.length === 0) this.blocks = [this.genesis()];
    if (this.snapshotBase) {
      this.replayFromSnapshot();
      // 一致性兜底：快照恢复出的世界状态必须与最新区块头一致，否则退回全量回放
      if (hashObject(this.state) !== this.latestBlock.stateRoot) {
        console.warn(`[${this.nodeId}] 快照恢复状态与区块头不符，回退全量 replay`);
        this.snapshotBase = null;
        this.replay();
      }
    } else {
      this.replay();
    }
  }

  /** 紧凑格式落盘：只写快照高度之后的增量区块，历史区块保存在归档分片中 */
  persist() {
    const payload = this.snapshotBase
      ? {
          base: {
            snapshotIndex: this.snapshotBase.index,
            blockHash: this.snapshotBase.blockHash,
            stateRoot: this.snapshotBase.stateRoot,
            digest: this.snapshotBase.digest,
            archivedThrough: this.snapshotStore.manifest.prunedThrough,
          },
          blocks: this.blocks.filter(b => b.index > this.snapshotBase.index),
        }
      : { blocks: this.blocks };
    fs.writeFileSync(this.dataFile, JSON.stringify(payload, null, 2), 'utf8');
  }

  /** 构造一个用于试算/校验的扩展状态副本（与真实扩展状态隔离） */
  workingExtensions(fromState) {
    const e = new Extensions({
      nodeId: this.nodeId, config: this.config, publicKeys: this.publicKeys,
      certificates: this.certificates, quorum: this.quorum, sources: this.ext.sources,
    });
    if (fromState) e.state = JSON.parse(JSON.stringify(fromState));
    return e;
  }

  /** 从创世块回放全部交易，重建合约状态、交易收据与派生扩展状态 */
  replay() {
    let state = contract.emptyState();
    const receipts = {};
    const workExt = this.skipDerived ? null : this.workingExtensions();
    for (let i = 1; i < this.blocks.length; i++) {
      const b = this.blocks[i];
      for (const raw of b.transactions) {
        const tx = Transaction.fromJSON(raw);
        // 预言机断言校验器始终指向"截至当前这笔交易"的扩展状态，避免未来数据被提前采信
        if (workExt) contract.setAttestationChecker(d => workExt.hasAttestation(d));
        const result = contract.execute(state, tx, this.nodeRoles);
        receipts[raw.hash] = {
          txHash: raw.hash,
          ok: result.ok,
          error: result.error || null,
          event: result.event || null,
          extension: !!result.extension,
          blockIndex: b.index,
          blockHash: b.hash,
          timestamp: b.timestamp,
        };
        if (workExt && this.ext.isExtensionMethod(raw.method)) {
          workExt.apply(raw, { blockIndex: b.index, txHash: raw.hash });
        }
      }
    }
    this.state = state;
    this.receipts = receipts;
    this.rebuildTxIndex();
    if (workExt) {
      this.ext.state = workExt.state;
      this.history.rebuild(this.blocks);
    }
  }

  /** 重建交易索引（加载、回放、同步后调用），供查询接口 O(1) 定位交易所在区块 */
  rebuildTxIndex() {
    const index = new Map();
    for (const b of this.blocks) {
      for (const raw of b.transactions) {
        index.set(raw.hash, { blockIndex: b.index, blockHash: b.hash, tx: raw });
      }
    }
    this.txIndex = index;
    return index;
  }

  /** 按交易哈希定位区块（索引缺失时回退扫描，兼容旧账本加载路径） */
  txLocation(txHash) {
    const hit = this.txIndex && this.txIndex.get(txHash);
    if (hit) return hit;
    for (const b of this.blocks) {
      const tx = b.transactions.find(t => t.hash === txHash);
      if (tx) return { blockIndex: b.index, blockHash: b.hash, tx };
    }
    return null;
  }

  /**
   * 从已校验的快照基线恢复状态，只回放基线之后的增量区块。
   * 与 replay() 使用完全相同的执行顺序与扩展状态构造方式，因此结果确定且一致。
   */
  replayFromSnapshot() {
    const base = this.snapshotBase;
    let state = JSON.parse(JSON.stringify(base.state));
    const receipts = { ...(base.receipts || {}) };
    const workExt = this.skipDerived ? null : this.workingExtensions(base.extState);
    for (const b of this.blocks) {
      if (b.index <= base.index) continue;
      for (const raw of b.transactions) {
        const tx = Transaction.fromJSON(raw);
        if (workExt) contract.setAttestationChecker(d => workExt.hasAttestation(d));
        const result = contract.execute(state, tx, this.nodeRoles);
        receipts[raw.hash] = {
          txHash: raw.hash, ok: result.ok, error: result.error || null, event: result.event || null,
          extension: !!result.extension, blockIndex: b.index, blockHash: b.hash, timestamp: b.timestamp,
        };
        if (workExt && this.ext.isExtensionMethod(raw.method)) {
          workExt.apply(raw, { blockIndex: b.index, txHash: raw.hash });
        }
      }
    }
    this.state = state;
    this.receipts = receipts;
    this.rebuildTxIndex();
    if (workExt) {
      this.ext.state = workExt.state;
      this.history.rebuild(this.blocks);
    }
  }

  /**
   * 到间隔则落盘状态快照 + 归档历史区块，并把主账本切换为紧凑格式。
   * 可固化的前提是区块已被 ≥2f+1 张 COMMIT 票确认（applyBlock 已保证），
   * 稳定检查点证书是视图切换用的额外水位，不阻碍本地快照落盘。
   */
  maybeSnapshot() {
    const h = this.height;
    if (h < this.snapshotInterval) return null;
    if (this.snapshotStore.manifest.snapshots.some(s => s.index === h)) return null;
    const cap = h;
    const target = Math.floor(cap / this.snapshotInterval) * this.snapshotInterval;
    if (target <= 0) return null;
    if (this.snapshotStore.manifest.snapshots.some(s => s.index === target)) return null;
    const block = this.blocks[target];
    if (!block) return null;
    // 归档 [0..target] 全部历史区块（分片），作为历史状态树的存储出口
    const created = this.snapshotStore.archiveUpTo(target, this.blocks);
    if (this.snapshotStore.manifest.prunedThrough < target) return null;
    // 快照保存「截至 target 高度」的世界状态：从基线（若有）回放至 target，避免全量回放
    let snapState, snapExt, snapReceipts;
    if (this.snapshotBase && this.snapshotBase.index < target) {
      const saved = this.snapshotBase;
      // 用一次性试算实例从基线回放至 target
      const temp = this.workingExtensions(saved.extState);
      let st = JSON.parse(JSON.stringify(saved.state));
      const rc = { ...(saved.receipts || {}) };
      for (const b of this.blocks) {
        if (b.index <= saved.index || b.index > target) continue;
        for (const raw of b.transactions) {
          const tx = Transaction.fromJSON(raw);
          contract.setAttestationChecker(d => temp.hasAttestation(d));
          const r = contract.execute(st, tx, this.nodeRoles);
          rc[raw.hash] = { txHash: raw.hash, ok: r.ok, error: r.error || null, event: r.event || null,
            extension: !!r.extension, blockIndex: b.index, blockHash: b.hash, timestamp: b.timestamp };
          if (temp.isExtensionMethod(raw.method)) temp.apply(raw, { blockIndex: b.index, txHash: raw.hash });
        }
      }
      snapState = st; snapExt = temp.state; snapReceipts = rc;
    } else {
      let st = contract.emptyState();
      const temp = this.workingExtensions();
      const rc = {};
      for (const b of this.blocks) {
        if (b.index > target) break;
        for (const raw of b.transactions) {
          const tx = Transaction.fromJSON(raw);
          contract.setAttestationChecker(d => temp.hasAttestation(d));
          const r = contract.execute(st, tx, this.nodeRoles);
          rc[raw.hash] = { txHash: raw.hash, ok: r.ok, error: r.error || null, event: r.event || null,
            extension: !!r.extension, blockIndex: b.index, blockHash: b.hash, timestamp: b.timestamp };
          if (temp.isExtensionMethod(raw.method)) temp.apply(raw, { blockIndex: b.index, txHash: raw.hash });
        }
      }
      snapState = st; snapExt = temp.state; snapReceipts = rc;
    }
    // 恢复全局预言机校验器到本节点真实扩展状态（上面的试算实例只是临时副本）
    contract.setAttestationChecker(d => this.ext.hasAttestation(d));
    if (hashObject(snapState) !== block.stateRoot) return null; // 快照状态必须能被区块头验证
    const snap = this.snapshotStore.capture({
      index: target, block, state: snapState, extState: snapExt, receipts: snapReceipts,
    });
    this.snapshotBase = snap;
    this.persist(); // 立即切换为紧凑账本
    console.log(`[${this.nodeId}] 状态快照 #${target} 已落盘，新增归档分片 ${created.length} 个，账本切换为紧凑格式`);
    return snap;
  }

  /** 存储层只读视图（快照 / 归档 / 剪枝水位） */
  storageView() {
    const v = this.snapshotStore.view(this.dataFile);
    return {
      ...v,
      snapshotInterval: this.snapshotInterval,
      checkpointInterval: this.checkpointInterval,
      height: this.height,
      baseIndex: this.snapshotBase ? this.snapshotBase.index : null,
      fastLoad: !!this.snapshotBase,
      incrementalBlocks: this.snapshotBase ? this.blocks.filter(b => b.index > this.snapshotBase.index).length : this.blocks.length,
    };
  }

  get height() { return this.blocks.length - 1; }
  get latestBlock() { return this.blocks[this.blocks.length - 1]; }

  /** 接收来自业务后端 / 同级节点的交易，验签后进入交易池并广播 */
  submitTransaction(txObj) {
    const tx = Transaction.fromJSON(txObj);
    if (!tx.isValid()) return { ok: false, error: '交易签名无效' };
    if (!this.nodeRoles[tx.caller]) return { ok: false, error: '交易发起方不是授权联盟节点' };
    // 扩展交易入池前预检：多签/CA 证书、预言机签名、WASM 沙箱与冻结状态
    if (this.ext.isExtensionMethod(tx.method)) {
      const probe = this.workingExtensions(this.ext.state);
      const r = probe.apply(tx.toJSON(), { blockIndex: this.blocks.length, txHash: tx.hash() });
      if (!r.ok) return { ok: false, error: `扩展交易预检失败：${r.error}` };
    }
    const hash = tx.hash();
    this.mempool.set(hash, tx.toJSON());
    this.broadcast('/p2p/tx', tx.toJSON());
    return { ok: true, txHash: hash };
  }

  /**
   * 本节点下一笔交易的 nonce：严格单调递增（毫秒时间戳与「账本历史最大 nonce + 1」取大者）。
   * 早期演示数据用 Date.now()+随机数，可能出现同一节点 nonce 倒序；改为单调后新交易的
   * 排序与去重语义更清晰（防重放仍由交易哈希 receipts 去重保证）。
   */
  nextNonce() {
    if (!this._nonceSeq) {
      let max = 0;
      for (const b of this.blocks) for (const t of b.transactions || []) {
        if (t.caller === this.nodeId && typeof t.nonce === 'number' && t.nonce > max) max = t.nonce;
      }
      this._nonceSeq = max;
    }
    const next = Math.max(this._nonceSeq + 1, Date.now());
    this._nonceSeq = next;
    return next;
  }

  /** 节点把本地业务请求包装成一笔由自己签名的交易 */
  createAndSubmit({ method, params }) {
    const tx = Transaction.create({
      contract: 'traceability',
      method,
      params,
      caller: this.nodeId,
      nonce: this.nextNonce(),
      keys: this.keys,
    });
    return this.submitTransaction(tx.toJSON());
  }

  receiveTransaction(txObj) {
    const tx = Transaction.fromJSON(txObj);
    if (!tx.isValid()) return false;
    if (!this.nodeRoles[tx.caller]) return false;
    if (this.ext.isExtensionMethod(tx.method)) {
      const probe = this.workingExtensions(this.ext.state);
      if (!probe.apply(tx.toJSON(), { blockIndex: this.blocks.length, txHash: tx.hash() }).ok) return false;
    }
    const hash = tx.hash();
    if (this.receipts[hash] || this.mempool.has(hash)) return false;
    this.mempool.set(hash, tx.toJSON());
    return true;
  }

  /** 按确定性规则打包交易池并构造候选区块（不签名、不上链，PoA 与 PBFT 复用） */
  buildCandidateBlock(index, producer) {
    const sorted = Array.from(this.mempool.values()).sort((a, b) => {
      const ka = `${a.timestamp}|${a.hash}`;
      const kb = `${b.timestamp}|${b.hash}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    const working = contract.cloneState(this.state);
    const workingExt = this.workingExtensions(this.ext.state);
    const accepted = [];
    for (const raw of sorted) {
      // 扩展交易先做确定性试算，失效（如多签/验签/冻结）的直接剔除，避免污染共识区块
      if (this.ext.isExtensionMethod(raw.method)) {
        const r = workingExt.apply(raw, { blockIndex: index, txHash: raw.hash });
        if (!r.ok) { this.mempool.delete(raw.hash); continue; }
      }
      contract.setAttestationChecker(d => workingExt.hasAttestation(d));
      contract.execute(working, Transaction.fromJSON(raw), this.nodeRoles);
      accepted.push(raw);
    }
    return {
      sorted: accepted,
      stateRoot: hashObject(working),
      block: {
        index,
        transactions: accepted,
        prevHash: this.latestBlock.hash,
        stateRoot: hashObject(working),
        producer,
      },
    };
  }

  /** 轮值出块模式（poa / async 插件共用）：检查是否轮到自己出块；是则打包、签名、广播 */
  maybeProduceBlock() {
    if (this.consensusMode !== 'poa' && this.consensusMode !== 'async') return null;
    if (this.mempool.size === 0) return null;
    const index = this.blocks.length;
    const expected = this.validatorIds[index % this.validatorIds.length];
    if (expected !== this.nodeId) return null;

    const candidate = this.buildCandidateBlock(index, this.nodeId);
    const block = Block.create({ index, ...candidate.block, keys: this.keys });
    const applied = this.applyBlock(block.toJSON());
    if (applied.ok) {
      this.mempool.clear();
      this.broadcast('/p2p/block', block.toJSON());
    }
    return applied;
  }

  // ==================== 检查点与完整视图切换 ====================

  /** 检查点投票签名载荷：绑定高度/状态根/区块哈希/投票人 */
  checkpointPayload(index, stateRoot, blockHash, voter) {
    return { type: 'CHECKPOINT', index, stateRoot, blockHash, voter };
  }
  signCheckpoint(index, stateRoot, blockHash) {
    return sign(this.checkpointPayload(index, stateRoot, blockHash, this.nodeId), this.keys.privateKey);
  }
  checkCheckpointVote(index, stateRoot, blockHash, voter, signature) {
    if (!this.publicKeys[voter]) return false;
    return verify(this.checkpointPayload(index, stateRoot, blockHash, voter), signature, this.publicKeys[voter]);
  }

  /** VIEW-CHANGE 签名载荷：绑定目标视图、检查点、已 prepared 证明摘要 */
  viewChangePayload(newView, cpIndex, cpRoot, preparedRoot, voter) {
    return { type: 'VIEW_CHANGE', newView, cpIndex, cpRoot, preparedRoot, voter };
  }
  /** NEW-VIEW 签名载荷：绑定目标视图、检查点、VIEW-CHANGE 证书摘要 */
  newViewPayload(view, cpIndex, cpRoot, certRoot, producer) {
    return { type: 'NEW_VIEW', view, cpIndex, cpRoot, certRoot, producer };
  }

  /** 证据集摘要：让签名绑定完整证据包，任何增删都会被验签发现 */
  static preparedDigest(prepared) {
    return hashObject((prepared || []).map(p => ({ view: p.view, index: p.index, blockHash: p.blockHash })));
  }
  static certDigest(cert) {
    return hashObject((cert || []).map(c => ({ voter: c.voter, newView: c.newView, signature: c.signature })));
  }

  primaryForView(view) { return this.validatorIds[view % this.validatorIds.length]; }

  /** 校验检查点证书：创世块为天然稳定点，其余需 ≥2f+1 个合法签名且不得与本地账本冲突 */
  validateCheckpointCert(cp) {
    if (!cp || typeof cp.index !== 'number') return false;
    if (cp.index === 0) return cp.blockHash === this.blocks[0].hash;
    const local = this.blocks[cp.index];
    if (local && (local.hash !== cp.blockHash || local.stateRoot !== cp.stateRoot)) return false;
    if (!Array.isArray(cp.proof) || cp.proof.length < this.quorum) return false;
    const voters = new Set();
    for (const v of cp.proof) {
      if (!v || voters.has(v.voter) || !this.checkCheckpointVote(cp.index, cp.stateRoot, cp.blockHash, v.voter, v.signature)) return false;
      voters.add(v.voter);
    }
    return voters.size >= this.quorum;
  }

  /** 校验 prepared 证明：pre-prepare 主节点签名 + ≥2f+1 个 prepare 票 */
  validatePreparedProof(p) {
    if (!p || typeof p.index !== 'number' || !p.blockHash || !p.prePrepare) return false;
    if (!this.checkVote('PRE_PREPARE', p.view, p.index, p.blockHash, p.prePrepare.producer, p.prePrepare.signature)) return false;
    if (this.primaryForView(p.view) !== p.prePrepare.producer) return false;
    if (!Array.isArray(p.prepares) || p.prepares.length < this.quorum) return false;
    const voters = new Set();
    for (const v of p.prepares) {
      if (!v || voters.has(v.voter) || !this.checkVote('PREPARE', p.view, p.index, p.blockHash, v.voter, v.signature)) return false;
      voters.add(v.voter);
    }
    return voters.size >= this.quorum;
  }

  /** 出块后按间隔广播 CHECKPOINT 票，达到法定人数即固化稳定检查点 */
  maybeCheckpoint(block) {
    if (block.index === 0 || block.index % this.checkpointInterval !== 0) return null;
    const { index, stateRoot, hash: blockHash } = block;
    let entry = this.checkpoints.get(index);
    if (!entry) {
      entry = { stateRoot, blockHash, votes: new Map() };
      this.checkpoints.set(index, entry);
    }
    const signature = this.signCheckpoint(index, stateRoot, blockHash);
    entry.votes.set(this.nodeId, signature);
    this.broadcast('/p2p/pbft', {
      kind: 'CHECKPOINT', index, stateRoot, blockHash, voter: this.nodeId, signature,
    });
    return this.tryStabilizeCheckpoint(index);
  }

  onCheckpoint(msg) {
    if (!this.checkCheckpointVote(msg.index, msg.stateRoot, msg.blockHash, msg.voter, msg.signature)) {
      return { ok: false, error: '检查点票签名无效' };
    }
    const local = this.blocks[msg.index];
    if (local && (local.hash !== msg.blockHash || local.stateRoot !== msg.stateRoot)) {
      return { ok: false, error: '检查点与本地账本不一致' };
    }
    let entry = this.checkpoints.get(msg.index);
    if (!entry) {
      entry = { stateRoot: msg.stateRoot, blockHash: msg.blockHash, votes: new Map() };
      this.checkpoints.set(msg.index, entry);
    }
    entry.votes.set(msg.voter, msg.signature);
    const stable = this.tryStabilizeCheckpoint(msg.index);
    return { ok: true, votes: entry.votes.size, stable: !!stable };
  }

  /** ≥2f+1 个合法 CHECKPOINT 票 → 稳定检查点，抬高水位 */
  tryStabilizeCheckpoint(index) {
    const entry = this.checkpoints.get(index);
    if (!entry || entry.votes.size < this.quorum) return null;
    const proof = Array.from(entry.votes, ([voter, signature]) => ({ voter, signature }));
    const stable = { index, stateRoot: entry.stateRoot, blockHash: entry.blockHash, proof };
    if (!this.stableCheckpoint || index > this.stableCheckpoint.index) {
      this.stableCheckpoint = stable;
      console.log(`[${this.nodeId}] 稳定检查点 #${index} 已固化（${proof.length} 票，水位=${index}）`);
    }
    return stable;
  }

  /** 导出本轮已 prepared 的证明，视图切换时保证不丢弃已达成法定人数的请求 */
  collectPreparedProofs() {
    const p = this.pbft;
    if (!p.candidate || p.prepares.size < this.quorum || !p.prePrepare) return [];
    return [{
      view: p.prePrepare.view, index: p.blockIndex, blockHash: p.blockHash,
      prePrepare: p.prePrepare,
      prepares: Array.from(p.prepares, ([voter, signature]) => ({ voter, signature })),
    }];
  }

  /** 从证书汇总需在新视图重放的 prepared 证明（同一序号取最高视图） */
  mergePreparedProofs(cert) {
    const byIndex = new Map();
    for (const vc of cert) {
      for (const p of (vc.prepared || [])) {
        if (!this.validatePreparedProof(p)) continue;
        const prev = byIndex.get(p.index);
        if (!prev || p.view > prev.view) byIndex.set(p.index, p);
      }
    }
    return Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
  }

  /** 构造自己的 VIEW-CHANGE 票：稳定检查点证书 + prepared 证明 + SM2 签名 */
  buildViewChange(newView) {
    const cp = this.stableCheckpoint;
    const prepared = this.collectPreparedProofs();
    const preparedRoot = Blockchain.preparedDigest(prepared);
    const signature = sign(
      this.viewChangePayload(newView, cp.index, cp.stateRoot, preparedRoot, this.nodeId),
      this.keys.privateKey,
    );
    return { kind: 'VIEW_CHANGE', newView, voter: this.nodeId, signature, checkpoint: cp, prepared };
  }

  validateViewChange(msg) {
    if (!msg || msg.kind !== 'VIEW_CHANGE') return '消息类型不符';
    if (typeof msg.newView !== 'number' || msg.newView < 1) return '目标视图无效';
    if (!this.publicKeys[msg.voter]) return '投票人非联盟成员';
    const cp = msg.checkpoint;
    if (!this.validateCheckpointCert(cp)) return '检查点证书无效或不足法定人数';
    const preparedRoot = Blockchain.preparedDigest(msg.prepared);
    if (!verify(this.viewChangePayload(msg.newView, cp.index, cp.stateRoot, preparedRoot, msg.voter), msg.signature, this.publicKeys[msg.voter])) {
      return 'VIEW-CHANGE 签名无效';
    }
    if (!Array.isArray(msg.prepared)) return 'prepared 证明格式无效';
    for (const p of msg.prepared) if (!this.validatePreparedProof(p)) return 'prepared 证明无效';
    return null;
  }

  /** 进入/推进视图切换：放弃本轮共识（交易保留在交易池），广播带证据的 VIEW-CHANGE */
  enterViewChange(targetView, now) {
    const vs = this.viewState;
    vs.mode = 'VIEW_CHANGING';
    vs.targetView = targetView;
    vs.lastActivity = now;
    vs.votes = new Map();
    vs.rounds++;
    this.pbft = this.newPbftState();
    this.pbft.lastActivity = now;
    this.pendingVotes = [];
    // 重置主节点静默计时器，给新视图留出出块窗口，避免切换完成后立刻再次超时
    this.lastCommitTime = now;
    const msg = this.buildViewChange(targetView);
    vs.votes.set(this.nodeId, msg);
    console.warn(`[${this.nodeId}] 发起视图切换 → view=${targetView}，新主节点=${this.primaryForView(targetView)}（检查点 #${msg.checkpoint.index}）`);
    this.broadcast('/p2p/pbft', msg);
    this.tryIssueNewView();
    return { ok: true, targetView, votes: vs.votes.size, mode: vs.mode };
  }

  /** 收到 VIEW-CHANGE：严格验签 + 证书校验；够票的新主节点签发 NEW-VIEW */
  onViewChange(msg) {
    const err = this.validateViewChange(msg);
    if (err) return { ok: false, error: err };
    const vs = this.viewState;
    if (msg.newView < this.view) return { ok: false, error: '目标视图已过期' };
    if (vs.mode === 'ACTIVE' && msg.newView > this.view) this.enterViewChange(msg.newView, Date.now());
    if (vs.mode !== 'VIEW_CHANGING' || msg.newView !== vs.targetView) {
      return { ok: true, ignored: true, targetView: vs.targetView };
    }
    vs.votes.set(msg.voter, msg);
    if (msg.checkpoint && msg.checkpoint.index > this.stableCheckpoint.index) this.stableCheckpoint = msg.checkpoint;
    this.tryIssueNewView();
    return { ok: true, votes: vs.votes.size, quorum: this.quorum, targetView: vs.targetView };
  }

  /** 新视图主节点收集 ≥2f+1 个合法 VIEW-CHANGE 后签发 NEW-VIEW 证据包 */
  tryIssueNewView() {
    const vs = this.viewState;
    if (vs.mode !== 'VIEW_CHANGING' || vs.votes.size < this.quorum) return null;
    const view = vs.targetView;
    if (this.primaryForView(view) !== this.nodeId) return null;
    const cert = Array.from(vs.votes.values());
    const cps = cert.map(c => c.checkpoint).filter(c => this.validateCheckpointCert(c));
    const checkpoint = cps.reduce((best, c) => (!best || c.index > best.index ? c : best), this.stableCheckpoint);
    const prepared = this.mergePreparedProofs(cert);
    const certRoot = Blockchain.certDigest(cert);
    const signature = sign(
      this.newViewPayload(view, checkpoint.index, checkpoint.stateRoot, certRoot, this.nodeId),
      this.keys.privateKey,
    );
    const msg = { kind: 'NEW_VIEW', view, producer: this.nodeId, signature, viewChangeCert: cert, checkpoint, prepared };
    console.log(`[${this.nodeId}] 签发 NEW-VIEW 证据包 view=${view} | VIEW-CHANGE ${cert.length} 票 | 检查点 #${checkpoint.index} | 重放 prepared ${prepared.length} 条`);
    this.broadcast('/p2p/pbft', msg);
    return this.onNewView(msg);
  }

  /** 校验并采纳 NEW-VIEW：证书规模/逐票签名/检查点证书/主节点签名全部通过才推进视图 */
  onNewView(msg) {
    if (!msg || msg.kind !== 'NEW_VIEW') return { ok: false, error: '消息类型不符' };
    const view = msg.view;
    if (view <= this.view) return { ok: false, error: 'NEW-VIEW 视图不高于当前视图' };
    if (this.primaryForView(view) !== msg.producer) return { ok: false, error: '签发者非该视图主节点' };
    const cert = msg.viewChangeCert;
    if (!Array.isArray(cert) || cert.length < this.quorum) return { ok: false, error: 'VIEW-CHANGE 证书不足法定人数' };
    const voters = new Set();
    for (const vc of cert) {
      if (vc.newView !== view || voters.has(vc.voter)) return { ok: false, error: '证书含重复或不匹配的票' };
      voters.add(vc.voter);
      const err = this.validateViewChange(vc);
      if (err) return { ok: false, error: '证书内 VIEW-CHANGE 无效：' + err };
    }
    if (voters.size < this.quorum) return { ok: false, error: '证书有效票数不足' };
    if (!this.validateCheckpointCert(msg.checkpoint)) return { ok: false, error: 'NEW-VIEW 检查点证书无效' };
    const certRoot = Blockchain.certDigest(cert);
    if (!verify(this.newViewPayload(view, msg.checkpoint.index, msg.checkpoint.stateRoot, certRoot, msg.producer), msg.signature, this.publicKeys[msg.producer])) {
      return { ok: false, error: 'NEW-VIEW 主节点签名无效' };
    }
    if (!Array.isArray(msg.prepared)) return { ok: false, error: 'prepared 重放集格式无效' };
    for (const p of msg.prepared) if (!this.validatePreparedProof(p)) return { ok: false, error: 'prepared 重放证明无效' };

    // 唯一允许修改 _viewOffset 的入口：必须持有 ≥2f+1 票的可验证证据包
    this._viewOffset = view - this.blocks.length;
    if (msg.checkpoint.index > this.stableCheckpoint.index) this.stableCheckpoint = msg.checkpoint;
    const vs = this.viewState;
    vs.mode = 'ACTIVE';
    vs.targetView = null;
    vs.votes = new Map();
    vs.newViewCert = {
      view, producer: msg.producer, votes: cert.length,
      checkpoint: msg.checkpoint.index, prepared: msg.prepared.length, certRoot,
    };
    vs.needCatchUp = msg.checkpoint.index > this.height;
    vs.lastActivity = Date.now();
    this.lastCommitTime = Date.now(); // 新视图起始静默窗口
    this.pbft = this.newPbftState();
    this.pendingVotes = [];
    console.log(`[${this.nodeId}] NEW-VIEW 已采纳 → view=${this.view}，主节点=${this.primary}${vs.needCatchUp ? '（需状态同步）' : ''}`);
    return { ok: true, view: this.view, primary: this.primary, prepared: msg.prepared.length };
  }

  // ==================== PBFT 三阶段共识 ====================

  /** 投票消息签名载荷：绑定类型/视图/高度/投票人/区块哈希，防止重放与伪造 */
  votePayload(type, view, index, blockHash, voter) {
    return { type, view, index, blockHash, voter };
  }

  signVote(type, view, index, blockHash) {
    return sign(this.votePayload(type, view, index, blockHash, this.nodeId), this.keys.privateKey);
  }

  checkVote(type, view, index, blockHash, voter, signature) {
    if (!this.publicKeys[voter]) return false;
    return verify(this.votePayload(type, view, index, blockHash, voter), signature, this.publicKeys[voter]);
  }

  /** PRIMARY：发起 pre-prepare，把候选区块广播给所有 backup */
  maybeStartPbft() {
    if (this.consensusMode !== 'pbft') return null;
    if (this.viewState.mode !== 'ACTIVE') return null; // 视图切换期间不得发起共识
    if (this.mempool.size === 0) return null;
    if (this.pbft.phase !== 'IDLE') return null; // 上一轮未结束
    if (!this.isPrimary) return null;
    const index = this.blocks.length;
    const candidate = this.buildCandidateBlock(index, this.nodeId);
    const block = Block.create({ index, ...candidate.block, keys: this.keys });
    const blockObj = block.toJSON();
    const blockHash = blockObj.hash;

    this.pbft = this.newPbftState();
    this.pbft.phase = 'PRE_PREPARED';
    this.pbft.blockIndex = index;
    this.pbft.blockHash = blockHash;
    this.pbft.candidate = blockObj;
    this.pbft.prePrepare = {
      view: this.view, index, blockHash, producer: this.nodeId,
      signature: this.signVote('PRE_PREPARE', this.view, index, blockHash),
    };
    // primary 在 pre-prepare 阶段视为已投 prepare，并且必须把这一票广播出去。
    // 否则备份节点最多只能收到 N-2 张 prepare 票；当恰好 f 个节点掉线时
    // 在线票数 = quorum，主节点能凑够而备份节点永远差一票，容错能力会从 f 退化成 f-1。
    this.pbft.prepares.set(this.nodeId, this.signVote('PREPARE', this.view, index, blockHash));
    this.broadcast('/p2p/pbft', {
      kind: 'PRE_PREPARE', ...this.pbft.prePrepare, block: blockObj,
    });
    this.broadcast('/p2p/pbft', {
      kind: 'PREPARE', view: this.view, index, blockHash,
      voter: this.nodeId, signature: this.pbft.prepares.get(this.nodeId),
    });
    return { ok: true, action: 'PRE_PREPARE', index, blockHash };
  }

  /** BACKUP：收到 pre-prepare，校验主节点签名与区块合法性后进入 prepared 投票 */
  onPrePrepare(msg) {
    if (this.consensusMode !== 'pbft') return { ok: false, error: '非 PBFT 模式' };
    if (msg.view < this.view) return { ok: false, error: `视图过期 本节点=${this.view} 收到=${msg.view}` };
    // 视图只能由有效 NEW-VIEW 证据包推进，禁止凭一条 pre-prepare 无证据跟随
    if (msg.view > this.view) return { ok: false, error: '收到更高视图的 pre-prepare，但缺少 NEW-VIEW 证据包' };
    const expectedPrimary = this.validatorIds[msg.view % this.validatorIds.length];
    if (msg.producer !== expectedPrimary) return { ok: false, error: 'producer 非该视图主节点' };
    if (!this.checkVote('PRE_PREPARE', msg.view, msg.index, msg.blockHash, msg.producer, msg.signature)) {
      return { ok: false, error: 'pre-prepare 主节点签名无效' };
    }
    const block = Block.fromJSON(msg.block);
    if (block.hash() !== msg.blockHash) return { ok: false, error: '区块哈希与 pre-prepare 不一致' };
    // 复用 applyBlock 的校验逻辑，但不落盘：先做完整验签与状态根校验
    const validation = this.validateBlock(block.toJSON(), { skipRotation: true });
    if (!validation.ok) return validation;

    this.pbft = this.newPbftState();
    this.pbft.phase = 'PRE_PREPARED';
    this.pbft.blockIndex = msg.index;
    this.pbft.blockHash = msg.blockHash;
    this.pbft.candidate = msg.block;
    this.pbft.prePrepare = {
      view: msg.view, index: msg.index, blockHash: msg.blockHash,
      producer: msg.producer, signature: msg.signature,
    };
    this.pbft.prepares.set(this.nodeId, this.signVote('PREPARE', this.view, msg.index, msg.blockHash));
    // 广播自己的 prepare 票
    this.broadcast('/p2p/pbft', {
      kind: 'PREPARE', view: this.view, index: msg.index, blockHash: msg.blockHash,
      voter: this.nodeId, signature: this.pbft.prepares.get(this.nodeId),
    });
    this.flushPendingVotes(); // 重放先于 pre-prepare 到达的 prepare/commit
    this.tryCommitIfQuorum();
    return { ok: true, phase: this.pbft.phase, prepares: this.pbft.prepares.size };
  }

  /** 收到 prepare 票：验签后计数，达到法定票数进入 PREPARED 并广播 commit */
  onPrepare(msg) {
    if (this.pbft.phase !== 'PRE_PREPARED') return { ok: false, error: '未处于 pre-prepared 阶段' };
    if (msg.view !== this.view || msg.index !== this.pbft.blockIndex || msg.blockHash !== this.pbft.blockHash) {
      return { ok: false, error: 'prepare 票与当前共识不匹配' };
    }
    if (this.pbft.prepares.has(msg.voter)) return { ok: true, duplicate: true };
    if (!this.checkVote('PREPARE', msg.view, msg.index, msg.blockHash, msg.voter, msg.signature)) {
      return { ok: false, error: 'prepare 票签名无效' };
    }
    this.pbft.prepares.set(msg.voter, msg.signature);
    this.pbft.lastActivity = Date.now();
    if (this.pbft.prepares.size >= this.quorum && this.pbft.phase === 'PRE_PREPARED') {
      this.pbft.phase = 'PREPARED';
      this.pbft.commits.set(this.nodeId, this.signVote('COMMIT', this.view, msg.index, msg.blockHash));
      this.broadcast('/p2p/pbft', {
        kind: 'COMMIT', view: this.view, index: msg.index, blockHash: msg.blockHash,
        voter: this.nodeId, signature: this.pbft.commits.get(this.nodeId),
      });
    }
    this.tryCommitIfQuorum();
    return { ok: true, phase: this.pbft.phase, prepares: this.pbft.prepares.size, commits: this.pbft.commits.size };
  }

  /** 收到 commit 票：验签后计数，达到法定票数则提交区块并切换视图 */
  onCommit(msg) {
    if (!['PRE_PREPARED', 'PREPARED'].includes(this.pbft.phase)) return { ok: false, error: '未处于投票阶段' };
    if (msg.view !== this.view || msg.index !== this.pbft.blockIndex || msg.blockHash !== this.pbft.blockHash) {
      return { ok: false, error: 'commit 票与当前共识不匹配' };
    }
    if (this.pbft.commits.has(msg.voter)) return { ok: true, duplicate: true };
    if (!this.checkVote('COMMIT', msg.view, msg.index, msg.blockHash, msg.voter, msg.signature)) {
      return { ok: false, error: 'commit 票签名无效' };
    }
    this.pbft.commits.set(msg.voter, msg.signature);
    this.pbft.lastActivity = Date.now();
    this.tryCommitIfQuorum();
    return { ok: true, phase: this.pbft.phase, commits: this.pbft.commits.size };
  }

  /** 检查是否已收集足够 commit 票（≥2f+1），是则落盘并推进视图 */
  tryCommitIfQuorum() {
    if (this.pbft.commits.size < this.quorum) return null;
    if (!this.pbft.candidate) return null;
    const blockHash = this.pbft.blockHash;
    const index = this.pbft.blockIndex;
    const applied = this.applyBlock(this.pbft.candidate, { skipRotation: true });
    if (applied.ok) {
      this.mempool.clear();
      console.log(`[${this.nodeId}] PBFT 区块 #${index} 已提交 | view=${this.view} | prepare=${this.pbft.prepares.size} commit=${this.pbft.commits.size} (quorum=${this.quorum}) | ${blockHash.slice(0, 12)}`);
      this.pbft = this.newPbftState();
      this.pendingVotes = [];
      // 视图 = 链高度 + 偏移，区块落盘后高度+1，视图自动推进，主节点随之轮换
    }
    return applied;
  }

  /**
   * PBFT 消息统一入口。异步网络中 prepare/commit 可能早于本节点的 pre-prepare 到达，
   * 此时暂存到 pendingVotes，待阶段就绪后重放，保证各节点最终收敛到同一票数。
   */
  receivePbftMessage(msg) {
    if (!msg || !msg.kind) return { ok: false, error: '消息格式无效' };
    if (msg.kind === 'CHECKPOINT') return this.onCheckpoint(msg);
    if (msg.kind === 'VIEW_CHANGE') return this.onViewChange(msg);
    if (msg.kind === 'NEW_VIEW') return this.onNewView(msg);
    if (msg.kind === 'PRE_PREPARE') return this.onPrePrepare(msg);
    // PREPARE / COMMIT：阶段未就绪则暂存
    const neededPhase = msg.kind === 'PREPARE' ? 'PRE_PREPARED' : 'PREPARED';
    const phaseOrder = { IDLE: 0, PRE_PREPARED: 1, PREPARED: 2 };
    const eligible = ['PRE_PREPARED', 'PREPARED'].includes(this.pbft.phase)
      && msg.view === this.view
      && msg.index === this.pbft.blockIndex
      && msg.blockHash === this.pbft.blockHash;
    if (!eligible) {
      // 阶段落后于消息（还没收到 pre-prepare）时暂存；其余不匹配直接丢弃
      if (phaseOrder[this.pbft.phase] < phaseOrder[neededPhase]) {
        this.pendingVotes.push({ ...msg });
        return { ok: true, pending: true };
      }
      return { ok: false, error: '消息与当前共识阶段不匹配' };
    }
    const result = msg.kind === 'PREPARE' ? this.onPrepare(msg) : this.onCommit(msg);
    this.flushPendingVotes();
    return result;
  }

  /** 阶段推进后重放暂存的票 */
  flushPendingVotes() {
    if (!['PRE_PREPARED', 'PREPARED'].includes(this.pbft.phase)) return;
    const remaining = [];
    for (const msg of this.pendingVotes) {
      if (msg.view !== this.view || msg.index !== this.pbft.blockIndex || msg.blockHash !== this.pbft.blockHash) continue;
      if (msg.kind === 'PREPARE' && this.pbft.phase === 'PRE_PREPARED') this.onPrepare(msg);
      else if (msg.kind === 'COMMIT') this.onCommit(msg);
      else remaining.push(msg);
    }
    this.pendingVotes = remaining;
  }

  /**
   * 超时触发视图切换（完整 PBFT）：
   *  1) 本轮共识卡住（有 pre-prepare 迟迟未提交），或交易池堆积但无新区块（主节点失效）；
   *  2) 目标视图 = 当前视图+1，广播带 SM2 签名 + 检查点证书 + prepared 证明的 VIEW-CHANGE；
   *  3) 新视图主节点收齐 ≥2f+1 票后签发 NEW-VIEW 证据包，全网验证通过才推进视图；
   *  4) 若切换过程本身超时（新主节点也失效），目标视图再 +1 重试。
   * 空闲网络（无待处理交易、无进行中共识）不会换主，避免无意义视图漂移。
   */
  maybeViewChange(now) {
    if (this.consensusMode !== 'pbft') return null;
    const timeoutMs = this.config.viewChangeTimeoutMs || 6000;
    const vs = this.viewState;
    if (vs.mode === 'VIEW_CHANGING') {
      if (now - vs.lastActivity < timeoutMs) return null;
      return this.enterViewChange(vs.targetView + 1, now);
    }
    const consensusStalled = this.pbft.phase !== 'IDLE' && now - this.pbft.lastActivity >= timeoutMs;
    const primarySilent = this.mempool.size > 0 && now - this.lastCommitTime >= timeoutMs;
    if (!consensusStalled && !primarySilent) return null;
    this.pbft.timeouts++;
    return this.enterViewChange(this.view + 1, now);
  }

  /**
   * 纯校验一个区块（不改账本）：高度、前序哈希、验签、状态根。
   * opts.skipRotation：PBFT 下主节点由视图决定，跳过 index%N 轮值检查。
   */
  validateBlock(blockObj, opts = {}) {
    const block = Block.fromJSON(blockObj);
    if (block.index !== this.blocks.length) {
      return { ok: false, error: `区块高度不匹配：期望 ${this.blocks.length}，收到 ${block.index}` };
    }
    if (block.prevHash !== this.latestBlock.hash) {
      return { ok: false, error: '前序哈希不匹配' };
    }
    const producerPub = this.publicKeys[block.producer];
    if (!block.isValid(this.validatorIds, producerPub, opts)) {
      return { ok: false, error: '区块验签失败（Merkle根/出块者/交易签名不合法）' };
    }
    const working = contract.cloneState(this.state);
    const workingExt = this.workingExtensions(this.ext.state);
    let extError = null;
    for (const raw of block.transactions) {
      if (this.ext.isExtensionMethod(raw.method)) {
        const r = workingExt.apply(raw, { blockIndex: block.index, txHash: raw.hash });
        if (!r.ok) { extError = r.error; break; }
      }
      contract.setAttestationChecker(d => workingExt.hasAttestation(d));
      contract.execute(working, Transaction.fromJSON(raw), this.nodeRoles);
    }
    if (extError) return { ok: false, error: `区块含非法扩展交易：${extError}` };
    if (hashObject(working) !== block.stateRoot) {
      return { ok: false, error: '状态根校验失败，区块被拒绝' };
    }
    return { ok: true, block };
  }

  /** 校验并追加一个来自网络的区块 */
  applyBlock(blockObj, opts = {}) {
    const validated = this.validateBlock(blockObj, opts);
    if (!validated.ok) return validated;
    const block = validated.block;
    const blockObj2 = block.toJSON();
    this.blocks.push(blockObj2);
    this.replay();
    block.transactions.forEach(t => this.mempool.delete(t.hash));
    this.persist();
    this.lastCommitTime = Date.now();
    this.history.append(blockObj2, this.state);
    this.maybeCheckpoint(blockObj2);
    this.maybeSnapshot();
    return { ok: true, block: blockObj2 };
  }

  /** 与主链最长的节点对齐 */
  syncFrom(blocks) {
    if (!Array.isArray(blocks) || blocks.length <= this.blocks.length) return false;
    // 逐个校验候选链
    const test = new Blockchain({
      nodeId: this.nodeId, keys: this.keys, config: this.config,
      dataDir: path.join(this.dataDir, '_verify'), broadcast: () => {},
      historyDir: path.join(this.dataDir, '_verify', 'history'), skipDerived: true,
    });
    test.blocks = blocks;
    try {
      test.replay();
      for (let i = 1; i < blocks.length; i++) {
        const b = Block.fromJSON(blocks[i]);
        // PBFT 模式主节点由视图决定，不能按 index%N 轮值校验（否则落后节点永远无法同步）
        if (!b.isValid(this.validatorIds, this.publicKeys[b.producer], { skipRotation: this.consensusMode === 'pbft' })) return false;
        if (i > 1 && b.prevHash !== blocks[i - 1].hash) return false;
      }
    } catch (e) {
      return false;
    }
    // 候选链若只是本地链的延续（同期前序一致），保留快照基线走增量回放；
    // 只有真正的分叉才丢弃快照、回退全量账本格式。
    const extendsLocal = this.blocks.length > 0
      && blocks[this.blocks.length - 1]
      && blocks[this.blocks.length - 1].hash === this.latestBlock.hash;
    this.blocks = blocks;
    if (!extendsLocal) this.snapshotBase = null;
    if (this.snapshotBase) this.replayFromSnapshot();
    else this.replay();
    this.persist();
    // 同步不走 applyBlock，若不重置静默计时器，maybeViewChange 会立刻把
    // "刚追上进度"误判成主节点失效，触发 VIEW-CHANGE 票风暴与视图漂移。
    this.lastCommitTime = Date.now();
    this.viewState.lastActivity = Date.now();
    this.pbft.lastActivity = Date.now();
    return true;
  }

  getReceipt(txHash) {
    return this.receipts[txHash] || null;
  }

  /**
   * 生成某笔交易的 Merkle 存在性证明。
   * 除了 proof[] 与 root，还附带锚定信息：root 出自哪个区块、区块哈希与出块者签名，
   * 校验方可先验证区块头可信（区块哈希 = 区块载荷哈希、签名可验），
   * 再用 proof 重算 root 是否与区块头中的 merkle 一致，形成完整的信任链：
   *   交易 → Merkle 根 → 区块头 → 出块者签名 → 联盟成员公钥。
   */
  getTransactionProof(txHash) {
    // 交易索引直接给出所在区块，避免每笔证明都全链扫描
    const loc = this.txLocation(txHash);
    const block = loc ? this.blocks[loc.blockIndex] : null;
    if (!block || block.index !== loc.blockIndex) {
      return { ok: false, error: '交易不在本地账本中（可能尚未出块或哈希错误）', txHash };
    }
    const hashes = block.transactions.map(t => t.hash);
    const proof = merkleProof(hashes, txHash);
    if (!proof) return { ok: false, error: '交易不在本地账本中（可能尚未出块或哈希错误）', txHash };
    return {
      ok: true,
      txHash,
      blockIndex: block.index,
      blockHash: block.hash,
      blockHeader: {
        index: block.index,
        timestamp: block.timestamp,
        prevHash: block.prevHash,
        merkle: block.merkle,
        stateRoot: block.stateRoot,
        producer: block.producer,
        signature: block.signature,
        txCount: block.transactions.length,
      },
      merkleRoot: block.merkle,
      leaf: proof.leaf,
      leafIndex: proof.index,
      leafCount: proof.leafCount,
      proof: proof.proof,
      verified: verifyMerkleProof(proof.leaf, proof.proof, block.merkle),
    };
  }

  chainInfo() {
    return {
      chainName: this.config.chainName,
      chainId: this.config.chainId,
      nodeId: this.nodeId,
      height: this.height,
      latestHash: this.latestBlock.hash,
      latestStateRoot: this.latestBlock.stateRoot,
      prunedThrough: this.snapshotStore.manifest.prunedThrough,
      peers: this.validatorUrls,
      validators: this.validators.map(v => ({
        id: v.id, name: v.name, role: v.role, roleLabel: v.roleLabel, url: v.url,
        isSelf: v.id === this.nodeId,
      })),
      consensus: this.config.consensus,
      consensusMode: this.consensusMode,
      consensusPlugin: consensus.describe(this.consensusMode),
      mempoolSize: this.mempool.size,
      extensions: {
        digest: this.ext.digest(),
        quorum: this.quorum,
        ca: {
          issuer: this.config.ca && this.config.ca.issuer,
          certificates: Object.keys(this.certificates).length,
          revoked: this.ext.state.caRevocations.slice(),
        },
        contracts: {
          active: this.ext.state.contracts.active,
          versions: Object.keys(this.ext.state.contracts.versions).length,
          sandboxResults: this.ext.state.contracts.sandboxResults.length,
          lifecycle: this.ext.state.contracts.lifecycle.length,
        },
        oracle: {
          sources: Object.keys(this.ext.sources).length,
          records: Object.keys(this.ext.state.oracleRecords).length,
        },
      },
      stateHistory: {
        entries: this.history.entries.length,
        historyRoot: this.history.historyRoot(),
        latestIndex: this.history.entries.length ? this.history.entries[this.history.entries.length - 1].index : 0,
      },
      storage: this.storageView(),
      pbft: this.consensusMode === 'pbft' ? {
        view: this.view,
        primary: this.primary,
        isPrimary: this.isPrimary,
        f: this.f,
        quorum: this.quorum,
        phase: this.pbft.phase,
        prepares: this.pbft.prepares.size,
        commits: this.pbft.commits.size,
        viewChanges: this.pbft.timeouts,
        viewState: {
          mode: this.viewState.mode,
          targetView: this.viewState.targetView,
          votes: this.viewState.votes.size,
          rounds: this.viewState.rounds,
          needCatchUp: this.viewState.needCatchUp,
          newViewCert: this.viewState.newViewCert,
        },
        checkpoint: {
          interval: this.checkpointInterval,
          stableIndex: this.stableCheckpoint.index,
          stableRoot: this.stableCheckpoint.stateRoot,
          proofSize: this.stableCheckpoint.proof.length,
        },
      } : null,
    };
  }

  /** 视图切换证据包详情（供节点 API 与前端展示） */
  /** 扩展能力完整只读视图：CA / 合约生命周期 / WASM 沙箱 / 预言机 */
  extensionView() { return this.ext.view(); }

  /** CA 证书清单及各证书当前校验结论 */
  caView() {
    const root = this.config.ca && this.config.ca.publicKey;
    return {
      issuer: (this.config.ca && this.config.ca.issuer) || null,
      chainId: this.config.chainId,
      quorum: this.quorum,
      revoked: this.ext.state.caRevocations.slice(),
      certificates: Object.values(this.certificates).map(c => ({
        serial: c.serial, nodeId: c.nodeId, role: c.role, roleLabel: c.roleLabel,
        issuedAt: c.issuedAt, expiresAt: c.expiresAt,
        check: root ? ca.verifyCertificate(c, root, this.config.chainId, Date.now(), this.ext.state.caRevocations) : { ok: false, reason: '未配置根 CA' },
      })),
    };
  }

  /** 预言机数据源与已上链断言 */
  oracleView() {
    return {
      sources: Object.values(this.ext.sources).map(s => ({ id: s.id, name: s.name, scopes: s.scopes, revoked: !!s.revoked })),
      recordCount: Object.keys(this.ext.state.oracleRecords).length,
      records: Object.values(this.ext.state.oracleRecords),
      bySubject: this.ext.state.oracleBySubject,
    };
  }

  /** 按高度查询历史世界状态（确定性回放 + 历史树证明） */
  getStateAt(height, opts) { return this.history.getStateAt(this.blocks, height, opts); }
  getStateProof(height) { return this.history.getStateProof(height); }
  historyTimeline() {
    return { entries: this.history.entries.length, historyRoot: this.history.historyRoot(), timeline: this.history.timeline() };
  }

  /** 视图切换证据包详情（供节点 API 与前端展示） */
  viewChangeEvidence() {
    const vs = this.viewState;
    return {
      nodeId: this.nodeId,
      view: this.view,
      primary: this.primary,
      f: this.f,
      quorum: this.quorum,
      mode: vs.mode,
      targetView: vs.targetView,
      rounds: vs.rounds,
      needCatchUp: vs.needCatchUp,
      newViewCert: vs.newViewCert,
      stableCheckpoint: { ...this.stableCheckpoint },
      checkpointInterval: this.checkpointInterval,
      pendingViewChanges: Array.from(vs.votes.values()).map(v => ({
        voter: v.voter,
        newView: v.newView,
        checkpoint: v.checkpoint.index,
        checkpointProof: v.checkpoint.proof.length,
        prepared: v.prepared.length,
      })),
      collectedCheckpoints: Array.from(this.checkpoints.entries()).map(([index, e]) => ({
        index, votes: e.votes.size, stable: index === this.stableCheckpoint.index,
      })),
    };
  }
}

module.exports = Blockchain;
