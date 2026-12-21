/**
 * IoT 可信采集 + 条件触发自动结算 单元测试（纯合约层，无需启动节点）
 * 运行：node scripts/test-iot-settlement.js
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const contract = require('../src/contract');
const { Transaction } = require('../src/models');
const { getKeyStore, generateKeyPair, sign: sm2sign } = require('../src/crypto');

let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error('断言失败：' + msg);
  console.log('  ✓ ' + msg);
  passed++;
}

console.log('IoT 可信采集 + 条件触发自动结算 测试');

// 用真实注册表（含设备公私钥），保证测试与生产签名方式一致
const registry = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'nodes', 'iot-devices.json'), 'utf8'));
contract.setDeviceRegistry(registry);
const device = registry.devices.find(d => d.type === 'temperature' && d.role === 'warehouse');
const cold2 = registry.devices.find(d => d.type === 'temperature' && d.role === 'logistics');

// 节点角色：warehouse / logistics / buyer
const nodeKeys = {
  'node-warehouse': getKeyStore('node-warehouse', path.join(require('os').tmpdir(), 'iot-test-keys')),
  'node-logistics': getKeyStore('node-logistics', path.join(require('os').tmpdir(), 'iot-test-keys')),
  'node-buyer': getKeyStore('node-buyer', path.join(require('os').tmpdir(), 'iot-test-keys')),
  'node-supplier': getKeyStore('node-supplier', path.join(require('os').tmpdir(), 'iot-test-keys')),
  'node-regulator': getKeyStore('node-regulator', path.join(require('os').tmpdir(), 'iot-test-keys')),
  'node-customs': getKeyStore('node-customs', path.join(require('os').tmpdir(), 'iot-test-keys')),
};
const roles = {
  'node-warehouse': 'warehouse', 'node-logistics': 'logistics', 'node-buyer': 'buyer',
  'node-supplier': 'supplier', 'node-regulator': 'regulator', 'node-customs': 'customs',
};
const rolesForChain = roles;
let nonce = 0;
function tx(caller, method, params) {
  return Transaction.create({
    contract: 'traceability', method, params, caller,
    nonce: Date.now() + (++nonce), keys: nodeKeys[caller],
  });
}
function devSign(d, payload) {
  return sm2sign(contract.deviceSignPayload(payload), d.privateKey);
}
/** 按状态机推进海关申报->查验->放行，并在结束后恢复调用方指定的状态 */
function passCustoms(s, pid) {
  const saved = s.products[pid].status;
  s.products[pid].status = 'ARRIVED_PORT';
  let r = contract.execute(s, tx('node-customs', 'customsDeclare', { productId: pid, data: { declareNo: 'DEC-' + pid } }), rolesForChain);
  if (!r.ok) throw new Error('申报失败: ' + r.error);
  r = contract.execute(s, tx('node-customs', 'customsInspect', { productId: pid, data: { result: '合格' } }), rolesForChain);
  if (!r.ok) throw new Error('查验失败: ' + r.error);
  r = contract.execute(s, tx('node-customs', 'customsRelease', { productId: pid, data: {} }), rolesForChain);
  if (!r.ok) throw new Error('放行失败: ' + r.error);
  s.products[pid].status = saved;
}

let state = contract.emptyState();
const PID = 'IOT-TEST-001';

// 1) 登记 + 质检合格 + 海关放行 + 买家验收（推进到 ACCEPTED）
assert(contract.execute(state, tx('node-supplier', 'registerProduct', { productId: PID, name: '可信采集测试品' }), rolesForChain).ok, '商品登记成功');
state.products[PID].status = 'QUALITY_CHECKED';
assert(contract.execute(state, tx('node-regulator', 'addQualityReport', { productId: PID, data: { result: '合格', reportNo: 'QC-1' } }), rolesForChain).ok, '质检合格报告上链');
// 专注 IoT 与结算规则：用直接状态推进替代出口/运输的中间环节
state.products[PID].status = 'EXPORT_READY';
assert(contract.execute(state, tx('node-logistics', 'logisticsPickup', { productId: PID, data: {} }), rolesForChain).ok, '揽收');
assert(contract.execute(state, tx('node-warehouse', 'warehouseInbound', { productId: PID, data: {} }), rolesForChain).ok, '入库');

