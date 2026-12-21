/**
 * 溯源存证智能合约（链上业务逻辑）
 *
 * 设计要点：
 * 1. 每个商品生命周期由状态机约束，只有处于合法前置状态才能推进到下一环节；
 * 2. 每个业务方节点只能调用被授权的方法（基于节点身份role的访问控制）；
 * 3. 每次业务操作生成一条不可篡改的事件存证，包含 evidence.dataHash；
 * 4. 合约状态由区块回放确定性地重建，stateRoot 写入区块供各节点校验一致性。
 */
const fs = require('fs');
const path = require('path');
const { sm3, canonical, hashObject, verify } = require('./crypto');
const { normalizeAmount } = require('./amount');
const privacy = require('./privacy');

/**
 * IoT 可信设备注册表：公钥用于链上验签（防篡改读数），私钥仅本地模拟采集持有。
 * 所有节点读取同一份注册表，回放验签结果一致；测试可通过 setDeviceRegistry 注入。
 */
let deviceRegistry = {};
function setDeviceRegistry(reg) {
  deviceRegistry = {};
  (reg.devices || []).forEach(d => { deviceRegistry[d.id] = d; });
}
function loadDeviceRegistry(file) {
  const p = file || path.join(__dirname, '..', 'nodes', 'iot-devices.json');
  try { setDeviceRegistry(JSON.parse(fs.readFileSync(p, 'utf8'))); }
  catch (e) { deviceRegistry = {}; }
}
loadDeviceRegistry();

/**
 * 预言机断言校验器：由区块链在回放/校验时注入，指向"已上链的权威数据摘要"集合。
 * 业务方提交质检/申报等自填数据时可带 oracleRef，链上强制要求该摘要确实来自
 * 已验签的权威数据源，否则拒绝上链——把"自己填"升级为"锚定签名外部数据"。
 * 历史交易不含 oracleRef，因此注入与否都不改变已有账本的回放结果。
 */
let attestationChecker = null;
function setAttestationChecker(fn) { attestationChecker = fn; }

/** 治理/预言机/沙箱等扩展交易由 extensions.js 确定性处理，不进入合约世界状态 */
const EXTENSION_METHODS = new Set([
  'contractRegister', 'contractActivate', 'contractFreeze', 'contractDeprecate',
  'caRevoke', 'oracleSubmit', 'contractCall',
]);

/** 设备签名载荷：采集端与链端必须用完全相同的规范序列化（供后端签名复用） */
function deviceSignPayload(data) {
  return {
    deviceId: data.deviceId,
    productId: data.productId,
    ts: data.ts,
    metric: data.metric,
    value: data.value,
    unit: data.unit || '',
  };
}

const ROLE_LABELS = {
  supplier: '供应商',
  exporter: '出口商',
  warehouse: '仓储方',
  logistics: '物流承运商',
  customs: '海关',
  regulator: '监管机构',
  buyer: '买家',
};

const STATUS_LABELS = {
  REGISTERED: '已登记',
  QUALITY_CHECKED: '已质检',
  EXPORT_READY: '出口备货完成',
  PICKED_UP: '已揽收',
  WAREHOUSED: '已入库',
  OUTBOUND: '已出库',
  IN_TRANSIT: '运输中',
  BONDED_TRANSIT: '保税转运中',
  ARRIVED_PORT: '已到港',
  DECLARED: '已报关',
  CUSTOMS_INSPECTED: '海关已查验',
  RELEASED: '已放行',
  DELIVERED: '已签收',
  ACCEPTED: '买家已验收',
  ACCEPTANCE_EXCEPTION: '验收异常待处置',
  RETURNED: '验收不合格·退运处置',
  SETTLED: '货款已结算',
};

/** 方法 -> 允许调用的角色 */
const PERMISSIONS = {
  registerProduct: ['supplier'],
  addQualityReport: ['supplier', 'regulator'],
  exportReady: ['exporter'],
  exportManifest: ['exporter'],
  warehouseInbound: ['warehouse'],
  warehouseStorage: ['warehouse', 'regulator'],
  warehouseOutbound: ['warehouse'],
  logisticsPickup: ['logistics'],
  logisticsTransit: ['logistics'],
  lineHaulTransit: ['logistics'],
  bondedTransfer: ['logistics'],
  logisticsArrival: ['logistics'],
  customsDeclare: ['customs'],
  customsInspect: ['customs'],
  customsRelease: ['customs'],
  logisticsDeliver: ['logistics'],
  buyerAccept: ['buyer'],
  resolveException: ['regulator'],
  buyerSettle: ['buyer'],
  regulatorAudit: ['regulator'],
  sensitiveDeposit: ['supplier', 'exporter', 'warehouse', 'logistics', 'customs', 'buyer', 'regulator'],
  iotTelemetry: ['warehouse', 'logistics'],
  autoSettle: ['buyer'],
};

