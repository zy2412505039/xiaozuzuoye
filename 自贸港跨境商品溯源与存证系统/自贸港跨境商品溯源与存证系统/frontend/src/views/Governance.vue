<script setup>
import { ref, computed, onMounted } from 'vue';
import { api } from '../api';

const gov = ref(null);
const ext = ref(null);
const caInfo = ref(null);
const policyInfo = ref(null);
const membersInfo = ref(null);
const error = ref('');
const notice = ref('');
const busy = ref('');
const policyMode = ref('bft');
const inviteForm = ref({ nodeId: '', name: '', role: '', note: '' });

const ops = [
  { op: 'contractActivate', label: '激活合约版本', hint: '把指定版本设为 ACTIVE（原激活版本自动降级）' },
  { op: 'contractFreeze', label: '冻结合约版本', hint: '冻结后不可调用、不可直接激活' },
  { op: 'contractDeprecate', label: '废弃合约版本', hint: '标记废弃，不再参与调用' },
  { op: 'caRevoke', label: '吊销 CA 证书', hint: '吊销后该节点签名与投票不再被接受' },
  { op: 'contractRegister', label: '注册演示 WASM 合约', hint: '用内置演示 WASM 字节码注册 traceability 新版本' },
];

const form = ref({ op: 'contractActivate', versionKey: '', serial: '', version: '', note: '' });

const versions = computed(() => ext.value?.contracts?.versions || []);
const certificates = computed(() => caInfo.value?.certificates || []);
const proposals = computed(() => gov.value?.proposals || []);
const quorum = computed(() => gov.value?.quorum || 5);
const validators = computed(() => gov.value?.validators || []);
const policy = computed(() => policyInfo.value?.policy || gov.value?.policy || null);
const modes = computed(() => policyInfo.value?.modes || gov.value?.policyModes || []);
const invitations = computed(() => membersInfo.value?.invitations || gov.value?.members?.invitations || []);
const requiredConfirmations = computed(() => membersInfo.value?.requiredConfirmations || gov.value?.members?.requiredConfirmations || quorum.value);

