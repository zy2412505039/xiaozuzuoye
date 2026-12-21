/**
 * 后端配置。联盟成员信息直接读取区块链端的运行时配置，保证两端身份一致。
 *
 * 安全说明：
 * - 账号配置只保存 SM3 加盐多轮哈希（passwordSalt / passwordHash / passwordRounds），不保存明文口令；
 * - 演示口令统一为 123456，哈希由 backend/src/services/password.service.js 生成；
 * - 修改口令：node -e "console.log(require('./src/services/password.service').hashNewPassword('新口令'))"
 *   把输出的 salt / hash / rounds 填回对应账号即可；
 * - 令牌密钥与有效期支持环境变量覆盖（JWT_SECRET / TOKEN_TTL_MS），生产环境务必修改密钥。
 */
const fs = require('fs');
const path = require('path');

let chainNodes = [];
try {
  const runtimePath = path.resolve(__dirname, '../../contracts/nodes/validators.runtime.json');
  const runtime = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
  chainNodes = runtime.validators.map(v => ({
    id: v.id, name: v.name, role: v.role, roleLabel: v.roleLabel, url: v.url, port: v.port,
    // 账号身份与链上节点证书绑定：登录令牌携带证书序列号，并提供给前端展示
    certificate: v.certificate ? {
      serial: v.certificate.serial,
      issuer: v.certificate.issuer,
      issuedAt: v.certificate.issuedAt,
      expiresAt: v.certificate.expiresAt,
    } : null,
  }));
} catch (e) {
  console.warn('未找到联盟链运行时配置，请先在 contracts 目录执行 npm run init');
}

/**
 * 令牌签名密钥：优先取环境变量 JWT_SECRET；未设置时为本机首次启动随机生成的 256 位密钥，
 * 落盘到 backend/data/.runtime/jwt-secret（仅本机可读，不随交付包分发、不写入代码）。
 * 这样不再存在「源码里写死的默认密钥」——拿到代码的人无法离线伪造任意角色的令牌。
 */
function resolveJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const runtimeDir = path.join(__dirname, '..', 'data', '.runtime');
  const secretFile = path.join(runtimeDir, 'jwt-secret');
  try {
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    fs.mkdirSync(runtimeDir, { recursive: true });
    const secret = require('crypto').randomBytes(32).toString('hex');
    fs.writeFileSync(secretFile, secret, { encoding: 'utf8', mode: 0o600 });
    console.log(`[安全] 已生成本机令牌签名密钥：${secretFile}（可用 JWT_SECRET 环境变量覆盖）`);
    return secret;
  } catch (e) {
    console.warn(`[安全] 令牌密钥落盘失败（${e.message}），本次启动使用临时随机密钥`);
    return require('crypto').randomBytes(32).toString('hex');
  }
}

/** 角色 -> 链节点身份（含证书序列号）：令牌与前端展示共用 */
function nodeIdentity(role) {
  const n = chainNodes.find(x => x.role === role);
  if (!n) return null;
  return {
    id: n.id,
    name: n.name,
    certificateSerial: n.certificate ? n.certificate.serial : null,
    certificateIssuer: n.certificate ? n.certificate.issuer : null,
    certificateExpiresAt: n.certificate ? n.certificate.expiresAt : null,
  };
}

module.exports = {
  port: Number(process.env.PORT || 3000),
  jwtSecret: resolveJwtSecret(),
  tokenTtlMs: Number(process.env.TOKEN_TTL_MS || 8 * 60 * 60 * 1000),
  nodeIdentity,
  // 安全限流参数：登录失败 5 次/分钟锁定；接口 600 次/分钟；健康检查与指标不计入
  security: {
    loginWindowMs: 60 * 1000,
    loginMaxFailures: 5,
    apiWindowMs: 60 * 1000,
    apiMaxRequests: 600,
  },
  chainNodes,
  accounts: [
    {
      username: 'supplier', role: 'supplier', name: '晨曦跨境食品供应商', contact: '王经理',
      passwordSalt: 'ad070c71cdc717e3a82a0d10', passwordRounds: 1200,
      passwordHash: 'c065abb5398f86d39efa16bb346fbbef17af387f54c69cb66604fe2e9b8aa2de',
    },
    {
      username: 'exporter', role: 'exporter', name: '自贸港跨境出口贸易商', contact: '周外贸',
      passwordSalt: '032faa06de3372fd7c22896b', passwordRounds: 1200,
      passwordHash: '45e5a2c8381fae88706a7fdce35fa2f50af5efe9bb991dd635817b2702a978d8',
    },
    {
      username: 'warehouse', role: 'warehouse', name: '自贸港保税仓储运营方', contact: '吴库管',
      passwordSalt: '83feea3c5621a5dd8dbc5a95', passwordRounds: 1200,
      passwordHash: '2768db581cc9e52c32d85382e3f63c659d8ffeeec69f77c16e6d7867d88688ba',
    },
    {
      username: 'logistics', role: 'logistics', name: '自贸港国际冷链物流', contact: '李主管',
      passwordSalt: 'a678775b96c154198770ead1', passwordRounds: 1200,
      passwordHash: '149acc40d16dac143e741e9a417b67888ace8e0d60a955623018d8cb1c7fefd1',
    },
    {
      username: 'customs', role: 'customs', name: '海口海关', contact: '陈关员',
      passwordSalt: '88d4ef7468ab565a655827cf', passwordRounds: 1200,
      passwordHash: '3f74baaf9da600144172cb1b40e29274779a94c3ff3cbc197bb7b17fd8a594d9',
    },
    {
      username: 'regulator', role: 'regulator', name: '自贸港市场监督管理局', contact: '赵监管',
      passwordSalt: 'f3205eb6be76ce31369dc1fe', passwordRounds: 1200,
      passwordHash: 'c907ed6eb9ed04813d4fde82d4365f55f8aed4c62010d4f1abe7823eda8a69ad',
    },
    {
      username: 'buyer', role: 'buyer', name: '境外采购买家', contact: 'Mr. Smith',
      passwordSalt: '674022914044eb0a90cd8007', passwordRounds: 1200,
      passwordHash: 'f785e32d3315165ef7a0160574ef873f02efbe097e796b2f2693b6950674c49f',
    },
    {
      username: 'public', role: 'public', name: '社会公众', contact: '溯源查询用户',
      passwordSalt: '28223608779d59ff0e104a3a', passwordRounds: 1200,
      passwordHash: '4e5e687cae4ae35907c619f2653a5f2bbd6f0b2a66bf83edff059dabead10e28',
    },
  ],
  roleMeta: {
    supplier: { label: '供应商', nodeId: 'node-supplier' },
    exporter: { label: '出口商', nodeId: 'node-exporter' },
    warehouse: { label: '仓储方', nodeId: 'node-warehouse' },
    logistics: { label: '物流承运商', nodeId: 'node-logistics' },
    customs: { label: '海关', nodeId: 'node-customs' },
    regulator: { label: '监管机构', nodeId: 'node-regulator' },
    buyer: { label: '买家', nodeId: 'node-buyer' },
    public: { label: '社会公众', nodeId: null },
  },
};