/** 方法 -> 前置状态 / 目标状态（'*' 表示任意状态，to:null 表示只存证不改状态） */
const TRANSITIONS = {
  registerProduct: { from: [null], to: 'REGISTERED' },
  addQualityReport: { from: ['REGISTERED', 'QUALITY_CHECKED'], to: 'QUALITY_CHECKED' },
  exportReady: { from: ['REGISTERED', 'QUALITY_CHECKED', 'EXPORT_READY'], to: 'EXPORT_READY' },
  exportManifest: { from: ['EXPORT_READY', 'PICKED_UP', 'WAREHOUSED', 'IN_TRANSIT', 'ARRIVED_PORT'], to: null },
  warehouseInbound: { from: ['PICKED_UP'], to: 'WAREHOUSED' },
  warehouseStorage: { from: ['WAREHOUSED', 'OUTBOUND'], to: null },
  warehouseOutbound: { from: ['WAREHOUSED'], to: 'OUTBOUND' },
  logisticsPickup: { from: ['REGISTERED', 'QUALITY_CHECKED', 'EXPORT_READY'], to: 'PICKED_UP' },
  lineHaulTransit: { from: ['OUTBOUND', 'IN_TRANSIT'], to: 'IN_TRANSIT' },
  logisticsTransit: { from: ['IN_TRANSIT'], to: 'IN_TRANSIT' },
  bondedTransfer: { from: ['IN_TRANSIT', 'BONDED_TRANSIT'], to: 'BONDED_TRANSIT' },
  logisticsArrival: { from: ['BONDED_TRANSIT', 'IN_TRANSIT', 'OUTBOUND'], to: 'ARRIVED_PORT' },
  customsDeclare: { from: ['ARRIVED_PORT', 'DECLARED'], to: 'DECLARED' },
  customsInspect: { from: ['DECLARED', 'CUSTOMS_INSPECTED'], to: 'CUSTOMS_INSPECTED' },
  customsRelease: { from: ['CUSTOMS_INSPECTED', 'DECLARED'], to: 'RELEASED' },
  logisticsDeliver: { from: ['RELEASED'], to: 'DELIVERED' },
  // buyerAccept 的目标状态由验收结论决定（通过 -> ACCEPTED，异常 -> ACCEPTANCE_EXCEPTION），见 HANDLERS.buyerAccept
  buyerAccept: { from: ['DELIVERED', 'ACCEPTED'], to: 'ACCEPTED' },
  // resolveException 的目标状态由处置结论决定（复验通过 -> ACCEPTED，退运/销毁 -> RETURNED），见 HANDLERS.resolveException
  resolveException: { from: ['ACCEPTANCE_EXCEPTION'], to: 'ACCEPTED' },
  // 仅允许在「已验收（ACCEPTED）」状态结算一次；已结算商品再次结算会被状态机拒绝（防重复付款/金额被覆盖）
  buyerSettle: { from: ['ACCEPTED'], to: 'SETTLED' },
  regulatorAudit: { from: '*', to: null },
  sensitiveDeposit: { from: '*', to: null },
  iotTelemetry: { from: '*', to: null }, // 设备采集只存证不改状态
  autoSettle: { from: ['ACCEPTED'], to: 'SETTLED' },
};

const EVENT_META = {
  registerProduct: '商品登记',
  addQualityReport: '质检报告',
  exportReady: '出口备货确认',
  exportManifest: '出口清单存证',
  warehouseInbound: '仓储入库',
  warehouseStorage: '仓储环境记录',
  warehouseOutbound: '仓储出库',
  logisticsPickup: '物流揽收',
  lineHaulTransit: '干线运输',
  logisticsTransit: '运输中转',
  bondedTransfer: '保税转运',
  logisticsArrival: '货物到港',
  customsDeclare: '海关申报',
  customsInspect: '海关查验',
  customsRelease: '海关放行',
  logisticsDeliver: '签收送达',
  buyerAccept: '买家验收',
  resolveException: '验收异常处置',
  buyerSettle: '货款结算',
  regulatorAudit: '监管审计',
  sensitiveDeposit: '敏感单据存证',
  iotTelemetry: 'IoT 可信采集',
  autoSettle: '条件触发自动结算',
};

