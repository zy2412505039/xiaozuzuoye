/**
 * 真实链升级能力演示（通过后端 HTTP 网关，7 节点 PBFT 共识下运行）
 * 覆盖：CA 多签治理 → WASM 合约注册 → 激活（不重启节点）→ 沙箱调用 → 冻结 → 拒绝调用；
 *       预言机签名数据上链；历史状态树按高度查询与证明。
 * 运行：node backend/scripts/upgrade-demo.js
 */
const path = require('path');
const fs = require('fs');

const BASE = 'http://127.0.0.1:3000';
const CONTRACTS = path.resolve(__dirname, '..', '..', 'contracts');
const ca = require(path.join(CONTRACTS, 'src', 'ca'));
const oracle = require(path.join(CONTRACTS, 'src', 'oracle'));
const runtime = require(path.join(CONTRACTS, 'src', 'contract-runtime'));
const { getKeyStore } = require(path.join(CONTRACTS, 'src', 'crypto'));

const config = JSON.parse(fs.readFileSync(path.join(CONTRACTS, 'nodes', 'validators.runtime.json'), 'utf8'));
const keys = {};
config.validators.forEach(v => { keys[v.id] = getKeyStore(v.id, path.join(CONTRACTS, 'data', 'keys')); });
const signers = config.validators.slice(0, 5).map(v => v.id); // quorum = 2f+1 = 5

let passed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { console.error(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); process.exitCode = 1; }
}
/** 治理/预言机/沙箱接口均需登录且限监管机构角色，脚本以监管账号登录后携带令牌 */
let TOKEN = null;
async function login(username, password) {
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const j = await r.json();
  if (!j.token) throw new Error(`登录 ${username} 失败：${j.error || '未知错误'}`);
  return j.token;
}
async function get(p) {
  const headers = TOKEN ? { authorization: `Bearer ${TOKEN}` } : {};
  const r = await fetch(BASE + p, { headers });
  return r.json();
}
async function post(p, body) {
  const headers = { 'content-type': 'application/json', ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) };
  const r = await fetch(BASE + p, { method: 'POST', headers, body: JSON.stringify(body) });
  const j = await r.json();
  // PBFT 下 quorum 出块后个别节点可能滞后一个高度，等 7 节点收敛再断言，避免读到瞬时态
  await waitConsensus();
  return j;
}
/** 等待全部在线节点高度一致（最多 15 秒） */
async function waitConsensus() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const n = await get('/api/nodes');
      const hs = n.nodes.filter(x => x.online).map(x => x.height);
      if (hs.length === 7 && new Set(hs).size === 1) return true;
    } catch (e) { /* 继续重试 */ }
    await new Promise(r => setTimeout(r, 300));
  }
  return false;
}
/** 生成覆盖除 signatures 外全部参数的多签 */
function sign(op, params) {
  return { ...params, signatures: signers.map(id => ca.signGovernance(op, params, keys[id], id)) };
}

