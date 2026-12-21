/**
 * 扩展执行器：把 CA 多签、合约版本化/WASM 沙箱、预言机、历史状态树
 * 统一接入区块链的确定性回放，且不改动 contract.state 与 stateRoot 计算。
 *
 * 关键设计：扩展状态由「账本中的交易 + 区块高度」确定性派生，
 * 与 receipts 一样在 replay / validateBlock / applyBlock 中按相同顺序重建，
 * 因此所有诚实节点得到完全一致的扩展状态；digest() 供节点间比对审计。
 */
const { sm3, canonical } = require('./crypto');
const ca = require('./ca');
const oracle = require('./oracle');
const runtime = require('./contract-runtime');

const GOVERNANCE_METHODS = new Set([
  'contractRegister', 'contractActivate', 'contractFreeze', 'contractDeprecate', 'caRevoke',
]);
const EXTENSION_METHODS = new Set([...GOVERNANCE_METHODS, 'oracleSubmit', 'contractCall']);

class Extensions {
  constructor({ nodeId, config, publicKeys, certificates, quorum, sources }) {
    this.nodeId = nodeId;
    this.config = config;
    this.publicKeys = publicKeys || {};
    this.certificates = certificates || {};
    this.quorum = quorum || 1;
    this.sources = sources || oracle.loadSources();
    this.rootPublicKey = (config.ca && config.ca.publicKey) || null;
    this.chainId = config.chainId;
    this.state = Extensions.emptyState();
  }

  static emptyState() {
    return {
      contracts: runtime.emptyRegistry(),
      oracleRecords: {},      // digest -> record
      oracleBySubject: {},    // subjectId -> [digest]
      caRevocations: [],      // 被吊销的证书 serial
      log: [],                // 扩展操作审计日志
    };
  }

  isExtensionMethod(method) { return EXTENSION_METHODS.has(method); }

  /** 校验治理操作的多签（含证书有效性、吊销列表） */
  checkMultiSig(op, params, signatures) {
    // 多签载荷覆盖除 signatures 自身之外的全部参数，避免签名与签名列表循环依赖
    const payload = { ...params };
    delete payload.signatures;
    return ca.verifyMultiSig(op, payload, signatures, this.quorum, this.publicKeys, this.certificates, {
      rootPublicKey: this.rootPublicKey,
      chainId: this.chainId,
      revoked: this.state.caRevocations,
    });
  }

