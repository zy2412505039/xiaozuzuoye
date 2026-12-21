/**
 * 初始化联盟链：生成节点密钥对、CA 根证书与节点证书、预言机数据源注册表。
 * 幂等：相同输入得到相同证书，重复执行不会改变节点身份或账本。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getKeyStore } = require('../src/crypto');
const ca = require('../src/ca');
const oracle = require('../src/oracle');

const baseDir = path.resolve(__dirname, '..');
const source = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.json'), 'utf8'));

const runtime = JSON.parse(JSON.stringify(source));
runtime.validators = source.validators.map(v => {
  const keys = getKeyStore(v.id, path.join(baseDir, 'data', 'keys'));
  return { ...v, publicKey: keys.publicKey };
});

const runtimePath = path.join(baseDir, 'nodes', 'validators.runtime.json');
fs.writeFileSync(runtimePath, JSON.stringify(runtime, null, 2), 'utf8');

// CA 根密钥 + 7 张节点证书（绑定 nodeId / role / SM2 公钥 / 有效期 / chainId）
const issued = ca.provision(runtimePath);
// 模拟权威数据源：生成 SM2 密钥对，公钥写入联盟共享注册表
const oracles = oracle.provision();

// 字段级隐私：联盟共享 SM4 密钥（所有节点使用同一把，保证密文与 stateRoot 一致）。
// 幂等：已存在则复用，不因重复执行 init 改变既有商品密文。
const privacyKeyPath = path.join(baseDir, 'nodes', 'privacy-key.json');
let privacyKey = null;
try { privacyKey = JSON.parse(fs.readFileSync(privacyKeyPath, 'utf8')); } catch (e) { privacyKey = null; }
if (!privacyKey || !/^[0-9a-fA-F]{32}$/.test(privacyKey.key || '')) {
  privacyKey = {
    version: 1,
    alg: 'SM4-CBC',
    key: crypto.randomBytes(16).toString('hex'),
    createdAt: new Date().toISOString(),
    note: '联盟共享隐私字段加密密钥；7 个节点与后端共用，请勿对外分发',
  };
  fs.writeFileSync(privacyKeyPath, JSON.stringify(privacyKey, null, 2), 'utf8');
}

console.log(`联盟链初始化完成：${runtime.validators.length} 个业务方节点，共识机制 ${runtime.consensus}`);
console.log(`CA 根证书：${issued.root.issuer}，已签发 ${issued.config.validators.length} 张节点证书`);
console.log(`预言机数据源：${oracles.sources.map(s => s.id).join(', ')}`);
module.exports = runtime;
