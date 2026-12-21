/**
 * 链上数据结构定义：交易(Transaction) 与 区块(Block)
 */
const { canonical, sm3, hashObject, merkleRoot, sign, verify } = require('./crypto');

/**
 * 交易：一次对溯源合约的调用。
 * caller 为提交该交易的联盟节点 ID，节点用自己的私钥签名。
 * signature 覆盖除 signature/hash 之外的全部字段。
 */
class Transaction {
  constructor({ contract, method, params, caller, nonce, timestamp, publicKey, signature }) {
    this.contract = contract;
    this.method = method;
    this.params = params || {};
    this.caller = caller;
    this.nonce = nonce;
    this.timestamp = timestamp;
    this.publicKey = publicKey;
    this.signature = signature;
  }

  /** 被签名的载荷（不含签名本身） */
  signingPayload() {
    return {
      contract: this.contract,
      method: this.method,
      params: this.params,
      caller: this.caller,
      nonce: this.nonce,
      timestamp: this.timestamp,
      publicKey: this.publicKey,
    };
  }

  hash() {
    return hashObject(this.signingPayload());
  }

  static create({ contract, method, params, caller, nonce, keys }) {
    const tx = new Transaction({
      contract,
      method,
      params: params || {},
      caller,
      nonce,
      timestamp: new Date().toISOString(),
      publicKey: keys.publicKey,
    });
    tx.signature = sign(tx.signingPayload(), keys.privateKey);
    return tx;
  }

  /** 验签 + 基本字段校验 */
  isValid() {
    if (!this.contract || !this.method || !this.caller) return false;
    if (typeof this.nonce !== 'number') return false;
    if (!this.signature || !this.publicKey) return false;
    return verify(this.signingPayload(), this.signature, this.publicKey);
  }

  toJSON() {
    return {
      hash: this.hash(),
      contract: this.contract,
      method: this.method,
      params: this.params,
      caller: this.caller,
      nonce: this.nonce,
      timestamp: this.timestamp,
      publicKey: this.publicKey,
      signature: this.signature,
    };
  }

  static fromJSON(obj) {
    return new Transaction(obj);
  }
}

/**
 * 区块：包含若干交易，由 PoA 轮值出块节点签名。
 */
class Block {
  constructor({ index, timestamp, transactions, prevHash, merkle, stateRoot, producer, signature }) {
    this.index = index;
    this.timestamp = timestamp;
    this.transactions = transactions || [];
    this.prevHash = prevHash;
    this.merkle = merkle;
    this.stateRoot = stateRoot;
    this.producer = producer;
    this.signature = signature;
  }

  signingPayload() {
    return {
      index: this.index,
      timestamp: this.timestamp,
      transactions: this.transactions,
      prevHash: this.prevHash,
      merkle: this.merkle,
      stateRoot: this.stateRoot,
      producer: this.producer,
    };
  }

  hash() {
    return hashObject(this.signingPayload());
  }

  static create({ index, transactions, prevHash, stateRoot, producer, keys }) {
    const txs = transactions.map(t => t.toJSON ? t.toJSON() : t);
    const merkle = merkleRoot(txs.map(t => t.hash));
    const block = new Block({
      index,
      timestamp: new Date().toISOString(),
      transactions: txs,
      prevHash,
      merkle,
      stateRoot,
      producer,
    });
    block.signature = sign(block.signingPayload(), keys.privateKey);
    return block;
  }

  /**
   * 校验：Merkle 根、出块者成员资格、出块者签名、交易签名。
   * 状态根由外部结合执行结果校验。
   * opts.skipRotation：PBFT 模式下主节点由视图决定，而非 index%N 轮值，故跳过轮值检查。
   */
  isValid(validators, producerPublicKey, opts = {}) {
    if (typeof this.index !== 'number') return false;
    const txs = this.transactions;
    const computedMerkle = merkleRoot(txs.map(t => t.hash || hashObject(t)));
    if (computedMerkle !== this.merkle) return false;
    if (!validators.includes(this.producer)) return false;
    if (!opts.skipRotation && this.index % validators.length !== validators.indexOf(this.producer)) return false;
    if (!producerPublicKey || !verify(this.signingPayload(), this.signature, producerPublicKey)) return false;
    for (const t of txs) {
      if (!Transaction.fromJSON(t).isValid()) return false;
    }
    return true;
  }

  toJSON() {
    return {
      hash: this.hash(),
      index: this.index,
      timestamp: this.timestamp,
      transactions: this.transactions,
      prevHash: this.prevHash,
      merkle: this.merkle,
      stateRoot: this.stateRoot,
      producer: this.producer,
      signature: this.signature,
    };
  }

  static fromJSON(obj) {
    return new Block(obj);
  }
}

module.exports = { Transaction, Block };
