/**
 * 敏感单据链下存证路由：
 * - 敏感字段（价格/合同号/贸易条款）存链下库；
 * - 链上仅写 offchainId + SM3 哈希 + 非敏感摘要；
 * - 校验时用链下原文重算哈希，与链上比对。
 *
 * 权限边界：
 * - deposit：仅 7 个联盟业务角色，且商品必须已存在（避免链下写出孤儿记录、避免任意编号占位）；
 * - verify ：需登录；联盟角色可看到原文并比对，社会公众（public）只得到「一致/不一致」结论与两侧哈希，不返回原文；
 * - list   ：需登录（防止匿名枚举凭证号）；仅返回脱敏元数据；
 * - 单条读取：仅联盟业务角色，不返回密文 payload。
 */
const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { body, PRODUCT_ID } = require('../middleware/validate');
const offchain = require('../services/offchain.service');
const chain = require('../services/chain.service');

const router = express.Router();
/** 联盟业务角色：可提交存证、读取敏感原文；public（社会公众）仅可校验哈希，不得读取原文 */
const ALLIANCE_ROLES = ['supplier', 'exporter', 'warehouse', 'logistics', 'customs', 'buyer', 'regulator'];

const depositSchema = {
  productId: PRODUCT_ID,
  category: { type: 'string', max: 40, label: '单据类别' },
  sensitive: { type: 'object', required: true, maxKeys: 50, label: '敏感单据内容' },
  summary: { type: 'object', maxKeys: 50, label: '非敏感摘要' },
};
const verifySchema = {
  offchainId: { type: 'string', required: true, min: 1, max: 80, label: '凭证号' },
  tamper: { type: 'object', maxKeys: 20, label: '篡改演示字段' },
};

/** 存证：敏感字段存链下 + 哈希上链（仅联盟业务角色） */
router.post('/evidence/deposit', requireAuth, requireRole(...ALLIANCE_ROLES), body(depositSchema), async (req, res) => {
  let offchainId = null;
  try {
    const { productId, category, sensitive, summary } = req.body || {};
    if (!productId || typeof productId !== 'string') return res.status(400).json({ ok: false, error: '缺少 productId' });
    if (!sensitive || typeof sensitive !== 'object' || Array.isArray(sensitive)) {
      return res.status(400).json({ ok: false, error: '缺少敏感单据内容 sensitive（对象）' });
    }
    if (summary !== undefined && (typeof summary !== 'object' || summary === null || Array.isArray(summary))) {
      return res.status(400).json({ ok: false, error: 'summary 必须为对象（非敏感摘要）' });
    }
    // 0) 先确认商品真实存在（不存在时链上存证必失败，不能先落一条孤儿链下记录）
    const product = await chain.query('/api/chain/query/product', { productId });
    if (!product || product.error || product.productId !== productId) {
      return res.status(404).json({ ok: false, error: `商品 ${productId} 不存在，无法存证` });
    }
    // 1) 链下存原文，拿到凭证号与哈希
    const deposited = offchain.deposit({ productId, category, sensitive, summary });
    offchainId = deposited.offchainId;
    const { dataHash } = deposited;
    // 2) 链上只写非敏感摘要 + 哈希 + 凭证号（用登录角色对应节点签名）
    const eventData = {
      offchainId,
      dataHash,
      category: category || '商业单据',
      productId,
      summary: summary || {},
      note: '敏感原文已链下存储，链上仅存哈希',
    };
    const result = await chain.callContract(req.user.role, 'sensitiveDeposit', {
      productId,
      data: eventData,
    });
    res.json({
      ok: true,
      message: '敏感单据已链下存证、哈希已上链',
      offchainId,
      dataHash,
      txHash: result.txHash,
      blockIndex: result.blockIndex,
    });
  } catch (e) {
    // 链上失败时回滚链下记录，避免留下永远对不上链的孤儿凭证
    if (offchainId) {
      try { offchain.remove(offchainId); } catch (err) { /* 回滚失败不掩盖原始错误 */ }
    }
    res.status(400).json({ ok: false, error: e.message });
  }
});

/**
 * 校验：链下原文重算哈希 vs 链上事件哈希
 * 需登录后调用；仅联盟业务角色可查看解密后的原文，public 仅返回校验结论与哈希。
 */
router.post('/evidence/verify', requireAuth, body(verifySchema), async (req, res) => {
  try {
    const { offchainId, tamper } = req.body || {};
    if (!offchainId || typeof offchainId !== 'string') return res.status(400).json({ ok: false, error: '缺少 offchainId' });
    if (tamper !== undefined && (typeof tamper !== 'object' || tamper === null || Array.isArray(tamper))) {
      return res.status(400).json({ ok: false, error: 'tamper 必须为对象' });
    }
    const rec = offchain.get(offchainId);
    if (!rec) return res.status(404).json({ ok: false, error: '链下凭证不存在' });

    // 从链上找到该凭证的存证事件（遍历商品事件）
    let chainHash = null;
    let chainEvent = null;
    const trace = await chain.query('/api/chain/query/product', { productId: rec.productId });
    if (trace && Array.isArray(trace.events)) {
      chainEvent = trace.events.find(e => e.type === 'sensitiveDeposit' && e.data && e.data.offchainId === offchainId);
      if (chainEvent) chainHash = chainEvent.data.dataHash;
    }

    // 演示篡改：在副本上改一个字段再重算（不落盘）
    const source = tamper ? { ...rec.sensitive, ...tamper } : rec.sensitive;
    const computedHash = offchain.sm3(source);
    const canReadPlaintext = ALLIANCE_ROLES.includes(req.user.role);
    const out = {
      ok: true,
      verified: !!chainHash && computedHash === chainHash,
      offchainId,
      productId: rec.productId,
      category: rec.category,
      summary: rec.summary,
      chainHash,
      computedHash,
      eventSeq: chainEvent ? chainEvent.seq : null,
      plaintextVisible: canReadPlaintext,
      reason: !chainHash ? '链上未找到对应存证事件' : (computedHash === chainHash ? '链下原文与链上哈希一致' : '链下原文已被篡改或与链上不符'),
    };
    // 仅联盟业务角色返回解密后的原文；public 只做一致性校验，避免公开账号读取商业机密
    if (canReadPlaintext) out.sensitive = source;
    else out.note = '当前角色仅可校验哈希一致性，原文不对社会公众展示';
    res.json(out);
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});

/** 列表：脱敏（不返回敏感原文）；需登录，避免匿名枚举凭证号 */
router.get('/evidence/list', requireAuth, (req, res) => res.json({ ok: true, items: offchain.list() }));

/** 读取单条原文（授权查看：仅联盟业务角色，不返回密文载荷） */
router.get('/evidence/:offchainId', requireAuth, requireRole(...ALLIANCE_ROLES), (req, res) => {
  const rec = offchain.get(req.params.offchainId);
  if (!rec) return res.status(404).json({ error: '凭证不存在' });
  const { payload, ...rest } = rec;
  res.json({ ok: true, ...rest });
});

module.exports = router;