function badgeClass(status) {
  if (status === 'executed') return 'green';
  return 'amber';
}
function statusLabel(status) {
  return status === 'executed' ? '已执行上链' : '收集签名中';
}
function opBadge(op) {
  if (op === 'caRevoke') return 'red';
  if (op === 'contractRegister') return 'blue';
  return 'purple';
}
function time(ts) { return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-'; }
function short(hash) { return hash ? hash.slice(0, 12) + '…' + hash.slice(-8) : '-'; }

async function load() {
  try {
    const [g, e, c, p, m] = await Promise.all([
      api.governanceList(),
      api.extensions().catch(() => null),
      api.ca().catch(() => null),
      api.governancePolicy().catch(() => null),
      api.governanceMembers().catch(() => null),
    ]);
    gov.value = g;
    ext.value = e;
    caInfo.value = c;
    policyInfo.value = p;
    membersInfo.value = m;
    policyMode.value = p?.policy?.mode || g?.policy?.mode || 'bft';
    if (!form.value.versionKey) {
      const active = (e?.contracts?.versions || []).find(v => v.active) || (e?.contracts?.versions || [])[0];
      if (active) form.value.versionKey = active.key;
    }
    if (!form.value.serial) {
      const first = (c?.certificates || []).find(x => x.check?.ok);
      if (first) form.value.serial = first.serial;
    }
  } catch (e) { error.value = e.message; }
}
onMounted(load);

function buildParams() {
  const f = form.value;
  if (f.op === 'contractActivate' || f.op === 'contractFreeze' || f.op === 'contractDeprecate') {
    if (!f.versionKey) throw new Error('请选择要操作的合约版本');
    return { versionKey: f.versionKey };
  }
  if (f.op === 'caRevoke') {
    if (!f.serial) throw new Error('请选择要吊销的证书');
    return { serial: f.serial };
  }
  if (f.op === 'contractRegister') {
    const p = {};
    if (f.version.trim()) p.version = f.version.trim();
    return p;
  }
  return {};
}

async function propose() {
  error.value = ''; notice.value = '';
  try {
    busy.value = 'propose';
    const params = buildParams();
    const created = await api.governancePropose({ op: form.value.op, params, note: form.value.note });
    notice.value = `提案 ${created.id} 已创建：${created.opLabel}，等待联盟节点签名投票（需 ${quorum.value} 票）。`;
    form.value.note = '';
    await load();
  } catch (e) { error.value = e.message; } finally { busy.value = ''; }
}

async function sign(id, signerId) {
  error.value = ''; notice.value = '';
  try {
    busy.value = id + ':' + signerId;
    const p = await api.governanceSign(id, signerId);
    notice.value = `节点 ${signerId} 已完成 SM2 签名投票：当前 ${p.voteCount}/${p.quorum} 票。`;
    await load();
  } catch (e) { error.value = e.message; } finally { busy.value = ''; }
}

async function signAll(id) {
  error.value = ''; notice.value = '';
  try {
    busy.value = id + ':all';
    const p = await api.governanceSignAll(id);
    notice.value = `已收集全部联盟节点签名：${p.voteCount}/${p.quorum} 票，现在可以执行上链。`;
    await load();
  } catch (e) { error.value = e.message; } finally { busy.value = ''; }
}

async function execute(id) {
  error.value = ''; notice.value = '';
  try {
    busy.value = id + ':exec';
    const r = await api.governanceExecute(id);
    if (r.pending) {
      notice.value = r.proposal?.error || '交易已广播，等待共识确认。';
    } else {
      notice.value = `治理提案已上链执行：交易 ${short(r.txHash)}，区块 #${r.blockIndex}。`;
    }
    await load();
  } catch (e) { error.value = e.message; } finally { busy.value = ''; }
}

async function switchPolicy() {
  error.value = ''; notice.value = '';
  try {
    busy.value = 'policy';
    const r = await api.governanceSetPolicy(policyMode.value);
    notice.value = `治理策略已切换为「${r.policy.label}」，当前批准门槛 ${r.policy.threshold} 票（链端 BFT 门槛 ${r.policy.chainQuorum} 票）。`;
    await load();
  } catch (e) { error.value = e.message; } finally { busy.value = ''; }
}

async function inviteMember() {
  error.value = ''; notice.value = '';
  try {
    busy.value = 'invite';
    const f = inviteForm.value;
    const r = await api.governanceInvite({ nodeId: f.nodeId.trim(), name: f.name.trim(), role: f.role.trim(), note: f.note });
    notice.value = `已创建成员邀请 ${r.invitation.id}（${r.invitation.nodeId}），需 ${requiredConfirmations.value} 个联盟节点确认。`;
    inviteForm.value = { nodeId: '', name: '', role: '', note: '' };
    await load();
  } catch (e) { error.value = e.message; } finally { busy.value = ''; }
}

async function confirmInvite(id, voter) {
  error.value = ''; notice.value = '';
  try {
    busy.value = 'inv:' + voter;
    const r = await api.governanceConfirmInvite(id, voter);
    notice.value = r.invitation.status === 'approved'
      ? `邀请 ${id} 已获批准（${r.invitation.confirmations.length}/${r.requiredConfirmations} 票）；实际入网需链端 CA 重新签发证书并更新共识成员集。`
      : `节点 ${voter} 已确认邀请 ${id}：${r.invitation.confirmations.length}/${r.requiredConfirmations} 票。`;
    await load();
  } catch (e) { error.value = e.message; } finally { busy.value = ''; }
}

function confirmed(inv, nodeId) { return (inv.confirmations || []).some(c => c.voter === nodeId); }
function voted(p, nodeId) { return p.votes.some(v => v.voter === nodeId); }
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h2>联盟治理 · 多签提案与投票</h2>
        <p>合约版本升级/冻结/废弃与 CA 吊销需 ≥ {{ quorum }} 个联盟节点用 SM2 私钥共同签名，达标后自动提交链上 PBFT 共识</p>
      </div>
      <button class="btn ghost" @click="load">刷新</button>
    </div>
    <div v-if="error" class="alert error">{{ error }}</div>
    <div v-if="notice" class="alert success">{{ notice }}</div>

    <div class="pbft-panel" style="margin-bottom:16px">
      <div class="pbft-grid">
        <div class="pbft-stat"><div class="pbft-label">法定票数 quorum</div><div class="pbft-value">{{ quorum }}</div><div class="pbft-sub">f = {{ validators.length ? Math.floor((validators.length - 1) / 3) : '-' }} · N = {{ validators.length || '-' }}</div></div>
        <div class="pbft-stat"><div class="pbft-label">持证联盟节点</div><div class="pbft-value">{{ validators.length }}</div><div class="pbft-sub">CA 根 {{ caInfo?.issuer || '-' }}</div></div>
        <div class="pbft-stat"><div class="pbft-label">链上近期治理</div><div class="pbft-value">{{ (ext?.log || []).length }}</div><div class="pbft-sub">扩展操作审计条数</div></div>
        <div class="pbft-stat"><div class="pbft-label">本页提案</div><div class="pbft-value">{{ proposals.length }}</div><div class="pbft-sub">已执行 {{ proposals.filter(p => p.status === 'executed').length }} 个</div></div>
      </div>
    </div>

    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><span class="card-title">治理策略（可配置）</span><span class="small muted">对标联盟链合约治理的盟主 / 51% / 81% 策略</span></div>
      <div class="card-body">
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <select v-model="policyMode" style="max-width:260px">
            <option v-for="m in modes" :key="m.mode" :value="m.mode">{{ m.label }}</option>
          </select>
          <button class="btn sm primary" :disabled="busy === 'policy'" @click="switchPolicy">应用策略</button>
          <span class="small muted" v-if="policy">当前 {{ policy.label }} · 批准门槛 <b>{{ policy.threshold }}</b> 票 · 链端 BFT 门槛 {{ policy.chainQuorum }} 票</span>
        </div>
        <div class="policy-list">
          <div v-for="m in modes" :key="m.mode" class="policy-item" :class="{ on: m.mode === policy?.mode }">
            <b>{{ m.label }}</b><span>{{ m.desc }}</span>
          </div>
        </div>
        <div class="small muted" style="margin-top:8px">{{ policy?.note }}</div>
      </div>
    </div>

    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><span class="card-title">联盟成员邀请与确认</span><span class="small muted">确认达 {{ requiredConfirmations }} 票后标记批准</span></div>
      <div class="card-body">
        <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px">
          <div class="field" style="margin:0"><label>节点 ID</label><input v-model="inviteForm.nodeId" placeholder="例如 node-insurer" /></div>
          <div class="field" style="margin:0"><label>成员名称</label><input v-model="inviteForm.name" placeholder="例如 跨境保险机构节点" /></div>
          <div class="field" style="margin:0"><label>业务角色</label><input v-model="inviteForm.role" placeholder="例如 insurer" /></div>
          <div class="field" style="margin:0"><label>邀请说明</label><input v-model="inviteForm.note" placeholder="可选" /></div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button class="btn sm primary" :disabled="busy === 'invite'" @click="inviteMember">发起成员邀请</button>
        </div>
        <div v-if="!invitations.length" class="empty small" style="margin-top:10px">暂无成员邀请；当前联盟共 {{ validators.length }} 个持证节点</div>
        <div v-for="inv in invitations" :key="inv.id" class="inv-item">
          <div class="gov-head">
            <div><span class="badge" :class="inv.status === 'approved' ? 'green' : 'amber'">{{ inv.status === 'approved' ? '已批准' : '待确认' }}</span>
              <b style="margin-left:8px">{{ inv.name }}</b><span class="mono small muted" style="margin-left:8px">{{ inv.nodeId }} · {{ inv.role }}</span></div>
            <div class="small muted">{{ inv.id }} · {{ time(inv.createdAt) }}</div>
          </div>
          <div class="small muted" style="margin:8px 0">确认票 {{ (inv.confirmations || []).length }} / {{ requiredConfirmations }} · 发起人 {{ inv.createdBy }}<span v-if="inv.note"> · {{ inv.note }}</span></div>
          <div class="vote-grid" v-if="inv.status === 'pending'">
            <button v-for="v in validators" :key="v.id" class="btn sm vote-chip" :class="{ done: confirmed(inv, v.id) }"
              :disabled="confirmed(inv, v.id) || busy === 'inv:' + v.id" @click="confirmInvite(inv.id, v.id)">
              {{ confirmed(inv, v.id) ? '✓ ' : '+ ' }}{{ v.roleLabel }}
            </button>
          </div>
          <div v-else class="small" style="color:#15803d">已批准于 {{ time(inv.approvedAt) }}；实际入网需链端 CA 重新签发证书并更新共识成员集后重启节点（演示系统不自动改写共识成员集）。</div>
        </div>
      </div>
    </div>

    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><span class="card-title">发起治理提案</span><span class="small muted">提案参数固定后不可修改，签名与参数强绑定</span></div>
      <div class="card-body" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px">
        <div class="field" style="margin:0">
          <label>治理操作</label>
          <select v-model="form.op">
            <option v-for="o in ops" :key="o.op" :value="o.op">{{ o.label }}（{{ o.op }}）</option>
          </select>
          <div class="small muted" style="margin-top:6px">{{ (ops.find(o => o.op === form.op) || {}).hint }}</div>
        </div>
        <div class="field" style="margin:0" v-if="['contractActivate','contractFreeze','contractDeprecate'].includes(form.op)">
          <label>目标合约版本</label>
          <select v-model="form.versionKey">
            <option v-for="v in versions" :key="v.key" :value="v.key">{{ v.key }} · {{ v.status }}{{ v.active ? '（当前激活）' : '' }}</option>
          </select>
        </div>
        <div class="field" style="margin:0" v-else-if="form.op === 'caRevoke'">
          <label>要吊销的节点证书</label>
          <select v-model="form.serial">
            <option v-for="c in certificates" :key="c.serial" :value="c.serial">{{ c.nodeId }}（{{ c.roleLabel }}）· {{ c.serial }}</option>
          </select>
        </div>
        <div class="field" style="margin:0" v-else>
          <label>新版本号（可选，留空自动生成）</label>
          <input v-model="form.version" placeholder="例如 2.1.20261217" />
        </div>
        <div class="field" style="margin:0;grid-column:span 2">
          <label>提案说明（可选，记录到提案台账）</label>
          <input v-model="form.note" placeholder="例如：升级到 v2 WASM 风险评分合约，启用 Gas 计量" />
        </div>
        <div style="grid-column:span 2;display:flex;justify-content:flex-end;gap:10px">
          <button class="btn primary" :disabled="busy === 'propose'" @click="propose">
            <span v-if="busy === 'propose'" class="spinner"></span>发起提案
          </button>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><span class="card-title">提案台账与逐节点投票</span><span class="small muted">每个联盟节点仅可投一票，重复签名会被链端拒绝</span></div>
      <div class="card-body">
        <div v-if="!proposals.length" class="empty">暂无治理提案，先在上方发起一个，例如「激活 traceability@1.1.847325」</div>
        <div v-for="p in proposals" :key="p.id" class="gov-item">
          <div class="gov-head">
            <div>
              <span class="badge purple">{{ p.op }}</span>
              <b style="margin-left:8px">{{ p.opLabel }}</b>
              <span class="badge" :class="badgeClass(p.status)" style="margin-left:8px">{{ statusLabel(p.status) }}</span>
            </div>
            <div class="small muted">{{ p.id }} · {{ time(p.createdAt) }}</div>
          </div>
          <div class="kv small" style="grid-template-columns:90px 1fr;margin:10px 0">
            <span class="k">提案参数</span>
            <span class="mono">{{ JSON.stringify(p.params) }}</span>
            <span class="k">发起人</span><span>{{ p.createdBy }}</span>
            <template v-if="p.note"><span class="k">说明</span><span>{{ p.note }}</span></template>
            <template v-if="p.status === 'executed'">
              <span class="k">上链结果</span>
              <span>交易 <span class="mono">{{ short(p.txHash) }}</span> · 区块 <b>#{{ p.blockIndex }}</b> · {{ time(p.executedAt) }}</span>
            </template>
            <template v-if="p.error"><span class="k">最近错误</span><span style="color:#b91c1c">{{ p.error }}</span></template>
          </div>

          <div class="gov-progress">
            <div class="progress" style="flex:1"><div :style="{ width: Math.min(100, p.voteCount / p.quorum * 100) + '%' }"></div></div>
            <span class="small" style="min-width:64px;text-align:right">签名 {{ p.voteCount }} / {{ p.quorum }}</span>
          </div>

          <div class="vote-grid">
            <button v-for="v in validators" :key="v.id" class="btn sm vote-chip"
              :class="{ done: voted(p, v.id) }" :disabled="voted(p, v.id) || p.status === 'executed' || busy === p.id + ':' + v.id"
              :title="voted(p, v.id) ? '已签名' : '让该节点用 SM2 私钥对提案签名'"
              @click="sign(p.id, v.id)">
              <span v-if="busy === p.id + ':' + v.id" class="spinner" style="border-color:rgba(37,99,235,.3);border-top-color:#2563eb"></span>
              <template v-else>{{ voted(p, v.id) ? '✓ ' : '+ ' }}{{ v.roleLabel }}<span class="vote-node">{{ v.id.replace('node-', '') }}</span></template>
            </button>
          </div>

          <div class="btn-row" style="margin-top:12px">
            <button class="btn sm ghost" :disabled="p.status === 'executed' || busy === p.id + ':all'" @click="signAll(p.id)">
              {{ busy === p.id + ':all' ? '收集中…' : '一键收集全部节点签名' }}
            </button>
            <button class="btn sm primary" :disabled="!p.ready || p.status === 'executed' || busy === p.id + ':exec'" @click="execute(p.id)">
              {{ p.status === 'executed' ? '已执行' : (busy === p.id + ':exec' ? '提交共识中…' : '执行上链') }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.gov-item { border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; background: #fcfeff; }
.gov-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
.gov-progress { display: flex; align-items: center; gap: 12px; margin: 4px 0 12px; }
.vote-grid { display: flex; flex-wrap: wrap; gap: 8px; }
.vote-chip { border: 1px solid var(--border); background: #fff; }
.vote-chip.done { background: #f0fdf4; border-color: #bbf7d0; color: #15803d; }
.vote-node { color: var(--muted); font-size: 11px; margin-left: 4px; }
.policy-list { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; margin-top:12px; }
.policy-item { border:1px solid var(--border); border-radius:8px; padding:8px 10px; display:flex; flex-direction:column; gap:3px; font-size:12px; color:var(--muted); }
.policy-item b { color:var(--text, #0f172a); font-size:13px; }
.policy-item.on { border-color:#93c5fd; background:#eff6ff; }
.inv-item { border:1px solid var(--border); border-radius:10px; padding:12px 14px; margin-top:12px; background:#fcfeff; }
@media (max-width:900px) { .policy-list { grid-template-columns:1fr; } }
</style>
