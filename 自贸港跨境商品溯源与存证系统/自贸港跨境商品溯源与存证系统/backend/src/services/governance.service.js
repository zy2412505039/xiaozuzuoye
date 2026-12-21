/**
 * 联盟治理多签提案服务（演示级「提案 → 投票 → 执行」工作流）
 *
 * 背景：链上治理（合约版本注册/激活/冻结/废弃、CA 证书吊销）要求 >= quorum 个
 * 持有效 CA 证书的联盟节点 SM2 多签。此前只能通过脚本构造签名，前端无法现场演示。
 *
 * 本服务把流程拆成三步，每一步都落盘可审计：
 *   1. 发起提案 POST /api/governance/proposals      —— 记录 op + params（不含签名）
 *   2. 节点投票 POST /api/governance/proposals/:id/sign —— 用该联盟节点的 SM2 私钥
 *      对 { domain:'FTZ-GOVERNANCE-V1', op, params } 签名，重复投票被拒绝
 *   3. 执行上链 POST /api/governance/proposals/:id/execute —— 有效签名 >= quorum 时
 *      把签名集合与参数提交给链节点 /api/chain/governance，等待 PBFT 共识回执
 *
 * 注意：签名载荷是除 signatures 之外的完整参数（与链端 Extensions.checkMultiSig 一致），
 * 因此 params 一旦创建就不可修改，避免「先投票后换参数」的攻击面。
 */
const fs = require('fs');
const path = require('path');
const chain = require('./chain.service');

const CONTRACTS_DIR = path.resolve(__dirname, '..', '..', '..', 'contracts');
const RUNTIME_FILE = path.join(CONTRACTS_DIR, 'nodes', 'validators.runtime.json');
const KEYS_DIR = path.join(CONTRACTS_DIR, 'data', 'keys');
const DATA_DIR = process.env.GOVERNANCE_DATA_DIR || path.join(__dirname, '..', '..', 'data');
const STORE_FILE = path.join(DATA_DIR, 'governance-proposals.json');
const POLICY_FILE = path.join(DATA_DIR, 'governance-policy.json');
const INVITE_FILE = path.join(DATA_DIR, 'governance-invitations.json');

let ca = null;
let runtime = null;
try { ca = require(path.join(CONTRACTS_DIR, 'src', 'ca')); } catch (e) { /* 链模块缺失时降级 */ }
try { runtime = require(path.join(CONTRACTS_DIR, 'src', 'contract-runtime')); } catch (e) { /* 同上 */ }

const ALLOWED_OPS = [
  { op: 'contractRegister', label: '注册新合约版本（演示 WASM）', desc: '用内置演示 WASM 字节码注册 traceability 新版本，供后续激活' },
  { op: 'contractActivate', label: '激活合约版本', desc: '把指定版本设为 ACTIVE，原激活版本自动降级为 DEPRECATED' },
  { op: 'contractFreeze', label: '冻结合约版本', desc: '冻结后不可调用、不可直接激活' },
  { op: 'contractDeprecate', label: '废弃合约版本', desc: '标记版本废弃，不再参与调用' },
  { op: 'caRevoke', label: '吊销 CA 证书', desc: '吊销指定节点证书，吊销后该节点投票与签名不再被接受' },
];

function readRuntime() {
  try {
    const cfg = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
    const validators = (cfg.validators || []).map(v => ({
      id: v.id,
      name: v.name,
      role: v.role,
      roleLabel: v.roleLabel,
      serial: v.certificate && v.certificate.serial,
      url: v.url,
    }));
    const n = validators.length;
    const quorum = 2 * Math.floor((n - 1) / 3) + 1;
    return { chainId: cfg.chainId, quorum, validators };
  } catch (e) {
    return { chainId: '', quorum: 0, validators: [] };
  }
}