function emptyState() {
  return { products: {}, productCount: 0, eventCount: 0 };
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

function stateRoot(state) {
  return hashObject(state);
}

function appendEvent(state, product, tx, role, method, data, newStatus, hashData) {
  const evidence = data && typeof data === 'object' ? data : {};
  const event = {
    seq: ++state.eventCount,
    type: method,
    typeLabel: EVENT_META[method] || method,
    actor: tx.caller,
    actorRole: role,
    roleLabel: ROLE_LABELS[role] || role,
    data: evidence,
    // 隐私字段：存证哈希仍对明文计算（授权方可用原文校验）；hashData 为 64 位十六进制时视为已算好的哈希
    dataHash: typeof hashData === 'string' && /^[0-9a-f]{64}$/.test(hashData)
      ? hashData
      : sm3(canonical(hashData || evidence)),
    timestamp: tx.timestamp,
    txHash: tx.hash(),
  };
  product.events.push(event);
  if (newStatus) product.status = newStatus;
  product.updatedAt = tx.timestamp;
  return { ok: true, event };
}

const HANDLERS = {
  registerProduct(state, tx, role) {
    const p = tx.params;
    if (!p.productId || !p.name) return { ok: false, error: '缺少 productId 或 name' };
    if (state.products[p.productId]) return { ok: false, error: '商品编号已存在，不可重复登记' };
    // 字段级隐私（可选）：privateFields 中的字段在链上只保存 SM4 密文，历史交易无此字段则走原路径
    const privateFields = privacy.normalizePrivateFields(p.privateFields);
    const seed = tx.hash();
    const plain = {
      productId: p.productId,
      name: p.name,
      hsCode: p.hsCode || '',
      batchNo: p.batchNo || '',
      origin: p.origin || '',
      destination: p.destination || '',
      quantity: p.quantity || '',
      unit: p.unit || '',
      producer: p.producer || '',
      description: p.description || '',
      imageHash: p.imageHash || '',
    };
    const stored = { ...plain };
    if (privateFields.length) {
      // 后端已预加密的字段保持原样（账本交易里同样没有明文）；直连节点提交的明文由合约兜底加密
      for (const f of privateFields) {
        if (!privacy.isEncrypted(stored[f])) stored[f] = privacy.encryptValue(stored[f], `${seed}:${f}`);
      }
    }
    const product = {
      ...stored,
      createdAt: tx.timestamp,
      updatedAt: tx.timestamp,
      status: 'REGISTERED',
      owner: tx.caller,
      events: [],
    };
    if (privateFields.length) {
      product.privateFields = privateFields;
      product.privacy = { version: 1, alg: 'SM4-CBC', fields: privateFields };
    }
    state.products[p.productId] = product;
    state.productCount++;
    const evidence = p.evidence || {
      name: p.name, hsCode: p.hsCode, batchNo: p.batchNo, origin: p.origin,
      destination: p.destination, quantity: p.quantity, unit: p.unit,
      producer: p.producer, description: p.description, imageHash: p.imageHash,
    };
    let storedEvidence = evidence;
    if (privateFields.length) {
      storedEvidence = { ...evidence };
      for (const f of privateFields) {
        if (storedEvidence[f] !== undefined && !privacy.isEncrypted(storedEvidence[f])) {
          storedEvidence[f] = privacy.encryptValue(storedEvidence[f], `${seed}:${f}`);
        }
      }
      storedEvidence.privateFields = privateFields;
    }
    // 存证哈希优先使用后端对明文计算的 evidenceHash；直连节点时回退为对明文 evidence 计算
    const hashSource = (privateFields.length && p.evidenceHash) ? p.evidenceHash : evidence;
    return appendEvent(state, product, tx, role, 'registerProduct', storedEvidence, 'REGISTERED', hashSource);
  },
};

/** 通用环节处理器工厂；decorate 可在写入事件前规范化/补充 evidence（不改动交易本体，保证 txHash 不变） */
function eventHandler(method, decorate) {
  return (state, tx, role) => {
    const pid = tx.params.productId;
    if (!pid) return { ok: false, error: '缺少 productId' };
    const product = state.products[pid];
    if (!product) return { ok: false, error: `商品 ${pid} 不存在` };
    const ref = tx.params.oracleRef;
    let evidence = tx.params.data || {};
    if (ref) {
      if (!attestationChecker || !attestationChecker(ref)) {
        return { ok: false, error: 'oracleRef 未指向已上链的权威数据断言：自填数据被拒绝' };
      }
      evidence = { ...evidence, oracleRef: ref, oracleAttested: true };
    }
    if (decorate) evidence = decorate(evidence) || evidence;
    return appendEvent(state, product, tx, role, method, evidence, TRANSITIONS[method].to);
  };
}
['addQualityReport', 'exportReady', 'exportManifest', 'warehouseInbound',
  'warehouseStorage', 'warehouseOutbound', 'logisticsPickup', 'lineHaulTransit',
  'logisticsTransit', 'bondedTransfer', 'logisticsArrival', 'customsDeclare',
  'customsInspect', 'customsRelease', 'logisticsDeliver',
  'regulatorAudit', 'sensitiveDeposit'].forEach(m => { HANDLERS[m] = eventHandler(m); });

/**
 * 结算金额校验：严格解析并归一化（见 amount.js）。空值、负数、科学计数法、字母混入一律拒绝。
 * 返回归一化金额字符串，非法返回 null。
 */
function validSettleAmount(data) {
  const d = data || {};
  return normalizeAmount(d.amount);
}

/** 验收结论是否代表「异常」：异常验收进入待监管处置状态，未经处置不允许结算 */
const ABNORMAL_ACCEPT_RE = /异常|不合格|不通过|拒收|拒付|退回|破损|变质|reject/i;
function isAbnormalAccept(data) {
  const d = data || {};
  return ABNORMAL_ACCEPT_RE.test(String(d.result || d.conclusion || d.acceptResult || ''));
}
/** 取商品最近一次验收事件，判断是否验收异常 */
function hasAbnormalAccept(product) {
  const list = (product.events || []).filter(e => e.type === 'buyerAccept');
  const last = list[list.length - 1];
  return !!last && isAbnormalAccept(last.data);
}
/** 是否存在「尚未经监管复验通过处置」的验收异常（异常验收后监管判定复验通过即视为已解除） */
function hasUnresolvedAbnormalAccept(product) {
  const evs = product.events || [];
  let idx = -1;
  for (let i = evs.length - 1; i >= 0; i--) { if (evs[i].type === 'buyerAccept') { idx = i; break; } }
  if (idx < 0 || !isAbnormalAccept(evs[idx].data)) return false;
  for (let i = idx + 1; i < evs.length; i++) {
    if (evs[i].type === 'resolveException' && evs[i].data && evs[i].data.conclusion === '复验通过') return false;
  }
  return true;
}

/**
 * 到货验收：结论为「验收异常」时不进入 ACCEPTED，而是进入 ACCEPTANCE_EXCEPTION（验收异常待处置），
 * 该状态下结算（手动/自动）均被状态机拒绝，须由监管机构 resolveException 处置：
 *   复验通过 -> ACCEPTED（买家可继续结算）；退运出境 / 销毁处置 -> RETURNED（终态，不可结算）。
 */
HANDLERS.buyerAccept = (state, tx, role) => {
  const pid = tx.params.productId;
  const p = state.products[pid];
  if (!p) return { ok: false, error: `商品 ${pid} 不存在` };
  const ref = tx.params.oracleRef;
  let evidence = tx.params.data || {};
  if (ref) {
    if (!attestationChecker || !attestationChecker(ref)) {
      return { ok: false, error: 'oracleRef 未指向已上链的权威数据断言：自填数据被拒绝' };
    }
    evidence = { ...evidence, oracleRef: ref, oracleAttested: true };
  }
  const conclusion = String(evidence.result || evidence.conclusion || '').trim();
  if (!conclusion) return { ok: false, error: '到货验收必须填写验收结论（验收通过 / 验收异常）' };
  const abnormal = isAbnormalAccept(evidence);
  const next = abnormal ? 'ACCEPTANCE_EXCEPTION' : 'ACCEPTED';
  // 注意：evidence 原样落链（不追加字段），保证历史区块用新代码重放时状态根完全一致
  return appendEvent(state, p, tx, role, 'buyerAccept', evidence, next);
};

/** 监管机构处置验收异常：复验通过放行验收，或判退运/销毁进入终态 */
HANDLERS.resolveException = (state, tx, role) => {
  const pid = tx.params.productId;
  const p = state.products[pid];
  if (!p) return { ok: false, error: `商品 ${pid} 不存在` };
  const d = tx.params.data || {};
  const conclusion = String(d.conclusion || '').trim();
  let next = null;
  if (conclusion === '复验通过') next = 'ACCEPTED';
  else if (conclusion === '退运出境' || conclusion === '销毁处置') next = 'RETURNED';
  if (!next) return { ok: false, error: '处置结论必须为「复验通过」「退运出境」或「销毁处置」之一' };
  return appendEvent(state, p, tx, role, 'resolveException', {
    conclusion,
    resolver: String(d.resolver || '').trim() || role,
    remark: String(d.remark || '').trim(),
    fromStatus: 'ACCEPTANCE_EXCEPTION',
    toStatus: next,
  }, next);
};

// 手动货款结算：严格校验金额，并要求最近一次验收不是异常（防止绕过状态机直接结算）
HANDLERS.buyerSettle = (() => {
  const base = eventHandler('buyerSettle', (e) => ({ ...e, amount: validSettleAmount(e) }));
  return (state, tx, role) => {
    const norm = validSettleAmount(tx.params.data);
    if (!norm) {
      return { ok: false, error: '货款结算必须填写大于 0 的有效金额（如 "85000 USD"，最多两位小数，可带币种代码）' };
    }
    const p = state.products[tx.params.productId];
    if (p && hasUnresolvedAbnormalAccept(p)) {
      return { ok: false, error: '买家验收结论为异常，未经监管机构处置（复验通过）不允许结算' };
    }
    return base(state, tx, role);
  };
})();

/** 冷链安全阈值（℃）：超出即视为温控异常，写入事件供结算规则判定 */
const COLD_SAFE_MIN = 2;
const COLD_SAFE_MAX = 8;

/**
 * IoT 可信采集：链上用注册设备公钥验签读数，验签失败直接拒绝上链。
 * 这一步是"可信采集"的核心——业务方即便能调合约，也无法伪造设备读数。
 */
HANDLERS.iotTelemetry = (state, tx, role) => {
  const d = tx.params.data || {};
  const pid = tx.params.productId;
  if (!pid || !state.products[pid]) return { ok: false, error: `商品 ${pid} 不存在` };
  const device = deviceRegistry[d.deviceId];
  if (!device) return { ok: false, error: `设备 ${d.deviceId} 未在联盟注册，采集被拒绝` };
  if (device.role !== role) {
    return { ok: false, error: `设备 ${d.deviceId} 归属 ${device.role}，调用方 ${role} 无权代其采集` };
  }
  if (!d.signature) return { ok: false, error: '缺少设备 SM2 签名，采集被拒绝' };
  if (!verify(deviceSignPayload(d), d.signature, device.publicKey)) {
    return { ok: false, error: '设备签名验签失败：读数被篡改或伪造，采集被拒绝' };
  }
  // 验签通过后再做业务语义检查与阈值判定
  if (d.metric !== device.type) {
    return { ok: false, error: `设备类型 ${device.type} 与采集指标 ${d.metric} 不符` };
  }
  let inRange = true;
  let alert = false;
  if (device.type === 'temperature' || device.type === 'humidity') {
    // 数值型指标必须是有限数值且在物理量程内，避免 "abc"/NaN/超量程垃圾数据被当作「告警读数」写进账本
    const rawVal = d.value;
    const v = typeof rawVal === 'number' ? rawVal : Number(String(rawVal === undefined || rawVal === null ? '' : rawVal).trim());
    if (typeof rawVal === 'boolean' || rawVal === '' || rawVal === null || rawVal === undefined || !Number.isFinite(v)) {
      return { ok: false, error: `${device.name} 读数「${rawVal}」不是有效数值，采集被拒绝` };
    }
    const [, lo, hi] = device.type === 'humidity' ? [null, 0, 100] : [null, -80, 80];
    if (v < lo || v > hi) {
      return { ok: false, error: `读数 ${v} 超出物理量程 [${lo}, ${hi}]，采集被拒绝` };
    }
    inRange = v >= device.safeMin && v <= device.safeMax;
    alert = !inRange;
  } else if (device.type === 'gps') {
    // GPS 读数必须为「纬度,经度」且落在合法经纬度范围
    const m = String(d.value === undefined || d.value === null ? '' : d.value).trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (!m) return { ok: false, error: 'GPS 读数必须为「纬度,经度」格式（如 18.5074,109.9123），采集被拒绝' };
    const lat = Number(m[1]); const lng = Number(m[2]);
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return { ok: false, error: `GPS 坐标 ${lat},${lng} 超出合法经纬度范围，采集被拒绝` };
    }
  }
  const evidence = {
    deviceId: d.deviceId,
    deviceName: device.name,
    metric: d.metric,
    value: d.value,
    unit: d.unit || device.unit,
    ts: d.ts,
    signatureValid: true,
    inRange,
    alert,
    note: alert ? `读数 ${d.value}${d.unit || device.unit} 超出安全区间 [${device.safeMin}, ${device.safeMax}]，已告警` : '设备签名有效，读数在安全区间',
  };
  return appendEvent(state, state.products[pid], tx, role, 'iotTelemetry', evidence, null);
};

