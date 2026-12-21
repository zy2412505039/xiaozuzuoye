/** 条件触发自动结算路由：规则预检 + 触发结算 */
const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { body, PRODUCT_ID } = require('../middleware/validate');
const settlement = require('../services/settlement.service');

const router = express.Router();

const autoSchema = {
  productId: PRODUCT_ID,
  amount: { type: 'any', label: '结算金额' },
  method: { type: 'string', max: 20, label: '结算方式' },
};

/** 预检：列出每项结算条件的满足情况（任意登录角色可查看） */
router.get('/settlement/check/:productId', requireAuth, async (req, res) => {
  try { res.json(await settlement.check(req.params.productId)); }
  catch (e) { res.status(e.status || 502).json({ ok: false, error: e.message }); }
});

/** 触发：预检通过后由规则引擎提交 autoSettle（仅买家与监管方，避免只读账号触发资金结算） */
router.post('/settlement/auto', requireAuth, requireRole('buyer', 'regulator'), body(autoSchema), async (req, res) => {
  try {
    const { productId, amount, method } = req.body || {};
    res.json(await settlement.execute(productId, { amount, method }));
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

module.exports = router;