(async () => {
  console.log('\n=== 真实链升级能力演示（PBFT 7 节点） ===');
  await waitConsensus();
  const health = await get('/api/health');
  ok('后端在线', health.ok === true);
  const nodes = await get('/api/nodes');
  ok('7/7 节点在线', nodes.nodes.filter(n => n.online).length === 7);
  // 治理/预言机/沙箱写接口仅监管机构可用：脚本先以监管账号登录拿令牌（不计入断言数）
  TOKEN = await login('regulator', '123456');
  console.log('  已用监管机构账号登录（治理与沙箱写接口需令牌）');
  const startHeight = Math.max(...nodes.nodes.map(n => n.height || 0));
  console.log(`  起始链高度 #${startHeight}`);

  const caInfo = await get('/api/ca');
  ok('CA 根证书与 7 张节点证书有效', caInfo.certificates.length === 7 && caInfo.certificates.every(c => c.check.ok),
    `${caInfo.issuer}，quorum=${caInfo.quorum}`);

  console.log('\n--- 1. WASM 合约生命周期（可升级 / 可冻结，不重启节点）---');
  const code = runtime.buildDemoWasm().toString('base64');
  const version = `2.0.${Date.now().toString().slice(-6)}`;
  const reg = sign('contractRegister', {
    name: 'traceability', version, engine: 'wasm', code,
    codeHash: runtime.codeHash(code), note: '真实链 WASM 风险评分合约',
  });
  let r = await post('/api/governance', { op: 'contractRegister', params: reg });
  ok('5 票多签注册 WASM 新版本', r.ok === true && r.receipt && r.receipt.ok !== false, r.error || `tx=${(r.txHash || '').slice(0, 12)}…`);

  const act = sign('contractActivate', { versionKey: `traceability@${version}`, note: '激活 WASM 版本' });
  r = await post('/api/governance', { op: 'contractActivate', params: act });
  ok('链上激活新版本（节点未重启）', r.ok === true && r.receipt && r.receipt.ok !== false, r.error || '');
  let contracts = await get('/api/contracts');
  ok('当前激活版本切换为 WASM 合约', contracts.active === `traceability@${version}`, contracts.active);

  r = await post('/api/contract/call', { args: [7, 11] });
  ok('contractCall 走 WASM 沙箱执行', r.ok === true && r.receipt && r.receipt.ok !== false, r.error || '');
  contracts = await get('/api/contracts');
  const last = contracts.sandboxResults[contracts.sandboxResults.length - 1];
  ok('沙箱返回正确结果 run(7,11)=18', last && last.result === 18 && last.engine === 'wasm',
    last ? `result=${last.result}, engine=${last.engine}, ${last.elapsedMs}ms` : '无结果');

  const freeze = sign('contractFreeze', { versionKey: `traceability@${version}`, note: '演示冻结' });
  r = await post('/api/governance', { op: 'contractFreeze', params: freeze });
  ok('冻结合约版本', r.ok === true && r.receipt && r.receipt.ok !== false, r.error || '');
  r = await post('/api/contract/call', { args: [1, 2] });
  ok('冻结后合约调用被拒绝', r.ok === false || (r.receipt && r.receipt.ok === false),
    (r.error || (r.receipt && r.receipt.error) || '').slice(0, 80));
  contracts = await get('/api/contracts');
  ok('生命周期审计记录完整', contracts.lifecycle.length >= 4, `${contracts.lifecycle.length} 条`);

  // 演示收尾：注册并激活内置 JS 引擎的新版本，让系统回到有 ACTIVE 合约的正常态
  const restoreVersion = `1.1.${Date.now().toString().slice(-6)}`;
  const regRestore = sign('contractRegister', {
    name: 'traceability', version: restoreVersion, engine: 'js',
    codeId: runtime.BUILTIN_CODE_ID, codeHash: runtime.codeHash(null), note: '演示结束恢复正常版本',
  });
  r = await post('/api/governance', { op: 'contractRegister', params: regRestore });
  ok('恢复：注册内置引擎版本', r.ok === true, r.error || '');
  r = await post('/api/governance', { op: 'contractActivate', params: sign('contractActivate', { versionKey: `traceability@${restoreVersion}` }) });
  ok('恢复：重新激活可用合约', r.ok === true, r.error || '');
  contracts = await get('/api/contracts');
  ok('最终存在 ACTIVE 合约版本', !!contracts.active, contracts.active);

  console.log('\n--- 2. 预言机：签名过的外部权威数据 ---');
  const src = oracle.getSourceKeys('CNAS-INSPECTION-LAB');
  const record = {
    sourceId: 'CNAS-INSPECTION-LAB', subjectType: 'PRODUCT', subjectId: `ORACLE-${Date.now()}`,
    claim: 'QUALITY_RESULT', value: '合格', unit: '', ts: new Date().toISOString(), nonce: `n-${Date.now()}`,
  };
  const signed = oracle.signAsSource(record, src.privateKey);
  r = await post('/api/oracle/submit', { record: signed });
  ok('权威数据源签名数据上链', r.ok === true && r.receipt && r.receipt.ok !== false, r.error || '');
  const orc = await get('/api/oracle');
  ok('链上可查询签名断言', orc.recordCount >= 1, `${orc.recordCount} 条`);
  const bad = { ...signed, value: '不合格' };
  r = await post('/api/oracle/submit', { record: bad });
  ok('篡改数据的签名验签失败被拒', r.ok === false, (r.error || '').slice(0, 80));
  r = await post('/api/oracle/submit', { record: signed });
  ok('重放提交被拒绝', r.ok === false, (r.error || '').slice(0, 80));

  console.log('\n--- 3. 历史状态树 ---');
  const ext = await get('/api/extensions');
  ok('扩展状态摘要可用', !!ext.digest, ext.digest.slice(0, 20) + '…');
  const state = await get('/api/state');
  ok('最新高度世界状态回放一致', state.ok === true && state.consistent === true, `height=#${state.height}`);
  ok('历史 Merkle 证明有效', state.proofVerified === true, `${state.proof.length} 步证明`);
  const h = Math.max(1, Math.floor(startHeight / 2));
  const early = await get(`/api/state?height=${h}`);
  ok('按高度查询历史状态', early.ok === true && early.consistent === true,
    `#${h} 商品 ${early.summary.productCount} / 事件 ${early.summary.eventCount}`);
  ok('历史状态与当前状态不同', early.stateRoot !== state.stateRoot);
  const proof = await get(`/api/state/proof?height=${h}`);
  ok('历史状态根存在性证明可独立复算', proof.verified === true, `叶子 ${proof.leafCount} / 证明 ${proof.proof.length} 步`);

  const after = await get('/api/nodes');
  const endHeight = Math.max(...after.nodes.map(n => n.height || 0));
  ok('演示期间共识正常出块', endHeight > startHeight, `#${startHeight} → #${endHeight}`);
  console.log(`\n===== 通过 ${passed} 项检查 =====`);
})().catch(e => { console.error('演示异常：', e.message); process.exitCode = 1; });