  /**
   * 应用一笔扩展交易。返回 { ok, error, kind, detail }。
   * 业务交易（非扩展方法）直接返回 ignored，不影响任何状态。
   */
  apply(tx, ctx) {
    const method = tx.method;
    if (!this.isExtensionMethod(method)) return { ok: true, ignored: true };
    const params = tx.params || {};
    const c = { blockIndex: ctx.blockIndex, txHash: ctx.txHash || tx.hash, signers: [] };

    if (GOVERNANCE_METHODS.has(method)) {
      const ms = this.checkMultiSig(method, params, params.signatures);
      if (!ms.ok) return { ok: false, error: `治理多签校验失败：${ms.reason}${ms.problems.length ? '（' + ms.problems.join('；') + '）' : ''}` };
      c.signers = ms.signers;
      if (method === 'caRevoke') {
        const serial = params.serial;
        const cert = Object.values(this.certificates).find(x => x.serial === serial);
        if (!cert) return { ok: false, error: `证书序列号 ${serial} 不存在` };
        if (this.state.caRevocations.includes(serial)) return { ok: false, error: '证书已被吊销' };
        this.state.caRevocations.push(serial);
        this.state.log.push({ op: method, serial, nodeId: cert.nodeId, at: c.blockIndex, signers: ms.signers, txHash: c.txHash });
        return { ok: true, kind: 'ca', detail: { serial, nodeId: cert.nodeId, signers: ms.signers } };
      }
      const checked = runtime.validateGovernance(method, params, this.state.contracts, c.blockIndex);
      if (!checked.ok) return { ok: false, error: checked.error };
      runtime.applyGovernance(this.state.contracts, method, params, checked, c);
      return { ok: true, kind: 'governance', detail: { op: method, version: checked.key, signers: ms.signers } };
    }

    if (method === 'oracleSubmit') {
      const record = params.record;
      const vr = oracle.verifyOracleRecord(record, this.sources);
      if (!vr.ok) return { ok: false, error: `预言机数据校验失败：${vr.reason}` };
      if (this.state.oracleRecords[vr.digest]) return { ok: false, error: '权威数据重复提交（重放被拒绝）' };
      this.state.oracleRecords[vr.digest] = {
        ...record, digest: vr.digest, source: vr.source,
        blockIndex: c.blockIndex, txHash: c.txHash,
      };
      const sid = record.subjectId;
      if (!this.state.oracleBySubject[sid]) this.state.oracleBySubject[sid] = [];
      this.state.oracleBySubject[sid].push(vr.digest);
      this.state.log.push({ op: method, digest: vr.digest, sourceId: record.sourceId, claim: record.claim, subjectId: sid, at: c.blockIndex });
      return { ok: true, kind: 'oracle', detail: { digest: vr.digest, source: vr.source, claim: record.claim } };
    }

    if (method === 'contractCall') {
      const out = runtime.applyContractCall(this.state.contracts, params, {
        ...c, gasLimit: params.gasLimit || this.config.gasLimit,
      });
      if (!out.ok) return { ok: false, error: out.error };
      this.state.log.push({ op: method, version: out.version, engine: out.engine, result: out.result, at: c.blockIndex, txHash: c.txHash });
      return { ok: true, kind: 'sandbox', detail: out };
    }

    return { ok: true, ignored: true };
  }

  /** 从账本全量重建扩展状态（节点启动 / 测试用） */
  replay(blocks) {
    this.state = Extensions.emptyState();
    const results = [];
    for (let i = 0; i < blocks.length; i++) {
      for (const raw of blocks[i].transactions) {
        const r = this.apply(raw, { blockIndex: blocks[i].index, txHash: raw.hash });
        results.push({ index: blocks[i].index, method: raw.method, ...r });
      }
    }
    return results;
  }

  /** 扩展状态摘要：节点间可比对，用于确认扩展视图一致 */
  digest() {
    return sm3(canonical({
      contracts: runtime.registryDigest(this.state.contracts),
      oracleCount: Object.keys(this.state.oracleRecords).length,
      oracleDigests: Object.keys(this.state.oracleRecords).sort(),
      caRevocations: this.state.caRevocations.slice().sort(),
      logCount: this.state.log.length,
    }));
  }

  /** 供 API/前端使用的完整只读视图 */
  view() {
    return {
      nodeId: this.nodeId,
      digest: this.digest(),
      quorum: this.quorum,
      ca: {
        issuer: this.config.ca && this.config.ca.issuer,
        chainId: this.chainId,
        certificates: Object.keys(this.certificates).length,
        revoked: this.state.caRevocations,
      },
      contracts: runtime.registryView(this.state.contracts),
      oracle: {
        sources: Object.values(this.sources).map(s => ({ id: s.id, name: s.name, scopes: s.scopes, revoked: !!s.revoked })),
        recordCount: Object.keys(this.state.oracleRecords).length,
        records: Object.values(this.state.oracleRecords),
        bySubject: this.state.oracleBySubject,
      },
      log: this.state.log,
    };
  }

  /** 查询某主体已上链的权威断言（供业务联动） */
  attestations(subjectId) {
    const digests = this.state.oracleBySubject[subjectId] || [];
    return digests.map(d => this.state.oracleRecords[d]);
  }

  hasAttestation(digest) {
    return !!this.state.oracleRecords[digest];
  }
}

module.exports = { Extensions, EXTENSION_METHODS, GOVERNANCE_METHODS };