/**
 * 自动结算规则引擎（链上执行，所有节点回放一致）：
 * 必须同时满足 4 项条件才放行结算，任一不满足则拒绝并返回缺失原因。
 */
function checkSettleConditions(state, productId) {
  const p = state.products[productId];
  if (!p) return { eligible: false, reasons: ['商品不存在'], checks: [] };
  const evs = p.events || [];
  const has = (type, pred) => evs.some(e => e.type === type && (!pred || pred(e)));
  const qualityOk = has('addQualityReport', e => /合格/.test(String(e.data.result || e.data.conclusion || '')) && !/不合格/.test(String(e.data.result || e.data.conclusion || '')));
  const customsOk = has('customsRelease');
  const temps = evs.filter(e => e.type === 'iotTelemetry' && (e.data.metric === 'temperature'));
  const tempOk = temps.length > 0 && temps.every(e => e.data.inRange === true && e.data.alert !== true);
  const accepted = p.status === 'ACCEPTED' || p.status === 'SETTLED';
  const alreadySettled = p.status === 'SETTLED' || has('autoSettle') || has('buyerSettle');
  const acceptDetail = accepted
    ? undefined
    : (p.status === 'ACCEPTANCE_EXCEPTION' ? '验收异常，待监管机构处置'
      : (p.status === 'RETURNED' ? '已退运/销毁处置，不可结算' : '买家尚未验收'));
  const checks = [
    { key: 'quality', label: '质检合格报告', ok: qualityOk },
    { key: 'customs', label: '海关已放行', ok: customsOk },
    { key: 'coldChain', label: '全程温控达标', ok: tempOk, detail: `${temps.length} 条温控记录，异常 ${temps.filter(e => e.data.alert).length} 条` },
    { key: 'accept', label: '买家已验收', ok: accepted, detail: acceptDetail },
    { key: 'notSettled', label: '尚未结算', ok: !alreadySettled },
  ];
  const reasons = checks.filter(c => !c.ok).map(c => c.label + (c.detail ? `（${c.detail}）` : ''));
  return { eligible: reasons.length === 0, reasons, checks };
}

