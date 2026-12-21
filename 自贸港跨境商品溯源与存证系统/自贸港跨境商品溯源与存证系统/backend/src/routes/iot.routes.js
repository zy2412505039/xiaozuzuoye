/** IoT 可信采集路由：设备清单、模拟采集上链、本地验签演示 */
const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { body, PRODUCT_ID } = require('../middleware/validate');
const iot = require('../services/iot.service');

const router = express.Router();

const collectSchema = {
  deviceId: { type: 'string', required: true, min: 1, max: 64, label: '设备 ID' },
  productId: PRODUCT_ID,
  value: { type: 'any', label: '采集值' },
};
const verifySchema = {
  deviceId: { type: 'string', required: true, min: 1, max: 64, label: '设备 ID' },
  productId: PRODUCT_ID,
  ts: { type: 'string', required: true, min: 1, max: 40, label: '采集时间' },
  metric: { type: 'string', required: true, min: 1, max: 20, label: '指标' },
  unit: { type: 'string', max: 20, label: '单位' },
  value: { type: 'any', required: true, label: '采集值' },
  signature: { type: 'string', required: true, min: 1, max: 200, label: '签名' },
};

router.get('/iot/devices', requireAuth, (req, res) => {
  res.json({ ok: true, devices: iot.listDevices() });
});

/** 设备 CA 证书信任台账（只读，需登录） */
router.get('/iot/device-certs', requireAuth, (req, res) => {
  res.json({ ok: true, ...iot.deviceTrustView() });
});

/**
 * 模拟一次采集并上链：body { deviceId, productId, value? }
 * 写链操作仅限设备归属方（仓储/物流）与监管方发起；public 等角色只能查看与验签演示
 */
router.post('/iot/collect', requireAuth, requireRole('warehouse', 'logistics', 'regulator'), body(collectSchema), async (req, res) => {
  try {
    const { deviceId, productId, value } = req.body || {};
    if (!deviceId || !productId) return res.status(400).json({ ok: false, error: '缺少 deviceId 或 productId' });
    const result = await iot.collect({ deviceId, productId, value, callerRole: req.user.role });
    res.json({
      ok: true,
      message: 'IoT 采集已签名并上链（链上已验签）',
      deviceId, productId,
      reading: result.reading,
      signature: result.signature,
      certificateSerial: result.certificateSerial,
      certificateIssuer: result.certificateIssuer,
      txHash: result.txHash,
      blockIndex: result.blockIndex,
    });
  } catch (e) {
    res.status(e.status || 400).json({ ok: false, error: e.message });
  }
});

/** 本地验签演示：篡改读数后签名将失效 */
router.post('/iot/verify', requireAuth, body(verifySchema), (req, res) => {
  try { res.json({ ok: true, ...iot.verifyLocal(req.body || {}) }); }
  catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

module.exports = router;
