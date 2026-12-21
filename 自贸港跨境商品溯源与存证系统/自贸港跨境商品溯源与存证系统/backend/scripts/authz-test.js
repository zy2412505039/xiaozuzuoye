/**
 * 权限与越权回归（运行中的系统）：验证第五轮加固后的鉴权边界
 * 覆盖：
 *  - 存证：匿名读列表/校验 401；public 校验不返回原文；public 读单条/存证 403；联盟角色可读原文
 *  - IoT：非归属角色驱动他人设备 403；public 采集 403
 *  - 治理：public/buyer 发起/签名/执行提案 403；匿名访问原始治理/预言机/沙箱提交 401；监管机构可读列表
 *  - 结算：warehouse/public 触发自动结算 403
 *  - 商品登记：非法商品编号被入参校验拒绝（400）
 *  - 令牌：用历史默认密钥伪造的令牌被拒绝（401）
 * 运行：node backend/scripts/authz-test.js（需后端与链已启动）
 */
const crypto = require('crypto');
const BASE = 'http://127.0.0.1:3000';

let passed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { console.error(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); process.exitCode = 1; }
}

async function req(method, path, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await r.json(); } catch (e) { json = null; }
  return { status: r.status, body: json || {} };
}

async function login(username, password = '123456') {
  const r = await req('POST', '/api/auth/login', { username, password });
  if (!r.body.token) throw new Error(`登录 ${username} 失败：${r.body.error || r.status}`);
  return r.body.token;
}