HANDLERS.autoSettle = (state, tx, role) => {
  const pid = tx.params.productId;
  const cond = checkSettleConditions(state, pid);
  if (!cond.eligible) {
    return { ok: false, error: `自动结算条件未满足：${cond.reasons.join('、')}` };
  }
  const p = state.products[pid];
  const d = tx.params.data || {};
  // 结算金额必须真实有效：严格解析并归一化，拒绝空值、负数、科学计数法、字母混入
  const rawAmt = validSettleAmount(d);
  if (!rawAmt) {
    return { ok: false, error: '自动结算必须填写大于 0 的有效金额（如 "85000 USD"，最多两位小数，可带币种代码）' };
  }
  const evidence = {
    auto: true,
    amount: rawAmt,
    method: String(d.method || 'T/T').trim() || 'T/T',
    ruleVersion: 'SETTLE-RULE-V1',
    checks: cond.checks.map(c => ({ key: c.key, label: c.label, ok: c.ok })),
    note: '规则引擎自动核验 4 项条件全部通过后触发结算',
  };
  return appendEvent(state, p, tx, role, 'autoSettle', evidence, 'SETTLED');
};

/**
 * 执行一笔合约调用。返回 {ok, error, event}。
 * nodeRoles: { [nodeId]: role }
 */
