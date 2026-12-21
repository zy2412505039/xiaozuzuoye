/**
 * 验收异常处置闭环 + 金额严格校验 + IoT 读数校验 单元测试（纯合约层，无需启动节点）
 * 运行：node scripts/test-acceptance-flow.js
 *
 * 覆盖：
 *  - 验收结论为空 / 异常 / 通过 三种分支的状态流转
 *  - 验收异常（ACCEPTANCE_EXCEPTION）状态下手动结算与自动结算均被拒绝
 *  - 监管机构 resolveException：复验通过 -> ACCEPTED 可结算；退运出境/销毁处置 -> RETURNED 终态
 *  - 越权处置、非法结论被拒绝
 *  - 结算金额严格解析（负数、科学计数、字母混写、超两位小数、前导零等全部拒绝，合法金额归一化存储）
 *  - IoT 数值型读数非数字 / 超物理量程、GPS 格式非法被拒绝
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const contract = require('../src/contract');
const { Transaction } = require('../src/models');
const { getKeyStore, sign: sm2sign } = require('../src/crypto');
const { normalizeAmount } = require('../src/amount');

let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error('断言失败：' + msg);
  console.log('  ✓ ' + msg);
  passed++;
}

console.log('验收异常处置闭环 + 金额/IoT 严格校验 测试');

const registry = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'nodes', 'iot-devices.json'), 'utf8'));
contract.setDeviceRegistry(registry);
const tempDevice = registry.devices.find(d => d.type === 'temperature' && d.role === 'warehouse');
const gpsDevice = registry.devices.find(d => d.type === 'gps');

const keyDir = path.join(os.tmpdir(), 'accept-test-keys');
const nodeIds = ['node-supplier', 'node-exporter', 'node-warehouse', 'node-logistics', 'node-customs', 'node-buyer', 'node-regulator'];
const nodeKeys = {};
const roles = {};
for (const id of nodeIds) {
  nodeKeys[id] = getKeyStore(id, keyDir);
  roles[id] = id.replace('node-', '');
}
let nonce = 0;
function tx(caller, method, params) {
  return Transaction.create({
    contract: 'traceability', method, params, caller,
    nonce: Date.now() + (++nonce), keys: nodeKeys[caller],
  });
}
function devSign(device, payload) {
  return sm2sign(contract.deviceSignPayload(payload), device.privateKey);
}
function run(state, caller, method, params) {
  return contract.execute(state, tx(caller, method, params), roles);
}

// ===== 0) 金额解析单元 =====
const good = { '85000': '85000', '85000 USD': '85000 USD', ' 128000.50 usd ': '128000.50 USD', '0.5': '0.5', '100 USDT': '100 USDT' };
for (const [input, expect] of Object.entries(good)) {
  assert(normalizeAmount(input) === expect, `合法金额 ${JSON.stringify(input)} 归一化为 ${JSON.stringify(expect)}`);
}
const bad = ['', '   ', '-500', '-500 USD', '+800', '1e5', '1e3 USD', 'abc123', '85000abc', '800.999', '0085000', '0', '0.00', '1.2.3', 'USD', null, undefined, NaN, Infinity, true];
assert(bad.every(x => normalizeAmount(x) === null), `20 种非法金额全部被拒绝（负数/科学计数/字母混写/三位小数/前导零/零值等）`);

// ===== 工具：按状态机真实推进到 DELIVERED，并写入一条合格温控 =====
const state = contract.emptyState();
function advanceToDelivered(pid, name) {
  const steps = [
    ['node-supplier', 'registerProduct', { productId: pid, name }],
    ['node-regulator', 'addQualityReport', { productId: pid, data: { result: '合格', reportNo: 'QC-' + pid } }],
    ['node-exporter', 'exportReady', { productId: pid, data: { contractNo: 'EXP-1' } }],
    ['node-logistics', 'logisticsPickup', { productId: pid, data: { trackingNo: 'TRK-1' } }],
    ['node-warehouse', 'warehouseInbound', { productId: pid, data: { location: 'A-01' } }],
    ['node-warehouse', 'warehouseOutbound', { productId: pid, data: { outboundNo: 'OUT-1' } }],
    ['node-logistics', 'lineHaulTransit', { productId: pid, data: { flightNo: 'CX-1' } }],
    ['node-logistics', 'bondedTransfer', { productId: pid, data: { bondNo: 'BND-1' } }],
    ['node-logistics', 'logisticsArrival', { productId: pid, data: { port: '海口美兰机场' } }],
    ['node-customs', 'customsDeclare', { productId: pid, data: { declareNo: 'DEC-1' } }],
    ['node-customs', 'customsInspect', { productId: pid, data: { result: '查验无误' } }],
    ['node-customs', 'customsRelease', { productId: pid, data: { releaseNo: 'REL-1' } }],
    ['node-logistics', 'logisticsDeliver', { productId: pid, data: { receiver: '收货人' } }],
  ];
  for (const [caller, method, params] of steps) {
    const r = run(state, caller, method, params);
    if (!r.ok) throw new Error(`推进失败 ${method}: ${r.error}`);
  }
  const reading = { deviceId: tempDevice.id, productId: pid, ts: new Date().toISOString(), metric: 'temperature', value: 4.2, unit: tempDevice.unit };
  const ri = run(state, 'node-warehouse', 'iotTelemetry', { productId: pid, data: { ...reading, signature: devSign(tempDevice, reading) } });
  if (!ri.ok) throw new Error('IoT 温控采集失败: ' + ri.error);
  if (state.products[pid].status !== 'DELIVERED') throw new Error('未推进到 DELIVERED');
}

// ===== 1) 验收结论为空被拒绝 =====
const P1 = 'ACC-TEST-001';
advanceToDelivered(P1, '验收异常测试品');
let r = run(state, 'node-buyer', 'buyerAccept', { productId: P1, data: { result: '', inspector: 'Mr. Smith' } });
assert(!r.ok && /必须填写验收结论/.test(r.error), '验收结论为空被拒绝');

// ===== 2) 验收异常 -> ACCEPTANCE_EXCEPTION，结算被两条路径同时拒绝 =====
r = run(state, 'node-buyer', 'buyerAccept', { productId: P1, data: { result: '验收异常', inspector: 'Mr. Smith', note: '外包装破损' } });
assert(r.ok && state.products[P1].status === 'ACCEPTANCE_EXCEPTION' && contract.isAbnormalAccept(r.event.data),
  '验收异常不进入 ACCEPTED，而是进入 ACCEPTANCE_EXCEPTION（验收异常待处置）');
let cond = contract.checkSettleConditions(state, P1);
const acceptCheck = cond.checks.find(c => c.key === 'accept');
assert(!cond.eligible && acceptCheck.ok === false && /待监管机构处置/.test(acceptCheck.detail || ''),
  '规则预检：验收异常时「买家已验收」不成立并提示待监管处置');

r = run(state, 'node-buyer', 'buyerSettle', { productId: P1, data: { amount: '85000 USD' } });
assert(!r.ok && /状态冲突/.test(r.error), '验收异常待处置状态下手动货款结算被状态机拒绝');

r = run(state, 'node-buyer', 'autoSettle', { productId: P1, data: { amount: '85000 USD' } });
assert(!r.ok, '验收异常待处置状态下自动结算被拒绝');

// ===== 3) 处置权限与非法结论 =====
r = run(state, 'node-buyer', 'resolveException', { productId: P1, data: { conclusion: '复验通过' } });
assert(!r.ok && /权限不足/.test(r.error), '买家越权处置验收异常被拒绝（仅监管机构可处置）');

r = run(state, 'node-regulator', 'resolveException', { productId: P1, data: { conclusion: '直接放行' } });
assert(!r.ok && /处置结论必须为/.test(r.error), '非法处置结论被拒绝');

// ===== 4) 退运处置 -> RETURNED 终态，不可结算且不可再次处置 =====
r = run(state, 'node-regulator', 'resolveException', { productId: P1, data: { conclusion: '退运出境', resolver: '赵监管', remark: '包装破损且温控异常' } });
assert(r.ok && state.products[P1].status === 'RETURNED', '监管判定「退运出境」后状态变为 RETURNED（验收不合格·退运处置）');
r = run(state, 'node-buyer', 'buyerSettle', { productId: P1, data: { amount: '85000 USD' } });
assert(!r.ok, '退运处置后手动结算被拒绝');
r = run(state, 'node-regulator', 'resolveException', { productId: P1, data: { conclusion: '复验通过' } });
assert(!r.ok && /状态冲突/.test(r.error), '退运终态不可再次处置');

// ===== 5) 复验通过 -> ACCEPTED，可继续结算；金额严格校验 =====
const P2 = 'ACC-TEST-002';
advanceToDelivered(P2, '复验通过测试品');
r = run(state, 'node-buyer', 'buyerAccept', { productId: P2, data: { result: '验收异常', inspector: 'Mr. Smith' } });
assert(r.ok && state.products[P2].status === 'ACCEPTANCE_EXCEPTION', '第二个商品同样进入验收异常待处置');
r = run(state, 'node-regulator', 'resolveException', { productId: P2, data: { conclusion: '复验通过', resolver: '赵监管', remark: '复检合格' } });
assert(r.ok && state.products[P2].status === 'ACCEPTED', '监管「复验通过」后状态转为 ACCEPTED');
cond = contract.checkSettleConditions(state, P2);
assert(cond.eligible, '复验通过后规则预检四项条件全部满足');

let rejectedAll = true;
for (const amt of ['-500', '-500 USD', '+800', '1e5', 'abc123', '85000abc', '800.999', '0', '']) {
  const rr = run(state, 'node-buyer', 'buyerSettle', { productId: P2, data: { amount: amt } });
  if (rr.ok || !/大于 0 的有效金额/.test(rr.error)) { rejectedAll = false; console.log('    未拒绝：', JSON.stringify(amt), rr.error || 'OK'); }
}
assert(rejectedAll, '手动结算对 9 种非法金额（含负数、科学计数、字母混写）全部拒绝');
assert(state.products[P2].status === 'ACCEPTED', '非法金额被拒后商品状态保持不变');

r = run(state, 'node-buyer', 'buyerSettle', { productId: P2, data: { amount: ' 85000 usd ', method: 'T/T' } });
assert(r.ok && state.products[P2].status === 'SETTLED', '合法金额结算成功，状态变为 SETTLED');
assert(r.event.data.amount === '85000 USD', '落链金额已归一化（" 85000 usd " -> "85000 USD"）');
r = run(state, 'node-buyer', 'buyerSettle', { productId: P2, data: { amount: '85000 USD' } });
assert(!r.ok, '已结算商品重复结算被拒绝');

// ===== 6) 验收通过 + 自动结算金额严格校验 =====
const P3 = 'ACC-TEST-003';
advanceToDelivered(P3, '自动结算金额校验品');
r = run(state, 'node-buyer', 'buyerAccept', { productId: P3, data: { result: '验收通过', inspector: 'Mr. Smith' } });
assert(r.ok && state.products[P3].status === 'ACCEPTED' && !contract.isAbnormalAccept(r.event.data), '验收通过正常进入 ACCEPTED');
r = run(state, 'node-buyer', 'autoSettle', { productId: P3, data: { amount: '1e5' } });
assert(!r.ok && /大于 0 的有效金额/.test(r.error), '自动结算对科学计数法金额 "1e5" 拒绝');
r = run(state, 'node-buyer', 'autoSettle', { productId: P3, data: { amount: '128000', method: 'T/T' } });
assert(r.ok && state.products[P3].status === 'SETTLED' && r.event.data.amount === '128000', '合法金额 128000 自动结算成功并原样归一化存储');

// ===== 7) IoT 读数校验 =====
const P4 = 'ACC-TEST-004';
advanceToDelivered(P4, 'IoT 读数校验品');
const mkReading = (device, value, metric) => ({ deviceId: device.id, productId: P4, ts: new Date().toISOString(), metric, value, unit: device.unit });
for (const [label, value] of [['非数字', 'abc'], ['空字符串', ''], ['超物理量程', 999]]) {
  const rd = mkReading(tempDevice, value, 'temperature');
  const rr = run(state, 'node-warehouse', 'iotTelemetry', { productId: P4, data: { ...rd, signature: devSign(tempDevice, rd) } });
  assert(!rr.ok, `温控读数${label}（${JSON.stringify(value)}）被链上拒绝：${rr.error}`);
}
{
  const rd = mkReading(gpsDevice, 'abc', 'gps');
  const rr = run(state, 'node-logistics', 'iotTelemetry', { productId: P4, data: { ...rd, signature: devSign(gpsDevice, rd) } });
  assert(!rr.ok && /GPS 读数必须为/.test(rr.error), 'GPS 读数格式非法被链上拒绝');
}
{
  const rd = mkReading(gpsDevice, '95.5,109.9', 'gps');
  const rr = run(state, 'node-logistics', 'iotTelemetry', { productId: P4, data: { ...rd, signature: devSign(gpsDevice, rd) } });
  assert(!rr.ok && /合法经纬度/.test(rr.error), 'GPS 纬度超出 [-90, 90] 被链上拒绝');
}
{
  const rd = mkReading(tempDevice, '4.5', 'temperature');
  const rr = run(state, 'node-warehouse', 'iotTelemetry', { productId: P4, data: { ...rd, signature: devSign(tempDevice, rd) } });
  assert(rr.ok && rr.event.data.inRange === true, '合法数值字符串 "4.5" 仍可正常采集上链');
}

console.log(`\n全部通过：${passed} 项断言。`);
