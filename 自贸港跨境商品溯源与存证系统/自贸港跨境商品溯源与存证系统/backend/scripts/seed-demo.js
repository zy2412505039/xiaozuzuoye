/**
 * 生成一件完整生命周期的演示商品（固定编号 FTZ-2026-0001），方便手工演示溯源查询。
 */
const BASE = process.env.BACKEND_URL || 'http://127.0.0.1:3000';
const PID = 'FTZ-2026-0001';

async function req(path, { method = 'GET', token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json();
  if (!r.ok || data.error) throw new Error(data.error || '请求失败');
  return data;
}
async function login(role) {
  const r = await req('/api/auth/login', { method: 'POST', body: { username: role, password: '123456' } });
  return r.token;
}
const t = {};
const act = (path, body, token) => req(path, { method: 'POST', token, body });

(async () => {
  for (const role of ['supplier', 'exporter', 'warehouse', 'logistics', 'customs', 'regulator', 'buyer']) t[role] = await login(role);
  const steps = [
    ['/api/products/register', {
      productId: PID, name: '智利冷冻车厘子', hsCode: '08092900', batchNo: 'CL-2026-1201',
      origin: '智利', destination: '中国海口', quantity: '2000', unit: 'kg',
      producer: '智利果农合作社', description: '全程冷链空运进口，美兰机场通关',
    }, t.supplier],
    [`/api/products/${PID}/quality`, { data: { reportNo: 'QC-2026-1201', result: '合格', lab: '自贸港检验检疫中心', temp: '-18℃', remark: '抽检合格' } }, t.supplier],
    [`/api/products/${PID}/export-ready`, { data: { contractNo: 'EXP-2026-1201', buyer: '境外采购商', tradeTerms: 'CIF', remark: '出口备货完成' } }, t.exporter],
    [`/api/products/${PID}/export-manifest`, { data: { manifestNo: 'MF-2026-1201', packages: '80 箱', grossWeight: '1620 kg' } }, t.exporter],
    [`/api/products/${PID}/pickup`, { data: { carrier: '自贸港国际冷链物流', pickupLocation: '圣地亚哥仓库', trackingNo: 'TRK-20261201', temp: '-18℃' } }, t.logistics],
    [`/api/products/${PID}/warehouse-inbound`, { data: { warehouse: '自贸港保税仓 A 区', location: 'A-03-12', qty: '2000 kg' } }, t.warehouse],
    [`/api/products/${PID}/warehouse-storage`, { data: { temperature: '-18.2℃', humidity: '42%', note: '温控正常，抽检合格' } }, t.warehouse],
    [`/api/products/${PID}/warehouse-outbound`, { data: { outboundNo: 'OUT-2026-1201', destination: '美兰机场监管区' } }, t.warehouse],
    [`/api/products/${PID}/line-haul`, { data: { carrier: '国际货运航空', flightNo: 'CX-8891', route: '圣地亚哥 → 海口', temp: '-19℃' } }, t.logistics],
    [`/api/products/${PID}/transit`, { data: { location: '圣地亚哥国际机场转运中心', temp: '-19℃', note: '已装机，冷链正常' } }, t.logistics],
    [`/api/products/${PID}/bonded-transfer`, { data: { bondNo: 'BND-2026-1201', from: '保税仓 A 区', to: '口岸监管区' } }, t.logistics],
    [`/api/products/${PID}/arrival`, { data: { port: '海口美兰机场', temp: '-18.5℃', note: '到港卸货完成' } }, t.logistics],
    [`/api/products/${PID}/declare`, { data: { declareNo: 'CN-2026-1201', hsCode: '08092900', value: '85000 USD' } }, t.customs],
    [`/api/products/${PID}/inspect`, { data: { result: '查验无误', inspector: '陈关员', method: 'X光机检' } }, t.customs],
    [`/api/products/${PID}/release`, { data: { releaseNo: 'REL-2026-1201', result: '准予放行' } }, t.customs],
    [`/api/products/${PID}/deliver`, { data: { receiver: '海口果蔬批发市场', signedAt: new Date().toISOString() } }, t.logistics],
    [`/api/products/${PID}/accept`, { data: { result: '验收通过', inspector: 'Mr. Smith', note: '品相与温控符合要求' } }, t.buyer],
    [`/api/products/${PID}/settle`, { data: { amount: '85000 USD', method: 'T/T', settledAt: new Date().toISOString() } }, t.buyer],
    [`/api/products/${PID}/audit`, { data: { result: '全链条合规', auditor: '赵监管', remark: '各环节存证完整' } }, t.regulator],
  ];
  for (const [path, body, token] of steps) await act(path, body, token);
  const trace = await req(`/api/trace/${PID}`);
  console.log(`演示商品 ${PID} 已生成：状态 ${trace.status}，存证事件 ${trace.events.length} 条`);
})().catch(e => { console.error('生成失败:', e.message); process.exit(1); });
