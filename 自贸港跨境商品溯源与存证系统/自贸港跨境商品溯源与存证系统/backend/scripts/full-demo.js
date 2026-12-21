/**
 * 一键演示脚本：串起 19 步业务全流程 + IoT 可信采集 + 条件触发自动结算 + 全量升级能力展示。
 *
 * 用法（需先启动联盟链与后端）：
 *   bash demo.sh                      # 根目录一键入口
 *   node backend/scripts/full-demo.js # 直接执行
 *
 * 每次运行生成独立商品编号，不污染已有演示数据；所有交易真实上链并经过 PBFT 共识。
 * 可选演示（Merkle 证明 / 视图证据包）在节点未加载新代码时降级为提示，不影响主流程成功。
 */
const BASE = process.env.BACKEND_URL || 'http://127.0.0.1:3000';
const ROLES = ['supplier', 'exporter', 'warehouse', 'logistics', 'customs', 'regulator', 'buyer', 'public'];
const PASSWORD = '123456';

let passed = 0;
let warned = 0;
const highlights = [];

function hr(title) {
  console.log('\n' + '─'.repeat(66));
  console.log('  ' + title);
  console.log('─'.repeat(66));
}
function ok(label, extra = '') {
  passed++;
  console.log(`  ✓ ${label}${extra ? '  ' + extra : ''}`);
}
function warn(label, extra = '') {
  warned++;
  console.log(`  ! ${label}${extra ? '  ' + extra : ''}`);
}
function fatal(msg) { throw new Error(msg); }

