/**
 * IoT 可信采集服务（模拟数据源）：
 * - 设备身份可信：每台注册设备持有联盟根 CA 签发的 SM2 证书（contracts/nodes/iot-device-certs.json），
 *   采集前用 ca.verifyCertificate 校验证书签名 / 有效期 / chainId / 吊销列表，并核对证书公钥与归属角色
 *   是否与设备注册表一致；证书无效一律拒绝签名与上链。
 * - 从联盟设备注册表读取设备私钥，对采集读数做 SM2 签名；
 * - 由设备归属角色对应的联盟节点提交到链上合约 iotTelemetry；
 * - 链上合约用注册公钥验签，签名无效或读数被篡改一律拒绝上链。
 * 演示系统用本地模拟值替代真实传感器；生产环境应由设备端在安全芯片内签名并持有证书私钥。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const chain = require('./chain.service');

const CONTRACTS_DIR = path.join(__dirname, '..', '..', '..', 'contracts');
const REGISTRY_FILE = path.join(CONTRACTS_DIR, 'nodes', 'iot-devices.json');
const CERTS_FILE = path.join(CONTRACTS_DIR, 'nodes', 'iot-device-certs.json');
const RUNTIME_FILE = path.join(CONTRACTS_DIR, 'nodes', 'validators.runtime.json');

let ca = null;
try { ca = require(path.join(CONTRACTS_DIR, 'src', 'ca')); } catch (e) { /* 链模块缺失时降级 */ }

