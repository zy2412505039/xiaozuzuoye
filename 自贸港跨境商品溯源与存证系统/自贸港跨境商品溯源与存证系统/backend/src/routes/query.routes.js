/** 查询类路由：商品列表、溯源轨迹、存证校验、联盟链运行状态 */
const express = require('express');
const chain = require('../services/chain.service');
const config = require('../config');
const privacy = require('../../../contracts/src/privacy');

const router = express.Router();
const { requireAuth, requireRole } = require('../middleware/auth');
const { body, optionalAuth, PRODUCT_ID } = require('../middleware/validate');

const ALLIANCE_ROLES = ['supplier', 'exporter', 'warehouse', 'logistics', 'customs', 'buyer', 'regulator'];

/**
 * 字段级隐私展示：联盟业务角色解密隐私字段，其余角色（含未登录）只看到掩码。
 * 链上世界状态与账本文件始终是 SM4 密文，这里只影响接口返回。
 */
function revealProduct(product, role) {
  if (!product || !Array.isArray(product.privateFields) || !product.privateFields.length) return product;
  const allowed = ALLIANCE_ROLES.includes(role);
  const out = allowed
    ? privacy.decryptFields(product, product.privateFields)
    : privacy.maskFields(product, product.privateFields);
  out.privateFields = product.privateFields;
  out.privateFieldsVisible = allowed;
  out.events = (product.events || []).map(ev => {
    const fields = ev.data && Array.isArray(ev.data.privateFields) ? ev.data.privateFields : [];
    let data = ev.data;
    if (fields.length) data = allowed ? privacy.decryptFields(data, fields) : privacy.maskFields(data, fields);
    // 金额属于商业敏感信息：非联盟角色不返回明文金额
    if (!allowed && data && data.amount !== undefined) data = { ...data, amount: '***' };
    return { ...ev, data };
  });
  return out;
}

/**
 * 统一查询包装：既透传数据，也把节点的业务失败映射为正确的 HTTP 状态码
 * （此前一律 200 返回 {error}，调用方无法凭状态码区分成功/不存在/参数错误）
 */
async function safe(res, fn) {
  try {
    const out = await fn();
    if (out && typeof out === 'object') {
      const msg = String(out.error || '');
      const notFound = /不存在|未找到|不在本地账本|不在账本/.test(msg);
      if (out.ok === false && msg) return res.status(notFound ? 404 : 400).json(out);
      if (out.ok === undefined && msg) return res.status(notFound ? 404 : 502).json(out);
    }
    res.json(out);
  } catch (e) { res.status(502).json({ error: e.message }); }
}

router.get('/products', optionalAuth, (req, res) => safe(res, async () => {
  const list = await chain.query('/api/chain/query/products');
  if (!Array.isArray(list)) return list;
  return list.map(p => revealProduct(p, req.user && req.user.role));
}));
router.get('/stats', (req, res) => safe(res, () => chain.query('/api/chain/query/stats')));
router.get('/trace/:productId', optionalAuth, (req, res) => safe(res, async () => {
  const product = await chain.query('/api/chain/query/product', { productId: req.params.productId });
  return revealProduct(product, req.user && req.user.role);
}));
router.get('/chain/blocks', (req, res) => safe(res, () => chain.query('/api/chain/blocks', { limit: req.query.limit || 30 })));

router.get('/nodes', (req, res) => safe(res, async () => ({
  nodes: await chain.nodesStatus(),
  chainName: '自贸港跨境商品溯源联盟链',
  consensus: '简化 PBFT 三阶段共识 + 完整视图切换 + 状态根校验',
})));

// 完整 PBFT 视图切换证据包
router.get('/view', (req, res) => safe(res, () => chain.viewEvidence()));

// ===== 升级能力：CA / 合约生命周期 / 预言机 / 历史状态树 =====
router.get('/extensions', (req, res) => safe(res, () => chain.query('/api/chain/extensions')));
router.get('/ca', (req, res) => safe(res, () => chain.query('/api/chain/ca')));
router.get('/oracle', (req, res) => safe(res, () => chain.query('/api/chain/oracle')));
router.get('/contracts', (req, res) => safe(res, () => chain.query('/api/chain/contracts')));
router.get('/state/timeline', (req, res) => safe(res, () => chain.query('/api/chain/state/timeline')));
router.get('/state/proof', (req, res) => safe(res, () => chain.query('/api/chain/state/proof', { height: req.query.height })));
router.get('/state', (req, res) => safe(res, () => chain.query('/api/chain/state', {
  height: req.query.height, includeProducts: req.query.includeProducts, productId: req.query.productId,
})));
// 原始治理提交（需自行构造好 quorum 张 SM2 多签）；交互式发起/投票请用 /api/governance/proposals
// 保留 /governance 旧路径兼容已有脚本（upgrade-demo.js 等）
// 写权限：治理类仅监管机构；预言机数据提交限联盟数据相关角色；沙箱调用仅监管机构。均需登录。
router.post('/governance', requireAuth, requireRole('regulator'), (req, res) => safe(res, () => chain.postChain('/api/chain/governance', req.body)));
router.post('/governance/submit', requireAuth, requireRole('regulator'), (req, res) => safe(res, () => chain.postChain('/api/chain/governance', req.body)));
router.post('/oracle/submit', requireAuth, requireRole('regulator', 'supplier', 'exporter', 'customs'),
  body({ record: { type: 'object', required: true, maxKeys: 20, label: '权威数据记录' } }),
  (req, res) => safe(res, () => chain.postChain('/api/chain/oracle/submit', req.body)));
router.post('/contract/call', requireAuth, requireRole('regulator'),
  body({ args: { type: 'array', max: 20, label: '合约调用参数' } }),
  (req, res) => safe(res, () => chain.postChain('/api/chain/contract/call', req.body)));

// 安全：只暴露账号与角色元数据，不返回任何口令相关字段（口令以 SM3 加盐哈希保存在 config 中）
router.get('/meta', (req, res) => res.json({
  roles: config.roleMeta,
  accounts: config.accounts.map(a => ({ username: a.username, role: a.role, name: a.name })),
  auth: { algorithm: 'SM3', salted: true, rounds: config.accounts[0] ? config.accounts[0].passwordRounds : 0 },
}));

const verifySchema = {
  productId: PRODUCT_ID,
  eventSeq: { type: 'number', required: true, integer: true, min: 1, label: '事件序号' },
  data: { type: 'object', maxKeys: 100, label: '原始单据内容' },
};

router.post('/trace/verify', body(verifySchema), (req, res) => {
  const { productId, eventSeq, data } = req.body || {};
  safe(res, () => chain.verifyEvidence(productId, eventSeq, data || {}));
});

/** Merkle 存在性证明：证明某条事件的交易被打包进链上区块 */
router.get('/proof/:txHash', (req, res) => safe(res, () => chain.proof(req.params.txHash)));

module.exports = router;