function execute(state, tx, nodeRoles) {
  const method = tx.method;
  // 扩展治理/预言机/沙箱交易由 extensions.js 确定性处理，不触碰合约世界状态，
  // 因此不会改变 stateRoot，也不影响历史账本回放。
  if (EXTENSION_METHODS.has(method)) return { ok: true, extension: true };
  if (!PERMISSIONS[method]) return { ok: false, error: `未知合约方法: ${method}` };
  const role = nodeRoles[tx.caller];
  if (!role) return { ok: false, error: `调用方 ${tx.caller} 不是联盟授权节点` };
  if (!PERMISSIONS[method].includes(role)) {
    return { ok: false, error: `权限不足：${ROLE_LABELS[role] || role} 无权执行「${EVENT_META[method]}」` };
  }
  const rule = TRANSITIONS[method];
  if (rule.from !== '*' && tx.params.productId) {
    const product = state.products[tx.params.productId];
    const current = product ? product.status : null;
    if (!rule.from.includes(current)) {
      return {
        ok: false,
        error: `状态冲突：商品当前状态「${STATUS_LABELS[current] || current || '不存在'}」，不允许执行「${EVENT_META[method]}」`,
      };
    }
  }
  return HANDLERS[method](state, tx, role);
}

/** 只读查询 */
function queryProduct(state, productId) {
  const p = state.products[productId];
  if (!p) return null;
  return JSON.parse(JSON.stringify(p));
}
function queryAll(state) {
  return Object.values(state.products).map(p => ({
    productId: p.productId,
    name: p.name,
    hsCode: p.hsCode,
    origin: p.origin,
    destination: p.destination,
    status: p.status,
    statusLabel: STATUS_LABELS[p.status] || p.status,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    eventCount: p.events.length,
    ...(p.privateFields ? { privateFields: p.privateFields } : {}),
  })).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}