// 2) IoT 采集：合法签名通过
const goodReading = { deviceId: device.id, productId: PID, ts: new Date().toISOString(), metric: 'temperature', value: 4.5, unit: '℃' };
const goodSig = devSign(device, goodReading);
const rOk = contract.execute(state, tx('node-warehouse', 'iotTelemetry', { productId: PID, data: { ...goodReading, signature: goodSig } }), rolesForChain);
assert(rOk.ok, '合法设备签名的温控采集通过并上链');
assert(rOk.event.data.inRange === true && rOk.event.data.alert === false, '安全区间读数标记为正常');

// 3) 篡改读数（复用旧签名）被拒绝
const tampered = { ...goodReading, value: 30 };
const rTamper = contract.execute(state, tx('node-warehouse', 'iotTelemetry', { productId: PID, data: { ...tampered, signature: goodSig } }), rolesForChain);
assert(!rTamper.ok && /验签失败/.test(rTamper.error), '篡改温度读数后验签失败，采集被拒绝');

// 4) 超温读数（正确签名）可通过上链但标记 alert
const hotReading = { ...goodReading, value: 12, ts: new Date().toISOString() };
const hotSig = devSign(device, hotReading);
const rHot = contract.execute(state, tx('node-warehouse', 'iotTelemetry', { productId: PID, data: { ...hotReading, signature: hotSig } }), rolesForChain);
assert(rHot.ok && rHot.event.data.alert === true, '超温读数正确签名后可上链但标记告警');

// 5) 角色越权：物流节点用仓储设备采集被拒绝
const cross = { ...goodReading, deviceId: device.id, ts: new Date().toISOString() };
const rCross = contract.execute(state, tx('node-logistics', 'iotTelemetry', { productId: PID, data: { ...cross, signature: devSign(device, cross) } }), rolesForChain);
assert(!rCross.ok && /无权代其采集/.test(rCross.error), '跨角色使用设备采集被拒绝');

// 6) 结算条件：温控异常时 eligible=false（先完成海关放行，隔离出温控这一变量）
passCustoms(state, PID);
state.products[PID].status = 'ACCEPTED';
let cond = contract.checkSettleConditions(state, PID);
assert(!cond.eligible && cond.checks.find(c => c.key === 'coldChain').ok === false, '存在超温记录时自动结算条件不满足');

// 7) 条件不满足时链上守卫拒绝 autoSettle
const rSettleBlocked = contract.execute(state, tx('node-buyer', 'autoSettle', { productId: PID, data: { amount: '100000' } }), rolesForChain);
assert(!rSettleBlocked.ok, '条件不满足时链上拒绝 autoSettle');

// 8) 新建干净商品：全程温控正常 -> 结算通过
const PID2 = 'IOT-TEST-002';
contract.execute(state, tx('node-supplier', 'registerProduct', { productId: PID2, name: '达标测试品' }), rolesForChain);
state.products[PID2].status = 'QUALITY_CHECKED';
contract.execute(state, tx('node-regulator', 'addQualityReport', { productId: PID2, data: { result: '合格', reportNo: 'QC-2' } }), rolesForChain);
state.products[PID2].status = 'EXPORT_READY';
contract.execute(state, tx('node-logistics', 'logisticsPickup', { productId: PID2, data: {} }), rolesForChain);
contract.execute(state, tx('node-warehouse', 'warehouseInbound', { productId: PID2, data: {} }), rolesForChain);
const okRead = { deviceId: cold2.id, productId: PID2, ts: new Date().toISOString(), metric: 'temperature', value: 5, unit: '℃' };
contract.execute(state, tx('node-logistics', 'iotTelemetry', { productId: PID2, data: { ...okRead, signature: devSign(cold2, okRead) } }), rolesForChain);
passCustoms(state, PID2);
state.products[PID2].status = 'ACCEPTED';
cond = contract.checkSettleConditions(state, PID2);
assert(cond.eligible, '全程温控正常 + 质检合格 + 放行 + 验收时规则预检通过');
const rSettle = contract.execute(state, tx('node-buyer', 'autoSettle', { productId: PID2, data: { amount: '100000', method: 'T/T' } }), rolesForChain);
assert(rSettle.ok && state.products[PID2].status === 'SETTLED', '条件满足时自动结算成功且状态变为已结算');

// 9) 重复结算被拒
const rAgain = contract.execute(state, tx('node-buyer', 'autoSettle', { productId: PID2, data: {} }), rolesForChain);
assert(!rAgain.ok, '重复自动结算被状态机拒绝');

console.log(`\n全部通过：${passed} 项断言。`);