(async () => {
  console.log('\n=== 权限边界回归（authz） ===');
  const tokens = {
    public: await login('public'),
    buyer: await login('buyer'),
    warehouse: await login('warehouse'),
    supplier: await login('supplier'),
    regulator: await login('regulator'),
  };

  // ---------- 1. 令牌签名 ----------
  {
    const payload = Buffer.from(JSON.stringify({
      username: 'regulator', role: 'regulator', name: 'x', contact: '', exp: Date.now() + 3600000,
    })).toString('base64url');
    // 用修复前写死在源码里的默认密钥伪造令牌：现在应被拒绝
    const forged = crypto.createHmac('sha256', 'ftz-trace-demo-secret-2026').update(payload).digest('base64url');
    const r = await req('GET', '/api/auth/me', undefined, `${payload}.${forged}`);
    ok('用旧默认密钥伪造的监管令牌被拒绝（401）', r.status === 401, `status=${r.status}`);
    const me = await req('GET', '/api/auth/me', undefined, tokens.regulator);
    ok('真实登录的监管令牌有效', me.status === 200 && me.body.user && me.body.user.role === 'regulator');
  }

  // ---------- 2. 存证 ----------
  let offchainId = null;
  {
    const anon = await req('GET', '/api/evidence/list');
    ok('匿名读取存证列表被拒绝（401）', anon.status === 401, `status=${anon.status}`);

    const pubList = await req('GET', '/api/evidence/list', undefined, tokens.public);
    const items = (pubList.body && pubList.body.items) || [];
    ok('public 登录后可读取脱敏列表', pubList.status === 200 && items.length > 0, `${items.length} 条`);
    ok('列表不含敏感原文/密文', items.every(i => i.sensitive === undefined && i.payload === undefined));
    offchainId = items.length ? items[0].offchainId : null;

    if (!offchainId) {
      // 没有历史存证时：由供应商在一个真实商品上补一条
      const prods = await req('GET', '/api/products');
      const pid = (prods.body[0] || {}).productId;
      const dep = await req('POST', '/api/evidence/deposit', { productId: pid, sensitive: { price: '1 USD' } }, tokens.supplier);
      offchainId = dep.body.offchainId || null;
    }
    ok('存在可用于校验的存证凭证', !!offchainId, offchainId || '');

    if (offchainId) {
      const anonVerify = await req('POST', '/api/evidence/verify', { offchainId });
      ok('匿名调用存证校验被拒绝（401）', anonVerify.status === 401, `status=${anonVerify.status}`);

      const pubVerify = await req('POST', '/api/evidence/verify', { offchainId }, tokens.public);
      ok('public 可校验哈希但拿不到原文', pubVerify.status === 200 && pubVerify.body.verified === true
        && pubVerify.body.sensitive === undefined && pubVerify.body.plaintextVisible === false,
        `verified=${pubVerify.body.verified}`);

      const buyerVerify = await req('POST', '/api/evidence/verify', { offchainId }, tokens.buyer);
      ok('联盟角色（买家）可看到原文并校验一致', buyerVerify.status === 200 && buyerVerify.body.verified === true
        && buyerVerify.body.sensitive !== undefined);

      const pubGet = await req('GET', `/api/evidence/${encodeURIComponent(offchainId)}`, undefined, tokens.public);
      ok('public 读取单条原文被拒绝（403）', pubGet.status === 403, `status=${pubGet.status}`);

      const buyerGet = await req('GET', `/api/evidence/${encodeURIComponent(offchainId)}`, undefined, tokens.buyer);
      ok('联盟角色读取单条成功且不含密文载荷', buyerGet.status === 200 && buyerGet.body.payload === undefined);

      const pubDep = await req('POST', '/api/evidence/deposit', { productId: 'X', sensitive: { a: 1 } }, tokens.public);
      ok('public 提交存证被拒绝（403）', pubDep.status === 403, `status=${pubDep.status}`);
    }

    const badDep = await req('POST', '/api/evidence/deposit', { productId: 'NOT-EXIST-999', sensitive: { a: 1 } }, tokens.supplier);
    ok('对不存在商品存证返回 404（不产生孤儿链下记录）', badDep.status === 404, `status=${badDep.status}`);
  }

  // ---------- 3. IoT ----------
  {
    const dev = await req('GET', '/api/iot/devices', undefined, tokens.warehouse);
    const devices = dev.body.devices || [];
    const warehouseDev = devices.find(d => d.role === 'warehouse');
    const otherDev = devices.find(d => d.role !== 'warehouse');
    const prods = await req('GET', '/api/products');
    const pid = (prods.body[0] || {}).productId || 'ANY-PRODUCT';

    const pubCollect = await req('POST', '/api/iot/collect', { deviceId: (warehouseDev || {}).id, productId: pid, value: '5' }, tokens.public);
    ok('public 触发 IoT 采集被拒绝（403）', pubCollect.status === 403, `status=${pubCollect.status}`);

    if (otherDev) {
      const cross = await req('POST', '/api/iot/collect', { deviceId: otherDev.id, productId: pid, value: '5' }, tokens.warehouse);
      ok('仓储方驱动非归属设备（如物流/温控设备）被拒绝（403）', cross.status === 403, `status=${cross.status} ${cross.body.error || ''}`.trim());
    } else {
      ok('仓储方驱动非归属设备（如物流/温控设备）被拒绝（403）', false, '设备表缺少非仓储设备');
    }
  }

  // ---------- 4. 治理 / 预言机 / 沙箱 ----------
  {
    const anonGov = await req('POST', '/api/governance', { op: 'contractFreeze', params: {} });
    ok('匿名访问原始治理提交被拒绝（401）', anonGov.status === 401, `status=${anonGov.status}`);
    const anonOracle = await req('POST', '/api/oracle/submit', { record: {} });
    ok('匿名访问预言机提交被拒绝（401）', anonOracle.status === 401, `status=${anonOracle.status}`);
    const anonCall = await req('POST', '/api/contract/call', { args: [1, 2] });
    ok('匿名访问沙箱调用被拒绝（401）', anonCall.status === 401, `status=${anonCall.status}`);

    const pubPropose = await req('POST', '/api/governance/proposals', { op: 'contractFreeze', params: { versionKey: 'traceability@1.0.0' } }, tokens.public);
    ok('public 发起治理提案被拒绝（403）', pubPropose.status === 403, `status=${pubPropose.status}`);
    const buyerPropose = await req('POST', '/api/governance/proposals', { op: 'caRevoke', params: { serial: 'x' } }, tokens.buyer);
    ok('买家发起治理提案被拒绝（403）', buyerPropose.status === 403, `status=${buyerPropose.status}`);
    const pubSignAll = await req('POST', '/api/governance/proposals/any-id/sign-all', {}, tokens.public);
    ok('public 一键代签治理提案被拒绝（403）', pubSignAll.status === 403, `status=${pubSignAll.status}`);
    const buyerExec = await req('POST', '/api/governance/proposals/any-id/execute', {}, tokens.buyer);
    ok('买家执行治理提案被拒绝（403）', buyerExec.status === 403, `status=${buyerExec.status}`);
    const buyerRaw = await req('POST', '/api/governance', { op: 'contractFreeze', params: {} }, tokens.buyer);
    ok('买家访问原始治理提交被拒绝（403）', buyerRaw.status === 403, `status=${buyerRaw.status}`);

    const regList = await req('GET', '/api/governance/proposals', undefined, tokens.regulator);
    ok('监管机构可读治理提案列表', regList.status === 200 && Array.isArray(regList.body.proposals));
    const anonList = await req('GET', '/api/governance/proposals');
    ok('匿名读治理提案列表被拒绝（401）', anonList.status === 401, `status=${anonList.status}`);
  }

  // ---------- 5. 结算 ----------
  {
    const pubAuto = await req('POST', '/api/settlement/auto', { productId: 'X', amount: '1 USD' }, tokens.public);
    ok('public 触发自动结算被拒绝（403）', pubAuto.status === 403, `status=${pubAuto.status}`);
    const whAuto = await req('POST', '/api/settlement/auto', { productId: 'X', amount: '1 USD' }, tokens.warehouse);
    ok('仓储方触发自动结算被拒绝（403）', whAuto.status === 403, `status=${whAuto.status}`);
  }

  // ---------- 6. 商品登记入参校验 ----------
  {
    const bad1 = await req('POST', '/api/products/register', { productId: '../evil', name: 'x' }, tokens.supplier);
    ok('非法商品编号（路径字符）被拒绝（400）', bad1.status === 400, `status=${bad1.status}`);
    const bad2 = await req('POST', '/api/products/register', { productId: '__proto__', name: 'x' }, tokens.supplier);
    ok('原型链键名作为商品编号被拒绝（400）', bad2.status === 400, `status=${bad2.status}`);
    const bad3 = await req('POST', '/api/products/register', { productId: 'OK-' + Date.now(), name: '' }, tokens.supplier);
    ok('空商品名称被拒绝（400）', bad3.status === 400, `status=${bad3.status}`);
    const bad4 = await req('POST', '/api/products/register', { productId: 'OK-' + Date.now(), name: 'x' }, tokens.buyer);
    ok('非供应商登记商品被拒绝（403）', bad4.status === 403, `status=${bad4.status}`);
  }

  console.log(`\n权限边界回归通过 ${passed} 项`);
})().catch(e => { console.error('  ✗ 执行异常：' + e.message); process.exitCode = 1; });
