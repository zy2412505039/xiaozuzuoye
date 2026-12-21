/** 可观测性路由：链浏览器概览 + Prometheus 指标 + 存储层摘要 */
const express = require('express');
const obs = require('../services/observability.service');
const chain = require('../services/chain.service');

const router = express.Router();

async function safe(res, fn) {
  try { res.json(await fn()); } catch (e) { res.status(502).json({ error: e.message }); }
}

/** 联盟一致性检查：7 节点高度与最新块哈希逐项比对（可接入告警） */
router.get('/observability/consistency', (req, res) => safe(res, () => obs.consistency()));

/** 一次请求拿到趋势图、节点视图状态、Gas、快照、故障注入结论 */
router.get('/observability/overview', (req, res) => safe(res, () => obs.collect()));

/** Prometheus exposition format（text/plain; version=0.0.4） */
router.get('/observability/metrics', async (req, res) => {
  try {
    const snap = await obs.collect();
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(obs.metrics(snap));
  } catch (e) {
    res.status(502).set('Content-Type', 'text/plain; charset=utf-8').send(`# ERROR ${e.message}\n`);
  }
});

/** 单节点存储层摘要（快照 / 归档分片 / 剪枝水位） */
router.get('/storage', (req, res) => safe(res, () => chain.query('/api/chain/storage')));

module.exports = router;
