/**
 * 联盟治理多签提案：发起 → 节点投票（SM2 签名）→ 达到 quorum 执行上链
 *
 * 权限：治理操作会动用联盟节点私钥签名并改变合约/CA 的全局状态（注册/激活/冻结/废弃合约版本、吊销 CA），
 * 因此全流程仅限「监管机构」角色（联盟治理召集方）发起；其余角色（含只读的 public）调用一律 403。
 * 权限校验在签发节点私钥之前，避免任意登录用户借后端代签绕过 quorum 多签。
 */
const express = require('express');
const svc = require('../services/governance.service');
const { requireAuth, requireRole } = require('../middleware/auth');
const { body } = require('../middleware/validate');

const router = express.Router();

const policySchema = {
  mode: { type: 'string', required: true, enum: ['bft', 'leader', 'majority', 'supermajority'], label: '治理策略' },
};
const inviteSchema = {
  nodeId: { type: 'string', required: true, min: 1, max: 64, pattern: /^[A-Za-z0-9][A-Za-z0-9._-]*$/, label: '节点 ID' },
  name: { type: 'string', required: true, min: 1, max: 80, label: '成员名称' },
  role: { type: 'string', required: true, min: 1, max: 32, pattern: /^[a-z][a-z0-9_]*$/, label: '角色标识' },
};
const confirmSchema = {
  voter: { type: 'string', required: true, min: 1, max: 64, label: '确认节点 ID' },
};
const proposalSchema = {
  op: {
    type: 'string', required: true, label: '治理操作',
    enum: ['contractRegister', 'contractActivate', 'contractFreeze', 'contractDeprecate', 'caRevoke'],
  },
  params: { type: 'object', maxKeys: 50, label: '提案参数' },
  note: { type: 'string', max: 200, label: '提案说明' },
};
const signSchema = {
  signerId: { type: 'string', required: true, min: 1, max: 64, label: '签名节点 ID' },
};

function handle(res, fn) {
  try {
    res.json(fn());
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '治理操作失败' });
  }
}

/** 治理策略（可配置：bft / leader / majority / supermajority） */
router.get('/policy', requireAuth, (req, res) => handle(res, () => ({ ok: true, ...svc.policyView() })));
router.post('/policy', requireAuth, requireRole('regulator'), body(policySchema), (req, res) => handle(res, () => ({ ok: true, policy: svc.setPolicy((req.body || {}).mode, req.user) })));

/** 成员邀请与确认流程 */
router.get('/members', requireAuth, (req, res) => handle(res, () => ({ ok: true, ...svc.membersView() })));
router.post('/members/invite', requireAuth, requireRole('regulator'), body(inviteSchema), (req, res) => handle(res, () => ({ ok: true, invitation: svc.invite(req.body || {}, req.user) })));
router.post('/members/:id/confirm', requireAuth, requireRole('regulator'), body(confirmSchema), (req, res) => handle(res, () => {
  const { voter } = req.body || {};
  return { ok: true, ...svc.confirmInvite(req.params.id, voter) };
}));

router.get('/proposals', requireAuth, (req, res) => handle(res, () => svc.list()));

router.post('/proposals', requireAuth, requireRole('regulator'), body(proposalSchema), (req, res) => handle(res, () => svc.create(req.body || {}, req.user)));

router.post('/proposals/:id/sign', requireAuth, requireRole('regulator'), body(signSchema), (req, res) => handle(res, () => {
  const { signerId } = req.body || {};
  return svc.sign(req.params.id, signerId);
}));

router.post('/proposals/:id/sign-all', requireAuth, requireRole('regulator'), (req, res) => handle(res, () => svc.signAll(req.params.id)));

router.post('/proposals/:id/execute', requireAuth, requireRole('regulator'), async (req, res) => {
  try {
    const out = await svc.execute(req.params.id);
    res.json(out);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '治理执行失败' });
  }
});

module.exports = router;
