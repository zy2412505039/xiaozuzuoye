/**
 * 业务写操作路由：每个操作都转为一次链上合约调用，由对应业务方节点签名。
 */
const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { body, params, payload, PRODUCT_ID } = require('../middleware/validate');
const chain = require('../services/chain.service');
const privacySvc = require('../services/privacy.service');

const router = express.Router();

/** 商品编号/名称入参校验：编号会出现在 URL、溯源码与账本键上，限制字符集与长度，避免畸形编号与超长字段 */
const PRODUCT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 统一校验商品登记入参；privateFields 为可选的字段级隐私白名单 */
const registerSchema = {
  productId: PRODUCT_ID,
  name: { type: 'string', required: true, min: 1, max: 120, label: '商品名称' },
  privateFields: { type: 'array', of: 'string', max: 9, label: '隐私字段' },
};

function validateRegisterBody(body) {
  const productId = typeof body.productId === 'string' ? body.productId.trim() : body.productId;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!productId || typeof productId !== 'string') throw new Error('缺少商品编号 productId');
  if (productId.length > 64 || !PRODUCT_ID_RE.test(productId)) {
    throw new Error('商品编号只能包含字母、数字、点、下划线和横线，长度不超过 64，且以字母或数字开头');
  }
  if (!name) throw new Error('缺少商品名称 name');
  if (name.length > 120) throw new Error('商品名称长度不能超过 120 个字符');
  return { ...body, productId, name };
}

/** 统一包装：捕获链上回执中的业务错误，返回可读信息 */
function action(role, method) {
  return async (req, res) => {
    try {
      const productId = req.params.id;
      let callParams;
      if (method === 'registerProduct') callParams = privacySvc.prepareRegister(validateRegisterBody(req.body || {}));
      else callParams = { productId, data: req.body.data || req.body };
      const result = await chain.callContract(role, method, callParams);
      res.json({ ok: true, message: '操作已上链', ...result });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  };
}

/**
 * 19 个业务流转接口共用的入参防护（与其余写接口同一套 VALIDATION_ERROR 错误结构）：
 * - params：校验 URL 上的 :id（复用 PRODUCT_ID，禁止畸形/超长编号穿透到链端）；
 * - payload：约束 data 载荷的字段数、字段名、字符串长度、数组长度与嵌套深度，
 *   未声明的业务字段仍原样透传，只防止超长/畸形字段进入业务层与账本。
 */
const ID_PARAM = { id: PRODUCT_ID };
function guarded(role, method) {
  return [params(ID_PARAM), payload(), action(role, method)];
}
/** 角色由登录身份决定的接口（自检/抽检、环境记录） */
function guardedByLoginRole(method) {
  return [params(ID_PARAM), payload(), (req, res, next) => action(req.user.role, method)(req, res, next)];
}

// 供应商：商品登记
router.post('/products/register', requireAuth, requireRole('supplier'), body(registerSchema), action('supplier', 'registerProduct'));

// 质检：允许供应商自检或监管机构抽检，使用登录角色对应的节点签名
router.post('/products/:id/quality', requireAuth, requireRole('supplier', 'regulator'), ...guardedByLoginRole('addQualityReport'));

// 出口商：出口备货确认、出口清单存证
router.post('/products/:id/export-ready', requireAuth, requireRole('exporter'), ...guarded('exporter', 'exportReady'));
router.post('/products/:id/export-manifest', requireAuth, requireRole('exporter'), ...guarded('exporter', 'exportManifest'));

// 仓储方：入库、环境记录、出库
router.post('/products/:id/warehouse-inbound', requireAuth, requireRole('warehouse'), ...guarded('warehouse', 'warehouseInbound'));
router.post('/products/:id/warehouse-storage', requireAuth, requireRole('warehouse', 'regulator'), ...guardedByLoginRole('warehouseStorage'));
router.post('/products/:id/warehouse-outbound', requireAuth, requireRole('warehouse'), ...guarded('warehouse', 'warehouseOutbound'));

// 物流：揽收、干线运输、中转、保税转运、到港、签收
router.post('/products/:id/pickup', requireAuth, requireRole('logistics'), ...guarded('logistics', 'logisticsPickup'));
router.post('/products/:id/line-haul', requireAuth, requireRole('logistics'), ...guarded('logistics', 'lineHaulTransit'));
router.post('/products/:id/transit', requireAuth, requireRole('logistics'), ...guarded('logistics', 'logisticsTransit'));
router.post('/products/:id/bonded-transfer', requireAuth, requireRole('logistics'), ...guarded('logistics', 'bondedTransfer'));
router.post('/products/:id/arrival', requireAuth, requireRole('logistics'), ...guarded('logistics', 'logisticsArrival'));
router.post('/products/:id/deliver', requireAuth, requireRole('logistics'), ...guarded('logistics', 'logisticsDeliver'));

// 海关：申报、查验、放行
router.post('/products/:id/declare', requireAuth, requireRole('customs'), ...guarded('customs', 'customsDeclare'));
router.post('/products/:id/inspect', requireAuth, requireRole('customs'), ...guarded('customs', 'customsInspect'));
router.post('/products/:id/release', requireAuth, requireRole('customs'), ...guarded('customs', 'customsRelease'));

// 买家：到货验收、货款结算
router.post('/products/:id/accept', requireAuth, requireRole('buyer'), ...guarded('buyer', 'buyerAccept'));
router.post('/products/:id/settle', requireAuth, requireRole('buyer'), ...guarded('buyer', 'buyerSettle'));

// 监管：验收异常处置（复验通过 -> 买家可继续结算；退运出境/销毁处置 -> 终态不可结算）
router.post('/products/:id/resolve-exception', requireAuth, requireRole('regulator'), ...guarded('regulator', 'resolveException'));

// 监管：审计批注
router.post('/products/:id/audit', requireAuth, requireRole('regulator'), ...guarded('regulator', 'regulatorAudit'));

module.exports = router;
