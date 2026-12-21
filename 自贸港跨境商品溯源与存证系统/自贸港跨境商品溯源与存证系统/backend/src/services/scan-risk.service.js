/**
 * 扫码风控与数据看板服务（业务层，不触碰链核心）
 *
 * 对标蚂蚁链溯源服务的「风险预警后台」：记录每次溯源码扫码行为，
 * 用可解释的规则引擎识别重复扫码、异地/窜货、异常频次与疑似仿冒码，
 * 并聚合出趋势看板。所有判定规则都是确定性、可复现的，不引入外部依赖。
 *
 * 地域口径（严谨说明）：
 *  - 本地演示环境无公网 IP 地理库，region 由 X-Scan-Region 请求头 / region 查询参数显式指定，
 *    用于演示「异地扫码」；未指定时按 IP 段给出确定性归类（本地回环 / 内网 / 未知）。
 *  - 生产环境应在此处接入 IP 地理库或网关注入的可信地域头，规则引擎本身无需改动。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.SCAN_RISK_DATA_DIR || path.join(__dirname, '..', '..', 'data');
const STORE_FILE = path.join(DATA_DIR, 'scan-logs.json');
const MAX_LOGS = 5000;

/** 规则参数：集中定义，便于审计与调整 */
const RULES = {
  repeat: { windowMs: 60_000, threshold: 3, level: 'medium', label: '重复扫码' },
  geoHop: { windowMs: 10 * 60_000, distinctRegions: 2, level: 'high', label: '异地扫码/窜货嫌疑' },
  burst: { windowMs: 60_000, threshold: 10, level: 'high', label: '异常扫码频次' },
  unknownRegion: { level: 'low', label: '地域未知' },
  suspectProduct: { level: 'high', label: '疑似仿冒码（商品不存在）' },
};

const LEVEL_ORDER = { none: 0, low: 1, medium: 2, high: 3 };

function loadStore() {
  try {
    const s = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (s && Array.isArray(s.logs)) return s;
  } catch (e) { /* 首次运行或文件损坏，重建 */ }
  return { logs: [] };
}
function saveStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), 'utf8');
}

/** 确定性地域归类：不猜测公网位置，未知即标未知 */
function resolveRegion(ip) {
  if (!ip || ip === '::1' || ip === '127.0.0.1' || ip.startsWith('127.')) return '本地回环';
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return '内网';
  return '未知';
}

function clientIp(req) {
  const fwd = req.headers && req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return (req.ip || (req.socket && req.socket.remoteAddress) || '').replace('::ffff:', '');
}

/**
 * 记录一次扫码并给出风险判定。
 * opts: { ip, ua, region（可信注入的地域）, productExists（商品是否真实存在）, now }
 * 返回单条日志对象（含 rules / level / risk）。
 */
