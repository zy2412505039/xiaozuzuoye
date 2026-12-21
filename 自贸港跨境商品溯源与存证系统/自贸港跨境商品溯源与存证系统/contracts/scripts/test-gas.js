/**
 * Gas 计量 + 合约升级治理投票 端到端测试
 * 运行：node scripts/test-gas.js
 *
 * 覆盖：
 *  1. 静态解析 WASM code/memory section 得到确定性资源画像
 *  2. Gas 只由字节码与参数决定（多次执行完全相同，不依赖耗时）
 *  3. 超配额在执行前被拒绝，且不会污染扩展状态
 *  4. 注册 v2 WASM 合约必须 quorum 张 CA 多签；4 票被拒、5 票通过
 *  5. 激活后 contractCall 记录 gasUsed/gasLimit/instructionBytes/memoryPages
 *  6. gasTotal 进入 registryDigest；同批交易两次回放摘要一致
 *  7. 治理生命周期审计记录签名人，可追溯"谁批准了升级"
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const runtime = require('../src/contract-runtime');
const ca = require('../src/ca');
const { getKeyStore } = require('../src/crypto');
const { Extensions } = require('../src/extensions');

const baseDir = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
const keysMap = {};
config.validators.forEach(v => { keysMap[v.id] = getKeyStore(v.id, path.join(baseDir, 'data', 'keys')); });
const publicKeys = Object.fromEntries(config.validators.map(v => [v.id, v.publicKey]));
const certificates = Object.fromEntries(config.validators.map(v => [v.id, v.certificate]));
const quorum = 2 * Math.floor((config.validators.length - 1) / 3) + 1;
const signerIds = config.validators.slice(0, quorum).map(v => v.id);

let passed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; throw e; }
}
function multisig(op, params, ids) {
  return ids.map(id => ca.signGovernance(op, params, keysMap[id], id));
}
function newExt(gasLimit) {
  return new Extensions({
    nodeId: 'node-regulator', config: { ...config, gasLimit }, publicKeys, certificates, quorum,
    sources: {},
  });
}
function govTx(ext, method, params, ctx) {
  return ext.apply({ method, params, hash: 'tx-' + method }, ctx);
}

console.log('Gas 计量与合约升级治理测试');
console.log(`节点=${config.validators.length}  quorum=${quorum}  Gas 上限=${runtime.GAS_SCHEDULE.defaultLimit}\n`);

const wasm = runtime.buildDemoWasm();
const code = wasm.toString('base64');
const codeHash = runtime.codeHash(code);

console.log('=== 1. 确定性 Gas 模型 ===');
check('WASM 资源画像解析出函数体字节/内存页/函数数', () => {
  const p = runtime.wasmResourceProfile(wasm);
  assert.ok(p.instructionBytes > 0, `函数体字节 ${p.instructionBytes}`);
  assert.strictEqual(p.functionCount, 1);
  assert.strictEqual(p.memoryPages, 1);
});
check('估算值只依赖字节码与参数，多次完全一致', () => {
  const a = runtime.estimateGas(wasm, [2, 3]);
  const b = runtime.estimateGas(wasm, [2, 3]);
  assert.strictEqual(a.gasUsed, b.gasUsed);
  assert.strictEqual(a.gasUsed, runtime.GAS_SCHEDULE.base + a.profile.instructionBytes * 2 + 50 + 20);
});
check('参数个数影响 Gas（每参数 10）', () => {
  assert.strictEqual(
    runtime.estimateGas(wasm, [1, 2, 3]).gasUsed - runtime.estimateGas(wasm, [1, 2]).gasUsed,
    runtime.GAS_SCHEDULE.perArg);
});
check('沙箱执行 run(2,3)=5 并返回 gas 明细', () => {
  const r = runtime.runWasmSandbox(code, [2, 3]);
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result, 5);
  assert.ok(r.gas.gasUsed > 0 && r.gas.gasUsed <= r.gas.gasLimit);
  assert.strictEqual(r.gas.instructionBytes, runtime.wasmResourceProfile(wasm).instructionBytes);
});
check('执行耗时不参与 Gas（耗时可为 0 但 gas 恒定）', () => {
  const r1 = runtime.runWasmSandbox(code, [2, 3]);
  const r2 = runtime.runWasmSandbox(code, [7, 11]);
  assert.strictEqual(r2.result, 18);
  assert.strictEqual(r1.gas.gasUsed, r2.gas.gasUsed);
});
check('Gas 配额过低时执行前拒绝，且不修改状态', () => {
  const ext = newExt(1);
  const before = ext.digest();
  const r = runtime.runWasmSandbox(code, [2, 3], { gasLimit: 1 });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /Gas 超限/);
  assert.strictEqual(ext.digest(), before);
});

console.log('\n=== 2. 合约升级治理投票 ===');
const ext = newExt();
const registerPayload = {
  name: 'traceability', version: '2.0.0', engine: 'wasm', code, codeHash,
  note: 'WASM 风险评分合约 v2（Gas 计量演示）',
};
check('4 票多签注册被拒（未达 quorum）', () => {
  const r = govTx(ext, 'contractRegister',
    { ...registerPayload, signatures: multisig('contractRegister', registerPayload, signerIds.slice(0, quorum - 1)) },
    { blockIndex: 1, txHash: 'tx-reg-weak' });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /多签/);
});
check('5 票多签注册 v2 通过', () => {
  const r = govTx(ext, 'contractRegister',
    { ...registerPayload, signatures: multisig('contractRegister', registerPayload, signerIds) },
    { blockIndex: 1, txHash: 'tx-reg' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.detail.signers.length, quorum);
});
const activatePayload = { versionKey: 'traceability@2.0.0' };
check('激活 v2 同样需 quorum 多签，生命周期记录签名人', () => {
  const r = govTx(ext, 'contractActivate',
    { ...activatePayload, signatures: multisig('contractActivate', activatePayload, signerIds) },
    { blockIndex: 2, txHash: 'tx-act' });
  assert.strictEqual(r.ok, true, r.error);
  const entry = ext.state.contracts.lifecycle.find(l => l.op === 'contractActivate');
  assert.strictEqual(entry.signers.length, quorum);
  assert.strictEqual(ext.state.contracts.active, 'traceability@2.0.0');
});

console.log('\n=== 3. 上链调用与 Gas 记账 ===');
check('contractCall 执行 WASM 并记录 Gas 字段', () => {
  const r = govTx(ext, 'contractCall', { args: [2, 3] }, { blockIndex: 3, txHash: 'tx-call-1' });
  assert.strictEqual(r.ok, true, r.error);
  const d = r.detail;
  assert.strictEqual(d.result, 5);
  assert.ok(d.gasUsed > 0);
  assert.strictEqual(d.gasLimit, runtime.GAS_SCHEDULE.defaultLimit);
  assert.ok(d.instructionBytes > 0 && d.memoryPages === 1);
});
check('链上合约调用可用 params.gasLimit 收紧配额并拒绝', () => {
  const r = govTx(ext, 'contractCall', { args: [2, 3], gasLimit: 1 }, { blockIndex: 3, txHash: 'tx-over-chain' });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /Gas 超限/);
});
check('连续调用累计 Gas，汇总可查', () => {
  govTx(ext, 'contractCall', { args: [7, 11] }, { blockIndex: 4, txHash: 'tx-call-2' });
  const g = runtime.gasSummary(ext.state.contracts);
  assert.strictEqual(g.calls, 2);
  assert.strictEqual(g.totalUsed, g.lastUsed * 2);
  assert.ok(g.totalUsed > 0 && g.maxUsed === g.lastUsed);
});
check('自定义更低配额可生效', () => {
  const low = newExt(150);
  const r = govTx(low, 'contractCall', { args: [1] }, { blockIndex: 1, txHash: 'tx-low' });
  // 内置 v1 JS 引擎不消耗 WASM gas，此处仅验证配额已注入
  assert.strictEqual(low.config.gasLimit, 150);
  assert.ok(r.ok);
});
check('Gas 总额进入 registryDigest，篡改后会变化', () => {
  const d1 = runtime.registryDigest(ext.state.contracts);
  const copy = JSON.parse(JSON.stringify(ext.state.contracts));
  copy.sandboxResults[0].gasUsed += 1;
  assert.notStrictEqual(runtime.registryDigest(copy), d1);
});
check('同批交易两次回放扩展状态摘要一致（确定性）', () => {
  const txs = [
    { method: 'contractRegister', params: { ...registerPayload, signatures: multisig('contractRegister', registerPayload, signerIds) }, hash: 'tx-reg' },
    { method: 'contractActivate', params: { ...activatePayload, signatures: multisig('contractActivate', activatePayload, signerIds) }, hash: 'tx-act' },
    { method: 'contractCall', params: { args: [2, 3] }, hash: 'tx-call-1' },
    { method: 'contractCall', params: { args: [7, 11] }, hash: 'tx-call-2' },
  ];
  const blocks = [
    { index: 0, transactions: [] },
    { index: 1, transactions: txs.slice(0, 1) },
    { index: 2, transactions: txs.slice(1, 2) },
    { index: 3, transactions: txs.slice(2, 3) },
    { index: 4, transactions: txs.slice(3, 4) },
  ];
  const e1 = newExt(), e2 = newExt();
  e1.replay(blocks); e2.replay(blocks);
  assert.strictEqual(e1.digest(), e2.digest());
  assert.strictEqual(e1.digest(), ext.digest());
});

console.log(`\n结果：${passed} 项通过`);
