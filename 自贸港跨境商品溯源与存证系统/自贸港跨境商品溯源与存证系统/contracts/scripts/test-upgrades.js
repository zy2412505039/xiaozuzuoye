/**
 * 升级能力回归测试：CA 证书/多签、WASM 沙箱与合约生命周期、预言机、历史状态树、PBFT 3f+1。
 * 纯本地运行，不依赖正在运行的节点，不污染真实账本（使用临时 dataDir/historyDir）。
 * 运行：node contracts/scripts/test-upgrades.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Blockchain } = (() => ({ Blockchain: require('../src/blockchain') }))();
const { Transaction, Block } = require('../src/models');
const { getKeyStore, canonical, sm3 } = require('../src/crypto');
const ca = require('../src/ca');
const oracle = require('../src/oracle');
const runtime = require('../src/contract-runtime');
const { Extensions } = require('../src/extensions');

const baseDir = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
// 每次从干净账本开始，避免上次测试残留影响断言
const TEST_LEDGER = path.join(baseDir, 'data', '_test_upgrade_ledger');
const TEST_HISTORY = path.join(baseDir, 'data', '_test_upgrade_history');
fs.rmSync(TEST_LEDGER, { recursive: true, force: true });
fs.rmSync(TEST_HISTORY, { recursive: true, force: true });
const keysMap = {};
config.validators.forEach(v => { keysMap[v.id] = getKeyStore(v.id, path.join(baseDir, 'data', 'keys')); });

let passed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; throw e; }
}

function newChain(nodeId = 'node-regulator') {
  return new Blockchain({
    nodeId, keys: keysMap[nodeId], config,
    dataDir: TEST_LEDGER,
    historyDir: TEST_HISTORY,
    broadcast: () => {},
  });
}

/** 直接用给定节点身份提交一笔交易（不经过 chain.createAndSubmit 的固定 caller） */
function submitAs(chain, method, params, caller) {
  const tx = Transaction.create({
    contract: 'traceability', method, params, caller,
    nonce: Date.now() + Math.floor(Math.random() * 100000), keys: keysMap[caller],
  });
  return chain.submitTransaction(tx.toJSON());
}

/** 主动出一个块（测试用，跳过轮值检查） */
function produce(chain) {
  const c = chain.buildCandidateBlock(chain.blocks.length, chain.nodeId);
  const block = Block.create({ index: chain.blocks.length, ...c.block, keys: chain.keys });
  const r = chain.applyBlock(block.toJSON(), { skipRotation: true });
  assert.strictEqual(r.ok, true, `出块失败: ${r.error}`);
  return r.block;
}

function multisig(op, params, ids) {
  return ids.map(id => ca.signGovernance(op, params, keysMap[id], id));
}