function record(productId, opts = {}) {
  const store = loadStore();
  const now = opts.now || Date.now();
  const ip = opts.ip || 'unknown';
  const derived = resolveRegion(ip);
  const region = opts.region || derived;
  const exists = opts.productExists !== false;
  const ua = String(opts.ua || '').slice(0, 200);

  const recentProduct = store.logs.filter(l => l.productId === productId && now - Date.parse(l.ts) <= Math.max(RULES.repeat.windowMs, RULES.geoHop.windowMs));
  const recentAll = store.logs.filter(l => now - Date.parse(l.ts) <= RULES.burst.windowMs);
  const hits = [];

  const repeats = recentProduct.filter(l => l.ip === ip && now - Date.parse(l.ts) <= RULES.repeat.windowMs).length + 1;
  if (repeats >= RULES.repeat.threshold) {
    hits.push({ rule: 'repeat', label: RULES.repeat.label, level: RULES.repeat.level, detail: `同一商品同一来源 ${RULES.repeat.windowMs / 1000}s 内第 ${repeats} 次扫码` });
  }
  const geoRecent = recentProduct.filter(l => now - Date.parse(l.ts) <= RULES.geoHop.windowMs);
  const regions = new Set([...geoRecent.map(l => l.region), region]);
  if (regions.size >= RULES.geoHop.distinctRegions && region !== '本地回环') {
    hits.push({ rule: 'geoHop', label: RULES.geoHop.label, level: RULES.geoHop.level, detail: `${RULES.geoHop.windowMs / 60000} 分钟内出现 ${regions.size} 个地域：${[...regions].join('、')}` });
  }
  const burst = recentAll.filter(l => l.ip === ip).length + 1;
  if (burst >= RULES.burst.threshold) {
    hits.push({ rule: 'burst', label: RULES.burst.label, level: RULES.burst.level, detail: `同一来源 ${RULES.burst.windowMs / 1000}s 内累计 ${burst} 次扫码` });
  }
  if (region === '未知') {
    hits.push({ rule: 'unknownRegion', label: RULES.unknownRegion.label, level: RULES.unknownRegion.level, detail: '无法判定扫码地域，需人工复核' });
  }
  if (!exists) {
    hits.push({ rule: 'suspectProduct', label: RULES.suspectProduct.label, level: RULES.suspectProduct.level, detail: `编号 ${productId} 在链上商品档案中不存在` });
  }

  const level = hits.reduce((acc, h) => LEVEL_ORDER[h.level] > LEVEL_ORDER[acc] ? h.level : acc, 'none');
  const log = {
    id: `SCAN-${now.toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    productId,
    ts: new Date(now).toISOString(),
    ip,
    region,
    regionSource: opts.region ? '可信注入' : 'IP 段推定',
    ua,
    productExists: exists,
    level,
    risk: level !== 'none',
    rules: hits,
  };
  store.logs.push(log);
  if (store.logs.length > MAX_LOGS) store.logs = store.logs.slice(-MAX_LOGS);
  saveStore(store);
  return log;
}

/** 看板聚合：等级分布、24 小时趋势、规则命中、Top 商品、最近告警 */
function overview(now = Date.now()) {
  const logs = loadStore().logs;
  const levels = { high: 0, medium: 0, low: 0, none: 0 };
  const ruleHits = {};
  const productHits = {};
  const buckets = [];
  const HOUR = 3600_000;
  for (let i = 23; i >= 0; i--) {
    const end = now - i * HOUR;
    buckets.push({ hour: new Date(end).toISOString().slice(0, 13), start: end - HOUR, end, total: 0, risk: 0 });
  }
  for (const l of logs) {
    levels[l.level] = (levels[l.level] || 0) + 1;
    const t = Date.parse(l.ts);
    const b = buckets.find(x => t > x.start && t <= x.end);
    if (b) { b.total++; if (l.risk) b.risk++; }
    for (const r of l.rules || []) ruleHits[r.label] = (ruleHits[r.label] || 0) + 1;
    if (l.risk) productHits[l.productId] = (productHits[l.productId] || 0) + 1;
  }
  return {
    total: logs.length,
    riskCount: logs.filter(l => l.risk).length,
    levels,
    trend: buckets.map(b => ({ hour: b.hour, total: b.total, risk: b.risk })),
    ruleHits: Object.entries(ruleHits).sort((a, b) => b[1] - a[1]).map(([label, count]) => ({ label, count })),
    topProducts: Object.entries(productHits).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([productId, count]) => ({ productId, count })),
    rules: RULES,
    note: '地域由可信注入头或 IP 段确定性推定；生产环境可替换为 IP 地理库，规则引擎不变。',
  };
}

function alerts(limit = 100) {
  const logs = loadStore().logs.filter(l => l.risk).slice().reverse().slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
  return { total: loadStore().logs.filter(l => l.risk).length, items: logs };
}

function reset() {
  saveStore({ logs: [] });
  return { ok: true };
}

module.exports = { RULES, record, overview, alerts, reset, resolveRegion, clientIp };
