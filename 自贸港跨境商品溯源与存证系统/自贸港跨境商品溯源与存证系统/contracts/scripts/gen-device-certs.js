/**
 * 为 IoT 设备签发联盟 CA 证书（复用 ca.js 根 CA 与证书格式，零外部依赖）
 *
 * 运行：node scripts/gen-device-certs.js
 * 产物：contracts/nodes/iot-device-certs.json
 *
 * 设计：把设备注册表的 { id, role, name, publicKey } 映射为 CA 证书载荷的
 *       { nodeId, role, roleLabel, publicKey }，由根 CA 私钥做 SM2 签名。
 *       因此设备证书与节点证书共用同一套 verifyCertificate 校验逻辑（有效期 / chainId / 吊销）。
 * 幂等：证书由 chainId + 设备 ID + 设备公钥确定性派生，重复执行结果不变。
 */
const fs = require('fs');
const path = require('path');
const ca = require('../src/ca');

const baseDir = path.resolve(__dirname, '..');
const runtime = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
const registry = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'iot-devices.json'), 'utf8'));
const chainId = runtime.chainId;
const root = ca.ensureRootCA();

const certificates = {};
for (const d of registry.devices) {
  const cert = ca.issueCertificate(root, {
    id: d.id,
    role: d.role,
    roleLabel: d.name,
    publicKey: d.publicKey,
  }, chainId, { issuedAt: '2026-01-01T00:00:00.000Z', years: 10 });
  const check = ca.verifyCertificate(cert, runtime.ca.publicKey, chainId, Date.now(), ca.readRevocations());
  if (!check.ok) throw new Error(`设备 ${d.id} 证书自检失败：${check.reason}`);
  certificates[d.id] = cert;
}

const out = {
  version: 1,
  chainId,
  issuer: root.issuer,
  algorithm: 'SM2-SM3',
  caPublicKey: runtime.ca.publicKey,
  generatedAt: new Date().toISOString(),
  note: 'IoT 设备身份证书：由联盟根 CA 签发，绑定设备 ID / 归属角色 / 设备 SM2 公钥 / chainId / 有效期；采集前须通过 verifyCertificate 校验。',
  certificates,
};
const file = path.join(baseDir, 'nodes', 'iot-device-certs.json');
fs.writeFileSync(file, JSON.stringify(out, null, 2), 'utf8');
console.log(`设备证书已签发：${Object.keys(certificates).length} 张`);
for (const [id, c] of Object.entries(certificates)) console.log(`  ${id}  ${c.serial}  有效期至 ${c.expiresAt.slice(0, 10)}`);
console.log(`产物：${file}`);