function queryStats(state) {
  const products = Object.values(state.products);
  const byStatus = {};
  products.forEach(p => { byStatus[p.status] = (byStatus[p.status] || 0) + 1; });
  return {
    productCount: products.length,
    eventCount: state.eventCount,
    byStatus: Object.keys(byStatus).map(k => ({ status: k, label: STATUS_LABELS[k] || k, count: byStatus[k] })),
  };
}

/** 存证校验：把用户提供的原始单据内容哈希后与链上事件 dataHash 比对 */
function verifyEvidence(state, productId, eventSeq, rawData) {
  const p = state.products[productId];
  if (!p) return { verified: false, reason: '商品不存在' };
  const ev = p.events.find(e => e.seq === Number(eventSeq));
  if (!ev) return { verified: false, reason: '存证记录不存在' };
  // 商品登记事件的 dataHash 由明文 evidence 计算，privateFields 只是隐私元数据、
  // 并未参与哈希；页面回填事件数据时会带上它，这里剔除后再复算，避免误判为篡改。
  let data = rawData;
  if (ev.type === 'registerProduct' && data && typeof data === 'object' && !Array.isArray(data) && 'privateFields' in data) {
    const { privateFields, ...rest } = data;
    data = rest;
  }
  const computed = sm3(canonical(data));
  return {
    verified: computed === ev.dataHash,
    onChainHash: ev.dataHash,
    computedHash: computed,
    event: ev,
  };
}

module.exports = {
  ROLE_LABELS, STATUS_LABELS, EVENT_META, PERMISSIONS, TRANSITIONS,
  emptyState, cloneState, stateRoot, execute,
  queryProduct, queryAll, queryStats, verifyEvidence,
  setDeviceRegistry, loadDeviceRegistry, deviceSignPayload, checkSettleConditions,
  setAttestationChecker, EXTENSION_METHODS,
  COLD_SAFE_MIN, COLD_SAFE_MAX,
  validSettleAmount, isAbnormalAccept,
};
