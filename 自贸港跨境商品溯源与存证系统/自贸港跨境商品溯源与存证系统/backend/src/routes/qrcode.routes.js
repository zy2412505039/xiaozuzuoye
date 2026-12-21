/**
 * 一物一码：为商品生成绑定 productId 的溯源码（二维码），扫码直达溯源页面。
 * 二维码内容 = 溯源页 URL（hash 路由），无需外网，本地运行即可扫码访问。
 */
const express = require('express');
const QRCode = require('qrcode');
const chain = require('../services/chain.service');
const risk = require('../services/scan-risk.service');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

/** 溯源页基础地址：可用环境变量覆盖，默认本地前端地址 */
const TRACE_BASE = process.env.TRACE_BASE_URL || 'http://127.0.0.1:5173/#/trace?product=';

/** 校验商品真实存在：不为不存在的编号生成溯源码（避免出现扫了却查无此物的二维码） */
async function productExists(productId) {
  if (!productId || typeof productId !== 'string') return false;
  const p = await chain.query('/api/chain/query/product', { productId });
  return !!(p && !p.error && p.productId === productId);
}

/** 生成溯源码 PNG（二进制流） */
router.get('/qrcode/:productId.png', async (req, res) => {
  try {
    const productId = req.params.productId;
    if (!(await productExists(productId))) return res.status(404).json({ error: '商品不存在，无法生成溯源码' });
    const url = TRACE_BASE + encodeURIComponent(productId);
    const png = await QRCode.toBuffer(url, {
      errorCorrectionLevel: 'M',
      width: 480,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
    res.type('png').send(png);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** 生成溯源码 DataURL（供前端卡片展示/下载） */
router.get('/qrcode/:productId', async (req, res) => {
  try {
    const productId = req.params.productId;
    if (!(await productExists(productId))) return res.status(404).json({ error: '商品不存在，无法生成溯源码' });
    const url = TRACE_BASE + encodeURIComponent(productId);
    const dataUrl = await QRCode.toDataURL(url, {
      errorCorrectionLevel: 'M',
      width: 480,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
    res.json({ ok: true, productId, url, dataUrl });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** 批量：为所有商品生成溯源码信息 */
router.get('/qrcodes', async (req, res) => {
  try {
    const products = await chain.query('/api/chain/query/products');
    const list = Array.isArray(products) ? products : (products.products || []);
    const items = await Promise.all(list.map(async p => {
      const url = TRACE_BASE + encodeURIComponent(p.productId);
      const dataUrl = await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', width: 360, margin: 2 });
      return { ...p, url, dataUrl };
    }));
    res.json({ ok: true, items });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/**
 * ===== 扫码风控与数据看板（业务层，对标蚂蚁链溯源服务的风险预警后台）=====
 * 说明：/scan/:productId 是「扫码上报」入口（公开，等价于消费者扫码后客户端打点）；
 *       看板与告警接口需登录，复位仅限监管机构。
 */

/** 扫码上报：记录一次扫码并即时返回风险判定 */
router.get('/qrcode/scan/:productId', async (req, res) => {
  try {
    const productId = req.params.productId;
    const exists = await productExists(productId);
    const injected = (req.headers['x-scan-region'] || req.query.region || '').toString().trim();
    const log = risk.record(productId, {
      ip: risk.clientIp(req),
      ua: req.headers['user-agent'],
      region: injected || undefined,
      productExists: exists,
    });
    res.json({ ok: true, scan: log, productExists: exists });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** 看板聚合数据：等级分布、24 小时趋势、规则命中、Top 商品 */
router.get('/qrcode/risk/overview', requireAuth, (req, res) => {
  try { res.json({ ok: true, ...risk.overview() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

/** 风险预警列表 */
router.get('/qrcode/risk/alerts', requireAuth, (req, res) => {
  try { res.json({ ok: true, ...risk.alerts(req.query.limit) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

/** 复位演示数据（仅监管机构） */
router.post('/qrcode/risk/reset', requireAuth, requireRole('regulator'), (req, res) => {
  try { res.json(risk.reset()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