function loadRegistry() {
  try { return JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')); }
  catch (e) { return { devices: [] }; }
}
function loadCerts() {
  try { return JSON.parse(fs.readFileSync(CERTS_FILE, 'utf8')); }
  catch (e) { return { certificates: {} }; }
}
function loadRuntime() {
  try { return JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8')); }
  catch (e) { return { chainId: '', ca: {} }; }
}

/**
 * 设备证书信任校验（复用联盟 CA 体系）
 * 校验链：CA 签名 → 有效期 / chainId / 吊销 → 证书公钥与注册表一致 → 证书角色与设备归属一致
 * 返回 { ok, reason, serial, issuer, expiresAt }；任一环节失败即拒绝采集。
 */
function trustOf(device) {
  const certs = loadCerts();
  const runtime = loadRuntime();
  const cert = (certs.certificates || {})[device.id];
  const base = { ok: false, serial: cert ? cert.serial : null, issuer: cert ? cert.issuer : null, expiresAt: cert ? cert.expiresAt : null };
  if (!cert) return { ...base, reason: '设备未持有联盟 CA 证书，请执行 node scripts/gen-device-certs.js' };
  if (!ca || !runtime.ca || !runtime.ca.publicKey) return { ...base, reason: 'CA 校验模块或根公钥不可用' };
  if (certs.caPublicKey && certs.caPublicKey !== runtime.ca.publicKey) return { ...base, reason: '证书台账的根公钥与链配置不一致' };
  const check = ca.verifyCertificate(cert, runtime.ca.publicKey, runtime.chainId, Date.now(), ca.readRevocations());
  if (!check.ok) return { ...base, reason: `设备证书校验失败：${check.reason}` };
  if (cert.publicKey !== device.publicKey) return { ...base, reason: '证书公钥与设备注册表公钥不一致' };
  if (cert.nodeId !== device.id || cert.role !== device.role) return { ...base, reason: '证书绑定的设备 ID 或归属角色与注册表不一致' };
  return { ...base, ok: true, reason: '证书有效（根 CA 签发、未过期、未吊销、密钥与归属匹配）' };
}

/** 设备身份台账：供接口/前端查看每台设备的证书信任状态 */
function deviceTrustView() {
  const certs = loadCerts();
  const runtime = loadRuntime();
  return {
    issuer: certs.issuer || (runtime.ca && runtime.ca.issuer) || '',
    chainId: certs.chainId || runtime.chainId || '',
    algorithm: certs.algorithm || 'SM2-SM3',
    note: certs.note || '',
    revoked: ca ? ca.readRevocations() : [],
    devices: loadRegistry().devices.map(d => {
      const t = trustOf(d);
      return { id: d.id, name: d.name, type: d.type, role: d.role, certificate: t };
    }),
  };
}

/** 稳定序列化：必须与链端 crypto.canonical 一致 */
function canonical(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

function signPayload(payload, privateKeyPem) {
  return crypto.sign('sm3', Buffer.from(canonical(payload), 'utf8'), privateKeyPem).toString('hex');
}

/** 设备签名载荷：字段与链端 contract.deviceSignPayload 完全一致 */
function payloadOf(d) {
  return { deviceId: d.deviceId, productId: d.productId, ts: d.ts, metric: d.metric, value: d.value, unit: d.unit || '' };
}

/** 列出设备（脱敏：不返回私钥；附带 CA 证书信任状态） */
function listDevices() {
  return loadRegistry().devices.map(d => ({
    id: d.id, name: d.name, type: d.type, role: d.role, unit: d.unit,
    safeMin: d.safeMin, safeMax: d.safeMax,
    certificate: trustOf(d),
  }));
}

/** 读数合法性校验（与链端合约一致）：数值型指标须为有限数值且在物理量程内；GPS 须为合法经纬度 */
function validateReading(device, value) {
  if (device.type === 'temperature' || device.type === 'humidity') {
    const raw = typeof value === 'number' ? value : Number(String(value === undefined || value === null ? '' : value).trim());
    if (typeof value === 'boolean' || value === '' || value === null || value === undefined || !Number.isFinite(raw)) {
      throw new Error(`${device.name} 读数「${value}」不是有效数值，请填写数字`);
    }
    const [lo, hi] = device.type === 'humidity' ? [0, 100] : [-80, 80];
    if (raw < lo || raw > hi) throw new Error(`读数 ${raw} 超出物理量程 [${lo}, ${hi}]`);
    return raw;
  }
  if (device.type === 'gps') {
    const m = String(value === undefined || value === null ? '' : value).trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (!m) throw new Error('GPS 读数必须为「纬度,经度」格式（如 18.5074,109.9123）');
    const lat = Number(m[1]); const lng = Number(m[2]);
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw new Error(`GPS 坐标 ${lat},${lng} 超出合法经纬度范围`);
    return `${lat},${lng}`;
  }
  return value;
}

/** 生成一条模拟读数（可指定 value 以演示正常/超温） */
function simulateReading(deviceId, productId, value) {
  const d = loadRegistry().devices.find(x => x.id === deviceId);
  if (!d) throw new Error(`设备 ${deviceId} 不存在`);
  let v = value;
  if (v === undefined || v === null || v === '') {
    if (d.type === 'temperature') v = Number((d.safeMin + 2 + Math.random() * (d.safeMax - d.safeMin - 3)).toFixed(1));
    else if (d.type === 'humidity') v = Number((d.safeMin + 5 + Math.random() * (d.safeMax - d.safeMin - 10)).toFixed(1));
    else v = `${(18.5 + Math.random() * 3).toFixed(4)},${(109.8 + Math.random() * 2).toFixed(4)}`;
  } else {
    v = validateReading(d, v);
  }
  return {
    deviceId, productId, ts: new Date().toISOString(), metric: d.type, value: v, unit: d.unit,
  };
}

/**
 * 采集并上链：设备证书校验 -> 设备 SM2 签名 -> 归属角色节点提交 -> 合约验签后存证
 * callerRole：发起采集的登录角色。除监管机构（可代管巡检）外，只能采集自己归属的设备，
 * 防止仓储方拿物流方的设备（如冷链温度计）代签读数。
 * 证书校验是额外的身份层：即使角色归属正确，证书过期/吊销/公钥不符也不发放设备签名。
 */
async function collect({ deviceId, productId, value, callerRole }) {
  const device = loadRegistry().devices.find(x => x.id === deviceId);
  if (!device) throw new Error(`设备 ${deviceId} 不存在`);
  if (callerRole && callerRole !== 'regulator' && device.role !== callerRole) {
    throw Object.assign(new Error(`设备 ${deviceId} 归属「${device.role}」，当前角色「${callerRole}」无权驱动该设备采集`), { status: 403 });
  }
  const trust = trustOf(device);
  if (!trust.ok) throw Object.assign(new Error(`设备 ${deviceId} 身份不可信：${trust.reason}`), { status: 403 });
  const reading = simulateReading(deviceId, productId, value);
  const signature = signPayload(payloadOf(reading), device.privateKey);
  const result = await chain.callContract(device.role, 'iotTelemetry', {
    productId,
    data: { ...reading, signature },
  });
  return { ...result, reading, signature, certificateSerial: trust.serial, certificateIssuer: trust.issuer };
}

/** 本地验签演示：给定读数与签名，用注册公钥校验（用于前端篡改演示） */
function verifyLocal({ deviceId, productId, ts, metric, value, unit, signature }) {
  const device = loadRegistry().devices.find(x => x.id === deviceId);
  if (!device) return { verified: false, reason: '设备未注册' };
  const payload = { deviceId, productId, ts, metric, value, unit: unit || '' };
  let verified = false;
  try {
    verified = crypto.verify('sm3', Buffer.from(canonical(payload), 'utf8'), device.publicKey, Buffer.from(signature, 'hex'));
  } catch (e) { verified = false; }
  const trust = trustOf(device);
  return {
    verified,
    reason: verified ? '设备 SM2 签名有效，读数未被篡改' : '验签失败：读数被篡改或签名伪造',
    deviceName: device.name,
    certificate: trust,
  };
}

module.exports = { listDevices, simulateReading, validateReading, collect, verifyLocal,
  signPayload, payloadOf, trustOf, deviceTrustView };