console.log('\n=== 1. CA 证书 + 多签（3f+1 治理授权）===');
const N = config.validators.length;
const f = Math.floor((N - 1) / 3);
const quorum = 2 * f + 1;
check('N = 3f+1，f = 2，quorum = 2f+1 = 5', () => {
  assert.strictEqual(N, 7); assert.strictEqual(f, 2); assert.strictEqual(quorum, 5);
  assert.strictEqual(N, 3 * f + 1);
});
check('7 张节点证书均由根 CA 签发且校验通过', () => {
  assert.strictEqual(Object.keys(config.validators.filter(v => v.certificate)).length, 7);
  config.validators.forEach(v => {
    const r = ca.verifyCertificate(v.certificate, config.ca.publicKey, config.chainId, Date.now(), []);
    assert.strictEqual(r.ok, true, `${v.id}: ${r.reason}`);
  });
});
check('篡改证书公钥后 CA 验签失败', () => {
  const c = { ...config.validators[0].certificate, publicKey: config.validators[1].certificate.publicKey };
  assert.strictEqual(ca.verifyCertificate(c, config.ca.publicKey, config.chainId, Date.now(), []).ok, false);
});
check('chainId 不匹配的证书被拒绝', () => {
  assert.strictEqual(ca.verifyCertificate(config.validators[0].certificate, config.ca.publicKey, 'other-chain', Date.now(), []).ok, false);
});
check('过期证书被拒绝', () => {
  assert.strictEqual(ca.verifyCertificate(config.validators[0].certificate, config.ca.publicKey, config.chainId, new Date('2040-01-01').getTime(), []).ok, false);
});
check('吊销列表中的证书被拒绝', () => {
  const serial = config.validators[0].certificate.serial;
  assert.strictEqual(ca.verifyCertificate(config.validators[0].certificate, config.ca.publicKey, config.chainId, Date.now(), [serial]).ok, false);
});
const govOp = 'contractFreeze';
const govParams = { name: 'traceability', version: '1.0.0' };
check('4 票多签未达 quorum 被拒', () => {
  const r = ca.verifyMultiSig(govOp, govParams, multisig(govOp, govParams, config.validators.slice(0, 4).map(v => v.id)), quorum,
    Object.fromEntries(config.validators.map(v => [v.id, v.publicKey])),
    Object.fromEntries(config.validators.map(v => [v.id, v.certificate])),
    { rootPublicKey: config.ca.publicKey, chainId: config.chainId });
  assert.strictEqual(r.ok, false); assert.strictEqual(r.count, 4);
});
check('5 票多签达到 quorum 通过', () => {
  const r = ca.verifyMultiSig(govOp, govParams, multisig(govOp, govParams, config.validators.slice(0, 5).map(v => v.id)), quorum,
    Object.fromEntries(config.validators.map(v => [v.id, v.publicKey])),
    Object.fromEntries(config.validators.map(v => [v.id, v.certificate])),
    { rootPublicKey: config.ca.publicKey, chainId: config.chainId });
  assert.strictEqual(r.ok, true); assert.strictEqual(r.count, 5);
});
check('重复投票不重复计数', () => {
  const ids = [config.validators[0].id, config.validators[0].id, config.validators[1].id, config.validators[2].id, config.validators[3].id, config.validators[4].id];
  const r = ca.verifyMultiSig(govOp, govParams, multisig(govOp, govParams, ids), quorum,
    Object.fromEntries(config.validators.map(v => [v.id, v.publicKey])),
    Object.fromEntries(config.validators.map(v => [v.id, v.certificate])),
    { rootPublicKey: config.ca.publicKey, chainId: config.chainId });
  assert.strictEqual(r.count, 5);
});
check('签名挪用到其他操作被拒', () => {
  const sigs = multisig(govOp, govParams, config.validators.slice(0, 5).map(v => v.id));
  const r = ca.verifyMultiSig('contractActivate', govParams, sigs, quorum,
    Object.fromEntries(config.validators.map(v => [v.id, v.publicKey])),
    Object.fromEntries(config.validators.map(v => [v.id, v.certificate])),
    { rootPublicKey: config.ca.publicKey, chainId: config.chainId });
  assert.strictEqual(r.ok, false);
});

console.log('\n=== 2. WASM 沙箱 + 合约版本化生命周期 ===');
const wasm = runtime.buildDemoWasm();
const code = wasm.toString('base64');
check('内置演示 WASM 模块合法且无 import', () => {
  assert.strictEqual(WebAssembly.validate(wasm), true);
  assert.strictEqual(WebAssembly.Module.imports(new WebAssembly.Module(wasm)).length, 0);
});
check('沙箱执行 run(2,3) = 5，且返回引擎/耗时/限制', () => {
  const r = runtime.runWasmSandbox(code, [2, 3]);
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result, 5);
  assert.strictEqual(r.engine, 'wasm');
  assert.strictEqual(r.limits.imports, 0);
});
check('非法字节码被沙箱拒绝', () => {
  assert.strictEqual(runtime.runWasmSandbox(Buffer.from('not-wasm'), [1, 2]).ok, false);
});
check('超长/非法参数被沙箱拒绝', () => {
  assert.strictEqual(runtime.runWasmSandbox(code, [1.5, 2]).ok, false);
  assert.strictEqual(runtime.runWasmSandbox(code, new Array(20).fill(1)).ok, false);
});
const ch = newChain();
const signerIds = config.validators.slice(0, 5).map(v => v.id);
const registerParams = {
  name: 'traceability', version: '2.0.0', engine: 'wasm', code,
  codeHash: runtime.codeHash(code), note: 'WASM 风险评分合约 v2',
  signatures: multisig('contractRegister', { name: 'traceability', version: '2.0.0', engine: 'wasm', code, codeHash: runtime.codeHash(code), note: 'WASM 风险评分合约 v2' }, signerIds),
};
// 注意：多签载荷覆盖除 signatures 外的全部 params，需与提交完全一致
const signPayload = { ...registerParams }; delete signPayload.signatures;
registerParams.signatures = multisig('contractRegister', signPayload, signerIds);