/**
 * 治理策略可配置（对标蚂蚁链「盟主 / 51% / 81%」可配合约治理模型）
 *
 * 严谨边界：链端 ca.verifyMultiSig 的法定票数固定为 PBFT quorum=2f+1（由共识安全模型决定，
 * 不可由业务层下调）。因此这里的策略是「提案批准的前置约束」，只会比链端更严格：
 * 实际执行门槛 = max(策略门槛, 链端 quorum)，且 leader 模式额外要求盟主节点先签名。
 * 这样切换策略不会绕过链上多签，也不会影响共识成员集与历史区块重放。
 */
const POLICY_MODES = [
  { mode: 'bft', label: 'BFT 法定票数（默认）', desc: '2f+1，与链端 PBFT 完全一致；N=7 时需 5 票', ratio: null },
  { mode: 'leader', label: '盟主召集制', desc: '监管机构（盟主节点）必须先签名，且达到 BFT 法定票数', ratio: null },
  { mode: 'majority', label: '51% 多数', desc: 'ceil(0.51N)；N=7 时为 4 票，但不低于链端 BFT 门槛', ratio: 0.51 },
  { mode: 'supermajority', label: '81% 绝对多数', desc: 'ceil(0.81N)；N=7 时需 6 票', ratio: 0.81 },
];
const LEADER_NODE = 'node-regulator';

function readJson(file, fallback) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' ? v : fallback;
  } catch (e) { return fallback; }
}
function writeJson(file, value) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function policyState(rt) {
  const saved = readJson(POLICY_FILE, { mode: 'bft' });
  const def = POLICY_MODES.find(x => x.mode === saved.mode) || POLICY_MODES[0];
  const n = rt.validators.length || 0;
  const chainQuorum = rt.quorum;
  let threshold = chainQuorum;
  if (def.ratio !== null && n) threshold = Math.ceil(n * def.ratio);
  threshold = Math.max(threshold, chainQuorum);
  return {
    mode: def.mode,
    label: def.label,
    desc: def.desc,
    members: n,
    chainQuorum,
    threshold,
    leader: def.mode === 'leader' ? LEADER_NODE : null,
    updatedAt: saved.updatedAt || null,
    updatedBy: saved.updatedBy || null,
    note: '链端最终校验固定为 PBFT quorum=2f+1；策略仅作为提案批准的前置约束，实际门槛取两者较大值。',
  };
}

function setPolicy(mode, user) {
  const def = POLICY_MODES.find(x => x.mode === String(mode || '').trim());
  if (!def) throw Object.assign(new Error(`不支持的治理策略：${mode}（可选 ${POLICY_MODES.map(x => x.mode).join('/')}）`), { status: 400 });
  writeJson(POLICY_FILE, {
    mode: def.mode,
    updatedAt: new Date().toISOString(),
    updatedBy: user ? `${user.name || user.username}（${user.role}）` : '未登录用户',
  });
  return policyState(readRuntime());
}

