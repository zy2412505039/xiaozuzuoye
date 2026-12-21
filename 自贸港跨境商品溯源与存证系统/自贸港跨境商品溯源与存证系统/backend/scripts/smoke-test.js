/**
 * 端到端冒烟测试：走完 供应商登记 → 质检 → 物流揽收/中转/到港 → 海关申报/查验/放行 → 签收 → 监管审计 → 溯源 → 存证校验
 * 用法：先启动联盟链与后端，再执行 node scripts/smoke-test.js
 */
const BASE = process.env.BACKEND_URL || 'http://127.0.0.1:3000';

async function request(path, { method = 'GET', token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

async function login(role) {
  const r = await request('/api/auth/login', { method: 'POST', body: { username: role, password: '123456' } });
  if (!r.token) throw new Error(`${role} 登录失败: ${r.error}`);
  return r.token;
}

function show(label, res) {
  console.log(`${res.ok === false || res.error ? '✗' : '✓'} ${label}: ${res.error || (res.message || '成功')}${res.blockIndex ? ' [区块 #' + res.blockIndex + ']' : ''}`);
  if (res.error) throw new Error(res.error);
}

(async () => {
  const tokens = {};
  for (const role of ['supplier', 'exporter', 'warehouse', 'logistics', 'customs', 'regulator', 'buyer', 'public']) {
    tokens[role] = await login(role);
  }
  console.log(`✓ ${Object.keys(tokens).length} 个业务账号登录成功\n`);

  const productId = 'FTZ-' + Date.now();
  show('供应商·商品登记', await request('/api/products/register', {
    method: 'POST', token: tokens.supplier,
    body: {
      productId, name: '新西兰冷冻三文鱼', hsCode: '03031400', batchNo: 'NZ-2026-1201',
      origin: '新西兰', destination: '中国海口', quantity: '1500', unit: 'kg',
      producer: '新西兰深海渔业', description: '全程冷链，空运直达美兰机场',
    },
  }));
  const qualityData = { reportNo: 'QC-2026-1201', result: '合格', lab: '自贸港检验检疫中心', temp: '-18℃', attachmentsHash: 'sha256:qc-report-001' };
  show('供应商·质检报告', await request(`/api/products/${productId}/quality`, { method: 'POST', token: tokens.supplier, body: { data: qualityData } }));
  show('出口商·出口备货', await request(`/api/products/${productId}/export-ready`, { method: 'POST', token: tokens.exporter, body: { data: { contractNo: 'EXP-2026-1201', buyer: '境外采购商', tradeTerms: 'CIF', remark: '备货完成' } } }));
  show('出口商·出口清单', await request(`/api/products/${productId}/export-manifest`, { method: 'POST', token: tokens.exporter, body: { data: { manifestNo: 'MF-2026-1201', packages: '80 箱', grossWeight: '1620 kg' } } }));
  show('物流·揽收', await request(`/api/products/${productId}/pickup`, { method: 'POST', token: tokens.logistics, body: { data: { carrier: '自贸港国际冷链', pickupLocation: '奥克兰仓库', trackingNo: 'TRK-88991' } } }));
  show('仓储·入库', await request(`/api/products/${productId}/warehouse-inbound`, { method: 'POST', token: tokens.warehouse, body: { data: { warehouse: '自贸港保税仓 A 区', location: 'A-03-12', qty: '1500 kg' } } }));
  show('仓储·环境记录', await request(`/api/products/${productId}/warehouse-storage`, { method: 'POST', token: tokens.warehouse, body: { data: { temperature: '-18.2℃', humidity: '42%', checkTime: new Date().toISOString(), note: '温控正常' } } }));
  show('仓储·出库', await request(`/api/products/${productId}/warehouse-outbound`, { method: 'POST', token: tokens.warehouse, body: { data: { outboundNo: 'OUT-2026-1201', destination: '美兰机场监管区' } } }));
  show('物流·干线运输', await request(`/api/products/${productId}/line-haul`, { method: 'POST', token: tokens.logistics, body: { data: { carrier: '国际货运航空', flightNo: 'CX-8891', route: '奥克兰 → 海口', temp: '-19℃' } } }));
  show('物流·中转分拨', await request(`/api/products/${productId}/transit`, { method: 'POST', token: tokens.logistics, body: { data: { location: '奥克兰国际机场转运中心', temp: '-19℃', note: '装机完成' } } }));
  show('物流·保税转运', await request(`/api/products/${productId}/bonded-transfer`, { method: 'POST', token: tokens.logistics, body: { data: { bondNo: 'BND-2026-1201', from: '保税仓 A 区', to: '口岸监管区' } } }));
  show('物流·到港', await request(`/api/products/${productId}/arrival`, { method: 'POST', token: tokens.logistics, body: { data: { port: '海口美兰机场', arrivalTime: new Date().toISOString(), temp: '-18.5℃' } } }));
  show('海关·申报', await request(`/api/products/${productId}/declare`, { method: 'POST', token: tokens.customs, body: { data: { declareNo: 'CN-2026-1201', hsCode: '03031400', value: '85000 USD' } } }));
  show('海关·查验', await request(`/api/products/${productId}/inspect`, { method: 'POST', token: tokens.customs, body: { data: { result: '查验无误', inspector: '陈关员', method: 'X光机检' } } }));
  show('海关·放行', await request(`/api/products/${productId}/release`, { method: 'POST', token: tokens.customs, body: { data: { releaseNo: 'REL-2026-1201', result: '准予放行' } } }));
  show('物流·签收', await request(`/api/products/${productId}/deliver`, { method: 'POST', token: tokens.logistics, body: { data: { receiver: '海口某海鲜市场', signedAt: new Date().toISOString() } } }));
  show('买家·到货验收', await request(`/api/products/${productId}/accept`, { method: 'POST', token: tokens.buyer, body: { data: { result: '验收通过', inspector: 'Mr. Smith', note: '品相与温度符合要求' } } }));
  show('买家·货款结算', await request(`/api/products/${productId}/settle`, { method: 'POST', token: tokens.buyer, body: { data: { amount: '85000 USD', method: 'T/T', settledAt: new Date().toISOString() } } }));
  show('监管·审计批注', await request(`/api/products/${productId}/audit`, { method: 'POST', token: tokens.regulator, body: { data: { result: '全链条合规', auditor: '赵监管' } } }));

  const trace = await request(`/api/trace/${productId}`, { token: tokens.public });
  console.log(`\n✓ 溯源查询: 状态=${trace.status}, 存证事件=${trace.events ? trace.events.length : 0} 条`);
  if (!trace.events || trace.events.length !== 19) throw new Error('溯源事件数量不正确');

  const qualityEvent = trace.events.find(e => e.type === 'addQualityReport');
  const verified = await request('/api/trace/verify', {
    method: 'POST', token: tokens.public,
    body: { productId, eventSeq: qualityEvent.seq, data: qualityData },
  });
  console.log(`✓ 存证校验(原始单据一致): verified=${verified.verified}`);
  if (!verified.verified) throw new Error('存证校验失败');

  const tampered = await request('/api/trace/verify', {
    method: 'POST', token: tokens.public,
    body: { productId, eventSeq: qualityEvent.seq, data: { ...qualityData, result: '不合格' } },
  });
  console.log(`✓ 存证校验(篡改单据): verified=${tampered.verified}`);
  if (tampered.verified) throw new Error('篡改单据居然通过了校验');

  const denied = await request('/api/products/register', {
    method: 'POST', token: tokens.logistics, body: { productId: 'DENIED-001', name: '越权测试' },
  });
  console.log(`✓ 越权访问控制: ${denied.error}`);
  if (!denied.error) throw new Error('越权操作未被拦截');

  console.log('\n全部端到端测试通过。');
})().catch(e => { console.error('\n测试失败:', e.message); process.exit(1); });