check('注册 v2 WASM 合约需多签：4 票预检被拒', () => {
  const weak = { ...signPayload, signatures: multisig('contractRegister', signPayload, signerIds.slice(0, 4)) };
  const r = submitAs(ch, 'contractRegister', weak, 'node-regulator');
  assert.strictEqual(r.ok, false); assert.match(r.error, /多签/);
});
check('注册 v2 WASM 合约（5 票多签）成功上链', () => {
  const r = submitAs(ch, 'contractRegister', registerParams, 'node-regulator');
  assert.strictEqual(r.ok, true, r.error);
  produce(ch);
  const v = ch.extensionView().contracts.versions.find(x => x.key === 'traceability@2.0.0');
  assert.ok(v); assert.strictEqual(v.status, 'REGISTERED'); assert.strictEqual(v.engine, 'wasm');
  assert.strictEqual(v.codeHash, runtime.codeHash(code));
});
check('codeHash 与实际代码不符被拒绝', () => {
  const p = { name: 'traceability', version: '2.0.1', engine: 'wasm', code, codeHash: sm3('wrong') };
  const r = submitAs(ch, 'contractRegister', { ...p, signatures: multisig('contractRegister', p, signerIds) }, 'node-regulator');
  assert.strictEqual(r.ok, false); assert.match(r.error, /codeHash/);
});
check('激活 v2（不重启节点）后 contractCall 走 WASM 沙箱', () => {
  const p = { versionKey: 'traceability@2.0.0', note: '激活 WASM 版本' };
  const r = submitAs(ch, 'contractActivate', { ...p, signatures: multisig('contractActivate', p, signerIds) }, 'node-regulator');
  assert.strictEqual(r.ok, true, r.error);
  produce(ch);
  assert.strictEqual(ch.extensionView().contracts.active, 'traceability@2.0.0');
  const call = submitAs(ch, 'contractCall', { args: [7, 11] }, 'node-regulator');
  assert.strictEqual(call.ok, true, call.error);
  produce(ch);
  const results = ch.extensionView().contracts.sandboxResults;
  assert.ok(results.length >= 1);
  assert.strictEqual(results[results.length - 1].result, 18);
  assert.strictEqual(results[results.length - 1].engine, 'wasm');
});
check('冻结 v2 后 contractCall 被拒绝（可冻结生命周期）', () => {
  const p = { versionKey: 'traceability@2.0.0', note: '冻结演示' };
  const r = submitAs(ch, 'contractFreeze', { ...p, signatures: multisig('contractFreeze', p, signerIds) }, 'node-regulator');
  assert.strictEqual(r.ok, true, r.error);
  produce(ch);
  assert.strictEqual(ch.extensionView().contracts.active, null);
  const call = submitAs(ch, 'contractCall', { args: [1, 2] }, 'node-regulator');
  assert.strictEqual(call.ok, false); assert.match(call.error, /冻结|ACTIVE/);
});
check('冻结版本不可被直接激活，需注册新版本', () => {
  const p = { versionKey: 'traceability@2.0.0' };
  const r = submitAs(ch, 'contractActivate', { ...p, signatures: multisig('contractActivate', p, signerIds) }, 'node-regulator');
  assert.strictEqual(r.ok, false); assert.match(r.error, /冻结/);
});
check('扩展状态根在各次回放后确定且一致', () => {
  const d = ch.ext.digest();
  ch.replay();
  assert.strictEqual(ch.ext.digest(), d);
});