/** 成员邀请与确认：演示级治理流程台账，不自动改写共识成员集（避免破坏 BFT 安全性） */
function loadInvites() {
  const s = readJson(INVITE_FILE, { invitations: [] });
  if (!Array.isArray(s.invitations)) s.invitations = [];
  return s;
}
function invitesView(rt) {
  const pol = policyState(rt);
  return {
    currentMembers: rt.validators.map(v => ({ id: v.id, name: v.name, role: v.role, roleLabel: v.roleLabel })),
    requiredConfirmations: pol.threshold,
    chainQuorum: pol.chainQuorum,
    invitations: loadInvites().invitations.slice().reverse(),
    note: '邀请确认达到治理策略门槛后标记 approved；实际入网仍需链端 CA 重新签发证书并更新共识成员集后重启节点，演示系统不自动改写。',
  };
}
function invite(body, user) {
  const rt = readRuntime();
  const nodeId = String(body.nodeId || '').trim();
  const name = String(body.name || '').trim();
  const role = String(body.role || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(nodeId)) throw Object.assign(new Error('nodeId 只能包含字母、数字、点、横线、下划线，且不超过 64 字符'), { status: 400 });
  if (!name || name.length > 80) throw Object.assign(new Error('请提供成员名称（不超过 80 字符）'), { status: 400 });
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(role)) throw Object.assign(new Error('role 需为小写字母开头的标识符'), { status: 400 });
  const s = loadInvites();
  if (rt.validators.some(v => v.id === nodeId)) throw Object.assign(new Error(`${nodeId} 已是联盟成员，无需邀请`), { status: 400 });
  if (s.invitations.some(i => i.nodeId === nodeId && i.status !== 'rejected')) throw Object.assign(new Error(`${nodeId} 已有待确认的邀请`), { status: 400 });
  const inv = {
    id: `inv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    nodeId, name, role,
    note: String(body.note || '').slice(0, 200),
    createdBy: user ? `${user.name || user.username}（${user.role}）` : '未登录用户',
    createdAt: new Date().toISOString(),
    status: 'pending',
    confirmations: [],
    approvedAt: null,
  };
  s.invitations.push(inv);
  writeJson(INVITE_FILE, s);
  return inv;
}
function confirmInvite(id, voterId) {
  const rt = readRuntime();
  const pol = policyState(rt);
  const s = loadInvites();
  const inv = s.invitations.find(i => i.id === id);
  if (!inv) throw Object.assign(new Error('邀请不存在'), { status: 404 });
  if (inv.status !== 'pending') throw Object.assign(new Error('该邀请已结束确认流程'), { status: 400 });
  if (!rt.validators.some(v => v.id === voterId)) throw Object.assign(new Error(`未知的联盟节点：${voterId}`), { status: 400 });
  if (inv.confirmations.some(c => c.voter === voterId)) throw Object.assign(new Error(`节点 ${voterId} 已确认，不可重复确认`), { status: 400 });
  inv.confirmations.push({ voter: voterId, at: new Date().toISOString() });
  if (pol.mode === 'leader' && !inv.confirmations.some(c => c.voter === LEADER_NODE)) {
    // 盟主未确认时仍记录票，但不批准
  }
  const leaderOk = pol.mode !== 'leader' || inv.confirmations.some(c => c.voter === LEADER_NODE);
  if (inv.confirmations.length >= pol.threshold && leaderOk) {
    inv.status = 'approved';
    inv.approvedAt = new Date().toISOString();
    inv.pendingChainRegistration = true;
  }
  writeJson(INVITE_FILE, s);
  return { invitation: inv, requiredConfirmations: pol.threshold, policy: pol };
}

function loadKey(nodeId) {
  const file = path.join(KEYS_DIR, `${nodeId}.keys.json`);
  if (!fs.existsSync(file)) throw new Error(`节点 ${nodeId} 的密钥文件不存在，请先执行 contracts npm run init`);
  const key = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!key.privateKey) throw new Error(`节点 ${nodeId} 的密钥文件缺少私钥`);
  return key;
}

let state = null;
function loadStore() {
  if (state) return state;
  try {
    state = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (!Array.isArray(state.proposals)) state = { proposals: [] };
  } catch (e) {
    state = { proposals: [] };
  }
  return state;
}
function saveStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STORE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

/** 把不同治理操作的入参规整为链端要求的 params（签名载荷依赖这些精确字段） */
function normalizeParams(op, raw = {}) {
  if (op === 'contractRegister') {
    const version = String(raw.version || '').trim() || `2.1.${String(Date.now()).slice(-6)}`;
    if (!/^[0-9A-Za-z.\-_]+$/.test(version)) throw new Error('版本号只能包含字母、数字、点、横线和下划线');
    if (!runtime) throw new Error('合约运行时模块不可用');
    const wasm = runtime.buildDemoWasm();
    const code = wasm.toString('base64');
    return {
      name: String(raw.name || 'traceability').trim() || 'traceability',
      version,
      engine: 'wasm',
      code,
      codeHash: runtime.codeHash(code),
      note: String(raw.note || '治理面板发起：演示 WASM 合约版本').slice(0, 120),
    };
  }
  if (['contractActivate', 'contractFreeze', 'contractDeprecate'].includes(op)) {
    const versionKey = String(raw.versionKey || '').trim();
    if (!versionKey || !versionKey.includes('@')) throw new Error('请提供 versionKey（格式 名称@版本号，例如 traceability@1.1.847325）');
    return { versionKey };
  }
  if (op === 'caRevoke') {
    const serial = String(raw.serial || '').trim();
    if (!serial) throw new Error('请提供要吊销的证书序列号 serial');
    return { serial };
  }
  throw new Error(`不支持的治理操作：${op}`);
}

function publicView(p, rt, pol = policyState(rt)) {
  const voters = new Set(p.signatures.map(s => s.voter));
  const leaderOk = pol.mode !== 'leader' || voters.has(LEADER_NODE);
  return {
    id: p.id,
    op: p.op,
    opLabel: (ALLOWED_OPS.find(x => x.op === p.op) || {}).label || p.op,
    params: stripHeavy(p),
    note: p.note || '',
    createdBy: p.createdBy || '',
    createdAt: p.createdAt,
    status: p.status,
    votes: p.signatures.map(s => ({ voter: s.voter, at: s.at })),
    voteCount: p.signatures.length,
    quorum: pol.threshold,
    chainQuorum: pol.chainQuorum,
    policyMode: pol.mode,
    leaderRequired: pol.mode === 'leader' && !leaderOk,
    ready: p.signatures.length >= pol.threshold && leaderOk,
    txHash: p.txHash || null,
    blockIndex: p.blockIndex === undefined ? null : p.blockIndex,
    executedAt: p.executedAt || null,
    error: p.error || null,
  };
}

/** 去掉 WASM 字节码等大字段，只留可读摘要给列表 */
function stripHeavy(p) {
  const params = { ...p.params };
  if (params.code) {
    params.code = `base64(${params.code.length} 字符)`;
  }
  return params;
}

function list() {
  const rt = readRuntime();
  const pol = policyState(rt);
  const store = loadStore();
  return {
    quorum: pol.threshold,
    chainQuorum: pol.chainQuorum,
    policy: pol,
    policyModes: POLICY_MODES,
    members: invitesView(rt),
    chainId: rt.chainId,
    validators: rt.validators.map(v => ({ ...v })),
    ops: ALLOWED_OPS,
    proposals: store.proposals.slice().reverse().map(p => publicView(p, rt, pol)),
  };
}

function getProposal(id) {
  const store = loadStore();
  return store.proposals.find(p => p.id === id) || null;
}

function create(body, user) {
  const rt = readRuntime();
  const op = String(body.op || '').trim();
  if (!ALLOWED_OPS.some(x => x.op === op)) throw Object.assign(new Error(`不支持的治理操作：${op}`), { status: 400 });
  let params;
  try { params = normalizeParams(op, body.params || {}); }
  catch (e) { throw Object.assign(e, { status: 400 }); }
  const store = loadStore();
  const now = Date.now();
  const proposal = {
    id: `gov-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    op,
    params,
    note: String(body.note || '').slice(0, 200),
    createdBy: user ? `${user.name || user.username}（${user.role}）` : '未登录用户',
    createdAt: new Date(now).toISOString(),
    status: 'collecting',
    signatures: [],
    txHash: null,
    blockIndex: null,
    executedAt: null,
    error: null,
  };
  store.proposals.push(proposal);
  saveStore();
  return publicView(proposal, rt);
}