async function request(path, { method = 'GET', token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  try { return await res.json(); } catch (e) { return { error: `HTTP ${res.status} 非 JSON 响应` }; }
}
async function login(role) {
  const r = await request('/api/auth/login', { method: 'POST', body: { username: role, password: PASSWORD } });
  if (!r.token) fatal(`${role} 登录失败: ${r.error}`);
  return r.token;
}
function step(label, res) {
  if (res.error || res.ok === false) fatal(`${label} 失败: ${res.error}`);
  ok(label, res.blockIndex ? `[区块 #${res.blockIndex}]` : (res.message || ''));
  return res;
}

(async () => {
  const t0 = Date.now();
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║   自贸港跨境商品溯源与存证系统 · 一键全流程演示                ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');

  // ── 阶段 0：环境检查 ──────────────────────────────────────────
  hr('阶段 0 / 运行环境检查');
  const health = await request('/api/health');
  if (!health.ok) fatal('后端未启动，请先执行 bash start-all.sh');
  ok('后端网关在线', health.service || '');
  const nodes = await request('/api/nodes');
  const online = (nodes.nodes || []).filter(n => n.online);
  if (online.length < 5) fatal(`联盟节点不足（在线 ${online.length} 个，PBFT 需要 ≥5）`);
  ok('联盟链节点在线', `${online.length}/${(nodes.nodes || []).length} 个`);
  const fe = await fetch('http://127.0.0.1:5173/').then(r => r.status).catch(() => 0);
  if (fe === 200) ok('前端页面在线', 'http://127.0.0.1:5173/');
  else warn('前端未启动', '演示数据仍已上链，可稍后打开页面查看');

  // ── 阶段 1：角色登录 ──────────────────────────────────────────
  hr('阶段 1 / 业务方身份登录（HMAC 令牌 + RBAC）');
  const tokens = {};
  for (const role of ROLES) tokens[role] = await login(role);
  ok(`${ROLES.length} 个业务账号登录成功`, ROLES.join(' / '));

  const productId = 'DEMO-' + Date.now();
  const P = `/api/products/${productId}`;
  const post = (path, token, body) => request(path, { method: 'POST', token, body });
  const act = async (label, path, token, data) => step(label, await post(path, token, { data }));

  // ── 阶段 2：19 步业务全流程 ───────────────────────────────────
  hr('阶段 2 / 19 步跨境全流程（每步真实上链，经 PBFT 共识）');
  step('01 供应商·商品登记', await post('/api/products/register', tokens.supplier, {
    productId, name: '新西兰冷冻三文鱼', hsCode: '03031400', batchNo: 'NZ-2026-1201',
    origin: '新西兰', destination: '中国海口', quantity: '1500', unit: 'kg',
    producer: '新西兰深海渔业', description: '全程冷链，空运直达美兰机场',
  }));
  const qualityData = { reportNo: 'QC-2026-1201', result: '合格', lab: '自贸港检验检疫中心', temp: '-18℃', attachmentsHash: 'sm3:qc-report-001' };
  await act('02 供应商·质检报告', `${P}/quality`, tokens.supplier, qualityData);
  await act('03 出口商·出口备货', `${P}/export-ready`, tokens.exporter, { contractNo: 'EXP-2026-1201', buyer: '境外采购商', tradeTerms: 'CIF', remark: '备货完成' });
  await act('04 出口商·出口清单', `${P}/export-manifest`, tokens.exporter, { manifestNo: 'MF-2026-1201', packages: '80 箱', grossWeight: '1620 kg' });
  await act('05 物流·揽收', `${P}/pickup`, tokens.logistics, { carrier: '自贸港国际冷链', pickupLocation: '奥克兰仓库', trackingNo: 'TRK-88991' });
  await act('06 仓储·入库', `${P}/warehouse-inbound`, tokens.warehouse, { warehouse: '自贸港保税仓 A 区', location: 'A-03-12', qty: '1500 kg' });
  await act('07 仓储·环境记录', `${P}/warehouse-storage`, tokens.warehouse, { temperature: '4.2℃', humidity: '42%', checkTime: new Date().toISOString(), note: '温控正常' });

  // IoT 可信采集 ①：保税仓温控探头（设备 SM2 签名 → 链上公钥验签）
  const iot1 = step('   ⊗ IoT 可信采集 · 保税仓温控', await post('/api/iot/collect', tokens.warehouse, { deviceId: 'IOT-COLD-01', productId }));
  const firstReading = { ...iot1.reading, signature: iot1.signature };

  await act('08 仓储·出库', `${P}/warehouse-outbound`, tokens.warehouse, { outboundNo: 'OUT-2026-1201', destination: '美兰机场监管区' });
  await act('09 物流·干线运输', `${P}/line-haul`, tokens.logistics, { carrier: '国际货运航空', flightNo: 'CX-8891', route: '奥克兰 → 海口', temp: '4.0℃' });

  // IoT 可信采集 ②：冷链车温控探头
  const iot2 = step('   ⊗ IoT 可信采集 · 冷链车温控', await post('/api/iot/collect', tokens.logistics, { deviceId: 'IOT-COLD-02', productId }));

  await act('10 物流·中转分拨', `${P}/transit`, tokens.logistics, { location: '奥克兰国际机场转运中心', temp: '4.1℃', note: '装机完成' });
  await act('11 物流·保税转运', `${P}/bonded-transfer`, tokens.logistics, { bondNo: 'BND-2026-1201', from: '保税仓 A 区', to: '口岸监管区' });
  await act('12 物流·到港', `${P}/arrival`, tokens.logistics, { port: '海口美兰机场', arrivalTime: new Date().toISOString(), temp: '4.3℃' });
  await act('13 海关·申报', `${P}/declare`, tokens.customs, { declareNo: 'CN-2026-1201', hsCode: '03031400', value: '85000 USD' });
  await act('14 海关·查验', `${P}/inspect`, tokens.customs, { result: '查验无误', inspector: '陈关员', method: 'X光机检' });
  await act('15 海关·放行', `${P}/release`, tokens.customs, { releaseNo: 'REL-2026-1201', result: '准予放行' });
  await act('16 物流·签收', `${P}/deliver`, tokens.logistics, { receiver: '海口某海鲜市场', signedAt: new Date().toISOString() });

  // ── 阶段 3：结算规则预检拦截（条件不满足） ────────────────────
  hr('阶段 3 / 条件触发自动结算 · 规则引擎');
  const preEarly = await request(`/api/settlement/check/${productId}`, { token: tokens.buyer });
  if (preEarly.eligible) fatal('验收前预检竟然判定为可结算');
  ok('验收前规则预检', `eligible=false，未满足：${preEarly.checks.filter(c => !c.ok).map(c => c.label).join('、')}`);
  const blocked = await post('/api/settlement/auto', tokens.buyer, { productId, amount: '85000 USD' });
  if (!blocked.error) fatal('条件未满足时自动结算未被拦截');
  ok('提前触发自动结算被拦截', blocked.error);

  await act('17 买家·到货验收', `${P}/accept`, tokens.buyer, { result: '验收通过', inspector: 'Mr. Smith', note: '品相与温度符合要求' });
  const preOk = await request(`/api/settlement/check/${productId}`, { token: tokens.buyer });
  if (!preOk.eligible) fatal('全部条件满足后预检仍判定不可结算');
  ok('验收后规则预检', `5 项条件全部满足，温控记录 ${preOk.tempSummary.length} 条、异常 0 条`);
  preOk.checks.forEach(c => console.log(`      · ${c.ok ? '✓' : '✗'} ${c.label} — ${c.detail}`));
  const settled = await post('/api/settlement/auto', tokens.buyer, { productId, amount: '85000 USD', method: 'T/T' });
  if (settled.error) fatal(`自动结算失败: ${settled.error}`);
  step('18 规则引擎·自动结算（链上复核）', settled);
  highlights.push('自动结算由链上合约独立复核 5 项规则后执行');

  await act('19 监管·审计批注', `${P}/audit`, tokens.regulator, { result: '全链条合规', auditor: '赵监管' });

  // ── 阶段 4：溯源与存证校验 ────────────────────────────────────
  hr('阶段 4 / 溯源查询与存证校验（SM3 摘要逐字节比对）');
  const trace = await request(`/api/trace/${productId}`, { token: tokens.public });
  if (!trace.events || trace.events.length < 19) fatal('溯源事件数量异常');
  ok('全链条溯源', `状态 ${trace.status}，存证事件 ${trace.events.length} 条（19 步业务 + 2 条 IoT 采集）`);
  const qualityEvent = trace.events.find(e => e.type === 'addQualityReport');
  const verified = await post('/api/trace/verify', tokens.public, { productId, eventSeq: qualityEvent.seq, data: qualityData });
  if (!verified.verified) fatal('原始单据存证校验失败');
  ok('原始单据校验通过', 'verified=true');
  const tampered = await post('/api/trace/verify', tokens.public, { productId, eventSeq: qualityEvent.seq, data: { ...qualityData, result: '不合格' } });
  if (tampered.verified) fatal('篡改单据居然通过校验');
  ok('篡改单据被检出', 'verified=false');
  const denied = await post('/api/products/register', tokens.logistics, { productId: 'DENIED-001', name: '越权测试' });
  if (!denied.error) fatal('越权操作未被拦截');
  ok('越权访问控制生效', denied.error);

  // ── 阶段 5：一物一码 ──────────────────────────────────────────
  hr('阶段 5 / 一物一码');
  const qr = await request(`/api/qrcode/${productId}`);
  if (!qr.dataUrl) fatal('二维码生成失败');
  ok('生成溯源二维码', `${qr.url}（PNG ${Math.round(qr.dataUrl.length / 1024)} KB）`);

  // ── 阶段 6：SM4 链下存证 ──────────────────────────────────────
  hr('阶段 6 / 敏感单据链下存证（SM4-CBC 加密 + 链上 SM3 摘要）');
  const dep = await post('/api/evidence/deposit', tokens.buyer, {
    productId, category: '商业发票',
    sensitive: { invoiceNo: 'INV-2026-1201', amount: '85000 USD', contractNo: 'EXP-2026-1201', tradeTerms: 'CIF' },
    summary: { docType: '商业发票', currency: 'USD' },
  });
  if (dep.error) fatal(`链下存证失败: ${dep.error}`);
  ok('敏感原文加密落盘 + 哈希上链', `${dep.offchainId} [区块 #${dep.blockIndex}]`);
  const evOk = await post('/api/evidence/verify', tokens.buyer, { offchainId: dep.offchainId });
  if (!evOk.verified) fatal('链下原文与链上摘要校验失败');
  ok('原文重算哈希与链上一致', `verified=true  ${evOk.computedHash.slice(0, 16)}…`);
  const evBad = await post('/api/evidence/verify', tokens.buyer, { offchainId: dep.offchainId, tamper: { amount: '999999 USD' } });
  if (evBad.verified) fatal('篡改金额未被检出');
  ok('篡改金额被检出', 'verified=false');

  // ── 阶段 7：IoT 签名篡改演示 ──────────────────────────────────
  hr('阶段 7 / IoT 设备 SM2 签名防篡改');
  const vOk = await post('/api/iot/verify', tokens.public, firstReading);
  if (!vOk.verified) fatal('原始设备读数验签失败');
  ok('原始读数验签通过', `${firstReading.value}${firstReading.unit} — ${vOk.reason}`);
  const vBad = await post('/api/iot/verify', tokens.public, { ...firstReading, value: 33 });
  if (vBad.verified) fatal('篡改读数未验签失败');
  ok('篡改读数验签失败', vBad.reason);
  ok('两条 IoT 读数均链上验签通过', `${iot1.reading.value}${iot1.reading.unit} / ${iot2.reading.value}${iot2.reading.unit}`);

  // ── 阶段 8：Merkle 存在性证明（可选，需新节点代码） ───────────
  hr('阶段 8 / Merkle 存在性证明与 PBFT 视图证据包（可选能力）');
  const proof = await request(`/api/proof/${trace.events[0].txHash}`, { token: tokens.public });
  if (proof.verified && proof.proof) {
    ok('Merkle 存在性证明', `区块 #${proof.blockIndex}，proof ${proof.proof.length} 层（单交易区块根即叶子哈希），根 ${String(proof.merkleRoot).slice(0, 16)}…`);
    highlights.push('单事件 Merkle proof 可离线复验');
  } else warn('Merkle 证明接口不可用', '需重启链节点加载新版代码（/api/chain/proof）');
  const view = await request('/api/view');
  if (view.view !== undefined) {
    ok('PBFT 视图证据包', `view=${view.view} primary=${view.primary} mode=${view.mode} 检查点=#${view.stableCheckpoint && view.stableCheckpoint.index}`);
    highlights.push('完整视图切换证据包可查询');
  } else warn('视图证据包接口不可用', '需重启后端加载新版代码（/api/view）');

  // ── 汇总 ──────────────────────────────────────────────────────
  const finalNodes = await request('/api/nodes');
  const heights = (finalNodes.nodes || []).filter(n => n.online).map(n => n.height);
  const height = heights.length ? (Math.min(...heights) === Math.max(...heights) ? `#${heights[0]}` : `#${Math.min(...heights)}~#${Math.max(...heights)}`) : '—';
  hr('演示完成 · 结果汇总');
  console.log(`  商品编号   ${productId}`);
  console.log(`  最终状态   ${trace.status}`);
  console.log(`  存证事件   ${trace.events.length} 条`);
  console.log(`  链高度     ${height}`);
  console.log(`  检查通过   ${passed} 项    降级提示 ${warned} 项`);
  console.log(`  总耗时     ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  console.log(`  溯源链接   http://127.0.0.1:5173/#/trace?product=${productId}`);
  if (highlights.length) console.log(`  本场亮点   ${highlights.join('；')}`);
  console.log('\n  一键演示全部通过，可在前端页面查看链上数据与区块链浏览器。\n');
})().catch(e => { console.error('\n演示失败:', e.message); process.exit(1); });