console.log('\n=== 3. 预言机（签名过的外部权威数据）===');
const srcKeys = oracle.getSourceKeys('CNAS-INSPECTION-LAB');
const record = {
  sourceId: 'CNAS-INSPECTION-LAB', subjectType: 'PRODUCT', subjectId: 'GOV-TEST-001',
  claim: 'QUALITY_RESULT', value: '合格', unit: '', ts: new Date().toISOString(), nonce: 'n-001',
};
const signed = oracle.signAsSource(record, srcKeys.privateKey);
check('权威数据源签名验签通过并生成摘要', () => {
  const r = oracle.verifyOracleRecord(signed, oracle.loadSources());
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.digest, oracle.oracleDigest(signed));
});
check('篡改 value 后验签失败', () => {
  assert.strictEqual(oracle.verifyOracleRecord({ ...signed, value: '不合格' }, oracle.loadSources()).ok, false);
});
check('未登记数据源 / 越权 claim 被拒绝', () => {
  assert.strictEqual(oracle.verifyOracleRecord({ ...signed, sourceId: 'FAKE' }, oracle.loadSources()).ok, false);
  assert.strictEqual(oracle.verifyOracleRecord({ ...signed, claim: 'CUSTOMS_RELEASE' }, oracle.loadSources()).ok, false);
});
check('oracleSubmit 上链验签并记录', () => {
  const r = submitAs(ch, 'oracleSubmit', { record: signed }, 'node-regulator');
  assert.strictEqual(r.ok, true, r.error);
  produce(ch);
  assert.strictEqual(ch.extensionView().oracle.recordCount, 1);
  assert.strictEqual(ch.ext.hasAttestation(oracle.oracleDigest(signed)), true);
});
check('重复提交（重放）被拒绝', () => {
  const r = submitAs(ch, 'oracleSubmit', { record: signed }, 'node-regulator');
  assert.strictEqual(r.ok, false); assert.match(r.error, /重复|重放/);
});
check('业务交易携带真实 oracleRef 可锚定权威数据', () => {
  const digest = oracle.oracleDigest(signed);
  let r = submitAs(ch, 'registerProduct', { productId: 'GOV-TEST-001', name: '预言机锚定测试商品' }, 'node-supplier');
  assert.strictEqual(r.ok, true, r.error);
  produce(ch);
  r = submitAs(ch, 'addQualityReport', { productId: 'GOV-TEST-001', data: { result: '合格' }, oracleRef: digest }, 'node-supplier');
  assert.strictEqual(r.ok, true, r.error);
  produce(ch);
  const p = ch.state.products['GOV-TEST-001'];
  const ev = p.events.find(e => e.type === 'addQualityReport');
  assert.strictEqual(ev.data.oracleAttested, true);
  assert.strictEqual(ev.data.oracleRef, digest);
});
check('伪造 oracleRef 的自填数据链上执行被拒绝（合约 revert）', () => {
  const r = submitAs(ch, 'addQualityReport', { productId: 'GOV-TEST-001', data: { result: '合格' }, oracleRef: sm3('fake-digest') }, 'node-supplier');
  assert.strictEqual(r.ok, true, r.error);
  produce(ch);
  const receipt = ch.getReceipt(r.txHash);
  assert.strictEqual(receipt.ok, false);
  assert.match(receipt.error, /oracleRef|权威/);
});

console.log('\n=== 4. 历史状态树（按高度查世界状态）===');
check('历史条目数与账本高度一致', () => {
  assert.strictEqual(ch.history.entries.length, ch.blocks.length);
});
check('getStateAt 回放状态的 stateRoot 与区块头一致', () => {
  const r = ch.getStateAt(ch.height);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.consistent, true);
  assert.strictEqual(r.computedStateRoot, r.stateRoot);
});
check('指定高度可查询商品当时的状态（历史快照）', () => {
  const r = ch.getStateAt(ch.height, { productId: 'GOV-TEST-001' });
  assert.strictEqual(r.ok, true);
  assert.ok(r.product);
  assert.strictEqual(r.product.status, 'QUALITY_CHECKED');
});
check('历史 Merkle 存在性证明可独立复算', () => {
  const h = Math.max(1, Math.floor(ch.height / 2));
  const p = ch.getStateProof(h);
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.verified, true);
  const { verifyMerkleProof } = require('../src/crypto');
  assert.strictEqual(verifyMerkleProof(p.leaf, p.proof, p.historyRoot), true);
});
check('篡改 stateRoot 后历史证明失效', () => {
  const h = Math.max(1, Math.floor(ch.height / 2));
  const p = ch.getStateProof(h);
  const { leafHash } = require('../src/state-history');
  const entry = ch.history.entries.find(e => e.index === h);
  const fakeLeaf = leafHash({ ...entry, stateRoot: sm3('tampered') });
  const { verifyMerkleProof } = require('../src/crypto');
  assert.strictEqual(verifyMerkleProof(fakeLeaf, p.proof, p.historyRoot), false);
});
check('早期高度的状态与后期不同（证明是历史而非当前值）', () => {
  const early = ch.getStateAt(1);
  const late = ch.getStateAt(ch.height);
  assert.notStrictEqual(early.stateRoot, late.stateRoot);
});

console.log('\n=== 5. PBFT 三阶段与 3f+1 容错 ===');
check('PBFT 三阶段方法齐全', () => {
  ['onPrePrepare', 'onPrepare', 'onCommit', 'maybeStartPbft', 'tryCommitIfQuorum'].forEach(m => {
    assert.strictEqual(typeof ch[m], 'function', `缺少 ${m}`);
  });
});
check('f/quorum 由 N=3f+1 推导且与 chainInfo 一致', () => {
  const info = ch.chainInfo();
  assert.strictEqual(info.pbft.f, f);
  assert.strictEqual(info.pbft.quorum, quorum);
  assert.strictEqual(quorum, 2 * f + 1);
});
check('chainInfo 暴露扩展能力摘要', () => {
  const info = ch.chainInfo();
  assert.ok(info.extensions.digest);
  assert.strictEqual(info.extensions.ca.certificates, 7);
  assert.ok(info.stateHistory.historyRoot);
});

console.log(`\n===== 通过 ${passed} 项断言 =====`);