function sign(id, signerId) {
  const rt = readRuntime();
  const store = loadStore();
  const p = getProposal(id);
  if (!p) throw Object.assign(new Error('提案不存在'), { status: 404 });
  if (p.status === 'executed') throw Object.assign(new Error('提案已执行，不可继续投票'), { status: 400 });
  const v = rt.validators.find(x => x.id === signerId);
  if (!v) throw Object.assign(new Error(`未知的联盟节点：${signerId}`), { status: 400 });
  if (p.signatures.some(s => s.voter === signerId)) {
    throw Object.assign(new Error(`节点 ${signerId} 已投过票，同一提案不可重复签名`), { status: 400 });
  }
  if (!ca) throw Object.assign(new Error('CA 签名模块不可用'), { status: 500 });
  const keys = loadKey(signerId);
  const sig = ca.signGovernance(p.op, p.params, keys, signerId);
  p.signatures.push({ voter: sig.voter, signature: sig.signature, at: new Date().toISOString() });
  p.error = null;
  saveStore();
  return publicView(p, rt);
}

/** 一键收集其余未投票节点的签名（本地演示便捷操作，等价于逐个节点签名） */
function signAll(id) {
  const rt = readRuntime();
  const store = loadStore();
  const p = getProposal(id);
  if (!p) throw Object.assign(new Error('提案不存在'), { status: 404 });
  if (p.status === 'executed') throw Object.assign(new Error('提案已执行，不可继续投票'), { status: 400 });
  if (!ca) throw Object.assign(new Error('CA 签名模块不可用'), { status: 500 });
  for (const v of rt.validators) {
    if (p.signatures.some(s => s.voter === v.id)) continue;
    const keys = loadKey(v.id);
    const sig = ca.signGovernance(p.op, p.params, keys, v.id);
    p.signatures.push({ voter: sig.voter, signature: sig.signature, at: new Date().toISOString() });
  }
  saveStore();
  return publicView(p, rt);
}

