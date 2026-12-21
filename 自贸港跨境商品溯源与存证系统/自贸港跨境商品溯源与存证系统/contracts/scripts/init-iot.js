/**
 * 初始化 IoT 设备注册表：为每台冷链/定位设备生成 SM2 密钥对。
 * 私钥用于模拟采集时签名读数，公钥写入合约可读的注册表用于链上验签。
 * 演示系统沿用与 validators.runtime.json 相同的本地密钥托管方式。
 * 运行：node scripts/init-iot.js
 */
const fs = require('fs');
const path = require('path');
const { generateKeyPair } = require('../src/crypto');

const baseDir = path.resolve(__dirname, '..');
const outFile = path.join(baseDir, 'nodes', 'iot-devices.json');

const deviceMeta = [
  { id: 'IOT-COLD-01', name: '保税仓 1 号冷库温控探头', type: 'temperature', role: 'warehouse', unit: '℃', safeMin: 2, safeMax: 8 },
  { id: 'IOT-COLD-02', name: '冷链车 A07 温控探头', type: 'temperature', role: 'logistics', unit: '℃', safeMin: 2, safeMax: 8 },
  { id: 'IOT-HUM-01', name: '保税仓湿度传感器', type: 'humidity', role: 'warehouse', unit: '%RH', safeMin: 35, safeMax: 75 },
  { id: 'IOT-GPS-01', name: '干线运输 GPS 定位器', type: 'gps', role: 'logistics', unit: 'lat,lng', safeMin: null, safeMax: null },
];

const devices = deviceMeta.map(meta => {
  const kp = generateKeyPair();
  return { ...meta, publicKey: kp.publicKey, privateKey: kp.privateKey, algorithm: 'SM2-SM3' };
});

const registry = {
  version: 1,
  note: 'IoT 可信采集设备注册表。私钥仅用于本地模拟采集签名；生产环境应置于设备安全芯片/HSM。',
  devices,
};
fs.writeFileSync(outFile, JSON.stringify(registry, null, 2), 'utf8');
console.log(`已生成 ${devices.length} 台 IoT 设备密钥 → ${outFile}`);
devices.forEach(d => console.log(`  ${d.id} ${d.name} [${d.role}] ${d.type}`));
