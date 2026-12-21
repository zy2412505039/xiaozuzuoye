/**
 * 条件触发自动结算服务（规则引擎）：
 * - 预检：读取链上商品的完整事件，判定 4 项结算条件是否满足；
 * - 触发：预检通过后，用买家节点提交 autoSettle 交易；
 * - 链上合约会再独立执行同一套规则复核（双保险），任一条件不满足则整笔交易被拒绝。
 * 这样"自动结算"不是后端一句话说了算，而是链上可验证、可审计的规则执行。
 */
const chain = require('./chain.service');
const { normalizeAmount } = require('../../../contracts/src/amount');

const RULES = [
  { key: 'quality', label: '质检合格报告' },
  { key: 'customs', label: '海关已放行' },
  { key: 'coldChain', label: '全程温控达标（IoT 可信采集）' },
  { key: 'accept', label: '买家已验收' },
  { key: 'notSettled', label: '尚未结算' },
];

/** 预检结算条件：从链上商品状态与事件重算规则 */
async function check(productId) {
  const product = await chain.query('/api/chain/query/product', { productId });
  if (!product || product.error || !product.productId) {
    throw Object.assign(new Error(`商品 ${productId} 不存在`), { status: 404 });
  }
  const evs = product.events || [];
  const has = (type, pred) => evs.some(e => e.type === type && (!pred || pred(e)));

  const qualityEv = evs.find(e => e.type === 'addQualityReport' && /合格/.test(String(e.data.result || e.data.conclusion || '')) && !/不合格/.test(String(e.data.result || e.data.conclusion || '')));
  const customsOk = has('customsRelease');
  const temps = evs.filter(e => e.type === 'iotTelemetry' && e.data.metric === 'temperature');
  const tempOk = temps.length > 0 && temps.every(e => e.data.inRange === true && e.data.alert !== true);
  // 只有「验收通过」后的 ACCEPTED（或已结算）才算验收成立；验收异常待处置 / 退运处置均不通过
  const accepted = product.status === 'ACCEPTED' || product.status === 'SETTLED';
  const settled = product.status === 'SETTLED' || has('autoSettle') || has('buyerSettle');
  const acceptDetail = accepted
    ? '已验收'
    : (product.status === 'ACCEPTANCE_EXCEPTION' ? '验收异常，待监管机构处置'
      : (product.status === 'RETURNED' ? '已退运/销毁处置，不可结算' : '买家尚未验收'));

  const checks = [
    { ...RULES[0], ok: !!qualityEv, detail: qualityEv ? `报告编号 ${qualityEv.data.reportNo || '—'}` : '未找到合格质检报告' },
    { ...RULES[1], ok: customsOk, detail: customsOk ? '已放行' : '海关尚未放行' },
    { ...RULES[2], ok: tempOk, detail: `${temps.length} 条温控记录，异常 ${temps.filter(e => e.data.alert).length} 条` },
    { ...RULES[3], ok: accepted, detail: acceptDetail },
    { ...RULES[4], ok: !settled, detail: settled ? '该商品已结算' : '未结算' },
  ];
  const eligible = checks.every(c => c.ok);
  return {
    ok: true,
    productId,
    status: product.status,
    eligible,
    checks,
    tempSummary: temps.map(e => ({ ts: e.data.ts, value: e.data.value, unit: e.data.unit, inRange: e.data.inRange, device: e.data.deviceName })),
    reason: eligible ? '全部条件满足，可触发自动结算' : '存在未满足的条件，自动结算将被链上拒绝',
  };
}

/** 触发自动结算：预检通过后提交 autoSettle（链上再次复核规则） */
async function execute(productId, { amount, method } = {}) {
  const pre = await check(productId);
  if (!pre.eligible) {
    const failed = pre.checks.filter(c => !c.ok).map(c => c.label).join('、');
    throw new Error(`结算条件未满足：${failed}`);
  }
  // 结算金额必须严格合法（>0、最多两位小数、可带 2~5 位币种代码），与链上校验使用同一套规则
  const amtStr = normalizeAmount(amount);
  if (!amtStr) {
    throw new Error('请填写大于 0 的有效结算金额（如 85000 USD；最多两位小数，可带币种代码）');
  }
  const result = await chain.callContract('buyer', 'autoSettle', {
    productId,
    data: { amount: amtStr, method: String(method || 'T/T').trim() || 'T/T' },
  });
  return { ok: true, message: '自动结算已由规则引擎触发并上链', precheck: pre.checks, ...result };
}

module.exports = { check, execute, RULES };