async function execute(id) {
  const rt = readRuntime();
  const pol = policyState(rt);
  const store = loadStore();
  const p = getProposal(id);
  if (!p) throw Object.assign(new Error('提案不存在'), { status: 404 });
  if (p.status === 'executed') throw Object.assign(new Error('提案已执行'), { status: 400 });
  const voters = new Set(p.signatures.map(s => s.voter));
  const required = Math.max(pol.threshold, rt.quorum);
  if (pol.mode === 'leader' && !voters.has(LEADER_NODE)) {
    throw Object.assign(new Error(`当前策略为「盟主召集制」，盟主节点 ${LEADER_NODE} 必须先签名投票`), { status: 400 });
  }
  if (p.signatures.length < required) {
    throw Object.assign(new Error(`有效签名 ${p.signatures.length}/${required}（策略 ${pol.label}；链端 BFT 门槛 ${rt.quorum}），未达批准门槛，无法执行`), { status: 400 });
  }

  const body = {
    op: p.op,
    params: {
      ...p.params,
      signatures: p.signatures.map(s => ({ voter: s.voter, signature: s.signature })),
    },
    waitMs: 14000,
  };
  let result;
  try {
    result = await chain.postChain('/api/chain/governance', body);
  } catch (e) {
    p.error = `提交链节点失败：${e.message}`;
    saveStore();
    throw Object.assign(new Error(p.error), { status: 502 });
  }

  const receipt = result && result.receipt ? result.receipt : {};
  if (!result.ok) {
    p.error = result.error || '链节点拒绝该治理交易';
    saveStore();
    throw Object.assign(new Error(p.error), { status: 400 });
  }
  if (receipt.ok === true) {
    p.status = 'executed';
    p.txHash = result.txHash;
    p.blockIndex = receipt.blockIndex;
    p.executedAt = new Date().toISOString();
    p.error = null;
    saveStore();
    return { proposal: publicView(p, rt), txHash: result.txHash, blockIndex: receipt.blockIndex };
  }
  if (receipt.ok === false) {
    p.error = receipt.error || '合约执行失败';
    saveStore();
    throw Object.assign(new Error(p.error), { status: 400 });
  }
  // 回执超时：交易已广播，记录 txHash 等待共识
  p.txHash = result.txHash || p.txHash;
  p.error = '交易已广播，但未在等待时间内收到共识回执，请稍后刷新链上状态确认';
  saveStore();
  return { proposal: publicView(p, rt), txHash: p.txHash, pending: true };
}

function policyView() { return { policy: policyState(readRuntime()), modes: POLICY_MODES }; }
function membersView() { return invitesView(readRuntime()); }

module.exports = { ALLOWED_OPS, POLICY_MODES, list, getProposal, create, sign, signAll, execute,
  policyState, policyView, setPolicy, invitesView, membersView, invite, confirmInvite };
