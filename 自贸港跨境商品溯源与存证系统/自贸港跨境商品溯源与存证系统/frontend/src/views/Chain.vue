<script setup>
import { ref, computed, onMounted } from 'vue';
import { api } from '../api';

const nodes = ref([]);
const blocks = ref([]);
const view = ref(null);
const error = ref('');
const expanded = ref(null);
const ext = ref(null);
const caInfo = ref(null);
const orc = ref(null);
const heightQuery = ref('');
const stateRes = ref(null);
const obs = ref(null);
const proofHash = ref('');
const proofRes = ref(null);
const metricsText = ref('');
const showMetrics = ref(false);

async function load() {
  try {
    const [n, b, v, e, c, o, ov] = await Promise.all([
      api.nodes(), api.blocks(60), api.view().catch(() => null),
      api.extensions().catch(() => null), api.ca().catch(() => null), api.oracle().catch(() => null),
      api.overview().catch(() => null),
    ]);
    nodes.value = n.nodes;
    blocks.value = b.blocks;
    view.value = v;
    ext.value = e;
    caInfo.value = c;
    orc.value = o;
    obs.value = ov;
  } catch (e) { error.value = e.message; }
}
onMounted(load);

async function queryHeight() {
  try { stateRes.value = await api.stateAt(heightQuery.value || undefined); }
  catch (e) { stateRes.value = { ok: false, error: e.message }; }
}

async function verifyProof() {
  if (!proofHash.value.trim()) return;
  try { proofRes.value = await api.proof(proofHash.value.trim()); }
  catch (e) { proofRes.value = { ok: false, error: e.message }; }
}

async function loadMetrics() {
  showMetrics.value = !showMetrics.value;
  if (!showMetrics.value || metricsText.value) return;
  try { metricsText.value = await api.metricsText(); }
  catch (e) { metricsText.value = '# 指标读取失败：' + e.message; }
}

/** 区块高度趋势：交易数 / 商品数 / 累计事件数，纯 SVG 折线，不引入图表依赖 */
const trend = computed(() => {
  const tl = obs.value?.timeline || [];
  if (tl.length < 2) return null;
  const W = 560, H = 130, pad = 20;
  const max = Math.max(1, ...tl.map(p => p.txCount || 0), ...tl.map(p => p.productCount || 0));
  const x = i => pad + i * (W - 2 * pad) / (tl.length - 1);
  const y = v => H - pad - v * (H - 2 * pad) / max;
  const pts = key => tl.map((p, i) => `${x(i).toFixed(1)},${y(p[key] || 0).toFixed(1)}`).join(' ');
  return {
    W, H, pad, max,
    tx: pts('txCount'), products: pts('productCount'),
    first: tl[0].index, last: tl[tl.length - 1].index,
    count: tl.length,
  };
});

const metricPreview = computed(() => (metricsText.value || '').split('\n').filter(l => l && !l.startsWith('#')).slice(0, 40));

function short(hash) { return hash ? hash.slice(0, 12) + '…' + hash.slice(-8) : '-'; }
function time(ts) { return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-'; }
</script>

<template>
  <div>
    <div class="page-head">
      <div><h2>区块链浏览器</h2><p>联盟成员、区块与交易明细，所有数据来自链上节点</p></div>
      <button class="btn ghost" @click="load">刷新</button>
    </div>
    <div v-if="error" class="alert error">{{ error }}</div>

    <div v-if="view" class="card pbft-panel" style="margin-bottom:16px">
      <div class="card-head"><span class="card-title">PBFT 视图与共识状态</span><span class="small muted">视图切换需 ≥ {{ view.quorum }} 票有效证据包</span></div>
      <div class="pbft-grid">
        <div class="pbft-stat"><div class="pbft-label">当前视图</div><div class="pbft-value">#{{ view.view }}</div></div>
        <div class="pbft-stat"><div class="pbft-label">主节点</div><div class="pbft-text">{{ view.primary }}</div></div>
        <div class="pbft-stat"><div class="pbft-label">容错 / 法定人数</div><div class="pbft-value">f={{ view.f }} / {{ view.quorum }}</div></div>
        <div class="pbft-stat"><div class="pbft-label">切换模式</div><div class="pbft-text"><span class="badge" :class="view.mode === 'ACTIVE' ? 'green' : 'amber'">{{ view.mode }}</span></div></div>
        <div class="pbft-stat"><div class="pbft-label">稳定检查点</div><div class="pbft-value">#{{ view.stableCheckpoint.index }}</div><div class="pbft-sub">证书 {{ view.stableCheckpoint.proof.length }} 票 · 间隔 {{ view.checkpointInterval }}</div></div>
        <div class="pbft-stat"><div class="pbft-label">已完成切换轮次</div><div class="pbft-value">{{ view.rounds }}</div></div>
      </div>
      <div v-if="view.newViewCert" class="alert success" style="margin-bottom:8px">
        <b>最近一次 NEW-VIEW 证据包</b>：view={{ view.newViewCert.view }}，签发者 {{ view.newViewCert.producer }}，
        {{ view.newViewCert.votes }} 个 VIEW-CHANGE 票，检查点水位 #{{ view.newViewCert.checkpoint }}，
        重放 prepared {{ view.newViewCert.prepared }} 条
      </div>
      <div v-if="view.pendingViewChanges.length" class="small muted">
        当前收集中的 VIEW-CHANGE 票：{{ view.pendingViewChanges.map(v => v.voter + '(检查点#' + v.checkpoint + ',prepared ' + v.prepared + ')').join('、') }}
      </div>
      <div v-else-if="!view.newViewCert" class="small muted">当前处于正常共识视图，尚无视图切换证据包。</div>
    </div>

    <div v-if="obs" class="card pbft-panel" style="margin-bottom:16px">
      <div class="card-head">
        <span class="card-title">可观测性 · 区块趋势与运行指标</span>
        <span class="small muted">采集耗时 {{ obs.scrapeMs }}ms · {{ time(obs.generatedAt) }}</span>
      </div>
      <div class="pbft-grid">
        <div class="pbft-stat"><div class="pbft-label">在线联盟节点</div><div class="pbft-value">{{ obs.nodes.filter(n => n.online).length }} / {{ obs.nodes.length }}</div><div class="pbft-sub">PBFT f={{ obs.consensus?.f ?? '-' }} · quorum={{ obs.consensus?.quorum ?? '-' }}</div></div>
        <div class="pbft-stat"><div class="pbft-label">Gas 累计消耗</div><div class="pbft-value">{{ obs.gas?.totalUsed ?? 0 }}</div><div class="pbft-sub">单次配额 {{ obs.gas?.limit ?? '-' }} · 调用 {{ obs.gas?.calls ?? 0 }} 次</div></div>
        <div class="pbft-stat"><div class="pbft-label">状态快照 / 归档</div><div class="pbft-value">{{ obs.storage?.snapshotCount ?? 0 }} / {{ obs.storage?.archiveShards ?? 0 }}</div><div class="pbft-sub">剪枝水位 #{{ obs.storage?.prunedThrough ?? -1 }} · 账本 {{ ((obs.storage?.ledgerBytes || 0) / 1024).toFixed(1) }} KB</div></div>
        <div class="pbft-stat"><div class="pbft-label">视图切换 / 检查点</div><div class="pbft-value">{{ obs.consensus?.rounds ?? 0 }} 轮</div><div class="pbft-sub">稳定检查点 #{{ obs.consensus?.stableIndex ?? 0 }} · {{ obs.consensus?.proofSize ?? 0 }} 票</div></div>
      </div>

      <div style="margin-top:14px">
        <div class="small" style="font-weight:600;margin-bottom:6px">区块高度趋势（最近 {{ trend?.count || 0 }} 个高度：#{{ trend?.first ?? '-' }} → #{{ trend?.last ?? '-' }}）</div>
        <svg v-if="trend" :viewBox="`0 0 ${trend.W} ${trend.H}`" style="width:100%;height:130px;border:1px solid var(--border);border-radius:8px;background:#fff">
          <line :x1="trend.pad" :y1="trend.H - trend.pad" :x2="trend.W - trend.pad" :y2="trend.H - trend.pad" stroke="#e0eff9" stroke-width="1" />
          <line :x1="trend.pad" :y1="trend.pad" :x2="trend.pad" :y2="trend.H - trend.pad" stroke="#e0eff9" stroke-width="1" />
          <polyline :points="trend.tx" fill="none" stroke="#2563eb" stroke-width="2" stroke-linejoin="round" />
          <polyline :points="trend.products" fill="none" stroke="#0d9488" stroke-width="2" stroke-linejoin="round" stroke-dasharray="4 3" />
          <text :x="trend.pad" :y="trend.H - 5" font-size="10" fill="#88a5cd">#{{ trend.first }}</text>
          <text :x="trend.W - trend.pad" :y="trend.H - 5" font-size="10" text-anchor="end" fill="#88a5cd">#{{ trend.last }}</text>
          <text :x="trend.pad + 4" :y="trend.pad + 10" font-size="10" fill="#88a5cd">max {{ trend.max }}</text>
        </svg>
        <div class="small muted" style="margin-top:5px">
          <span style="color:#2563eb">━</span> 每块交易数　<span style="color:#0d9488">┄</span> 该高度商品数　·　数据来自历史状态树 timeline
        </div>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:14px">
        <div style="border:1px solid var(--border);border-radius:8px;padding:12px;background:#fff">
          <div style="font-weight:600;margin-bottom:8px;font-size:13px">Merkle 存在性证明验算</div>
          <div style="display:flex;gap:8px">
            <input v-model="proofHash" placeholder="输入交易哈希" style="flex:1;min-width:0" @keyup.enter="verifyProof" />
            <button class="btn sm primary" @click="verifyProof">验算</button>
          </div>
          <div v-if="proofRes" class="small" style="margin-top:9px;line-height:1.9">
            <div v-if="proofRes.ok">
              <span class="badge" :class="proofRes.verified ? 'green' : 'red'">证明{{ proofRes.verified ? '有效' : '无效' }}</span>
              <span class="badge blue">区块 #{{ proofRes.blockIndex }}</span>
              <span class="badge gray">叶 {{ proofRes.leafIndex }}/{{ proofRes.leafCount }}</span><br />
              <span class="mono">root {{ short(proofRes.merkleRoot) }}</span><br />
              <span class="muted">锚定区块 {{ short(proofRes.blockHash) }} · 出块 {{ proofRes.blockHeader?.producer }}</span>
            </div>
            <div v-else class="alert error">{{ proofRes.error }}</div>
          </div>
        </div>
        <div style="border:1px solid var(--border);border-radius:8px;padding:12px;background:#fff">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <div style="font-weight:600;font-size:13px">Prometheus 指标输出</div>
            <button class="btn sm ghost" @click="loadMetrics">{{ showMetrics ? '收起' : '查看' }}</button>
          </div>
          <div class="small muted" style="line-height:1.8">
            端点 <span class="mono">/api/observability/metrics</span>（text/plain; version=0.0.4），
            覆盖高度、节点在线、PBFT 视图/检查点、Gas、快照、历史树与容错结论。
          </div>
          <pre v-if="showMetrics" class="mono" style="margin-top:8px;max-height:150px;overflow:auto;background:#f9fdff;border:1px solid var(--border);border-radius:6px;padding:8px;font-size:10px;line-height:1.6">{{ metricPreview.join('\n') }}</pre>
        </div>
      </div>

      <div v-if="obs.fault" class="alert success" style="margin-top:14px;margin-bottom:0">
        <b>3f+1 容错压测结论</b>：{{ obs.fault.formula }} ·
        ≤f 故障仍出块 <b>{{ obs.fault.tolerateF ? '通过' : '未通过' }}</b> ·
        &gt;f 活性丧失 <b>{{ obs.fault.loseLivenessBeyondF ? '符合理论' : '异常' }}</b> ·
        拜占庭双签未污染状态 <b>{{ obs.fault.byzantineRejected ? '通过' : '未通过' }}</b> ·
        最高 {{ obs.fault.maxObservedTps }} tx/s（{{ obs.fault.scenarios?.length || 0 }} 个场景）
      </div>
    </div>

    <div v-if="ext" class="card" style="margin-bottom:16px">
      <div class="card-head"><span class="card-title">联盟链升级能力</span><span class="small muted">CA 证书 / 合约生命周期 / 预言机 / 历史状态树 · 扩展状态摘要 <span class="mono">{{ short(ext.digest) }}</span></span></div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px">
        <div style="border:1px solid var(--border);border-radius:8px;padding:12px">
          <div style="font-weight:600;margin-bottom:8px">CA 证书 + 治理多签</div>
          <div class="small" style="line-height:1.9">
            根 CA：<b>{{ caInfo?.issuer || ext.ca.issuer || '-' }}</b><br />
            已签发证书：<b>{{ ext.ca.certificates }}</b> 张 · 法定票数 <b>{{ ext.quorum }}</b><br />
            吊销列表：<span class="badge" :class="ext.ca.revoked.length ? 'red' : 'green'">{{ ext.ca.revoked.length ? ext.ca.revoked.join('、') : '无' }}</span>
          </div>
          <div v-if="caInfo?.certificates" class="small muted" style="margin-top:6px">
            {{ caInfo.certificates.filter(c => c.check.ok).length }}/{{ caInfo.certificates.length }} 张证书当前校验有效
          </div>
        </div>
        <div style="border:1px solid var(--border);border-radius:8px;padding:12px">
          <div style="font-weight:600;margin-bottom:8px">WASM 沙箱 + 合约版本化</div>
          <div class="small" style="line-height:1.9">
            当前激活：<b>{{ ext.contracts.active || '无（已冻结）' }}</b><br />
            版本数 {{ ext.contracts.versions.length }} · 生命周期事件 {{ ext.contracts.lifecycle.length }} · 沙箱执行 {{ ext.contracts.sandboxResults.length }} 次
          </div>
          <div v-if="ext.contracts.gas" class="small muted" style="margin-top:6px;line-height:1.8">
            Gas 配额 <b>{{ ext.contracts.gas.limit }}</b> · 累计消耗 <b>{{ ext.contracts.gas.totalUsed }}</b> · 单次峰值 {{ ext.contracts.gas.maxUsed }}<br />
            计价：基础 {{ ext.contracts.gas.schedule.base }} + 指令字节 ×{{ ext.contracts.gas.schedule.perCodeByte }} + 内存页 ×{{ ext.contracts.gas.schedule.perMemoryPage }} + 参数 ×{{ ext.contracts.gas.schedule.perArg }}
          </div>
          <div v-for="l in ext.contracts.lifecycle.slice(-3)" :key="l.op + l.version + l.at" class="small muted" style="margin-top:6px;border-top:1px solid var(--border);padding-top:6px">
            <b>{{ l.op }}</b> {{ l.version }} @#{{ l.at }}
            <span v-if="l.signers?.length" class="badge blue">{{ l.signers.length }} 票 CA 多签批准</span>
          </div>
          <div v-for="v in ext.contracts.versions" :key="v.key" class="small" style="margin-top:6px;border-top:1px solid var(--border);padding-top:6px">
            <b>{{ v.key }}</b> <span class="badge" :class="v.status === 'ACTIVE' ? 'green' : v.status === 'FROZEN' ? 'red' : 'gray'">{{ v.status }}</span>
            <span class="badge blue">{{ v.engine }}</span>
            <div class="mono muted" style="margin-top:3px">codeHash {{ short(v.codeHash) }}</div>
          </div>
        </div>
        <div style="border:1px solid var(--border);border-radius:8px;padding:12px">
          <div style="font-weight:600;margin-bottom:8px">预言机权威数据源</div>
          <div class="small" style="line-height:1.9">已上链签名断言：<b>{{ ext.oracle.recordCount }}</b> 条</div>
          <div v-for="s in ext.oracle.sources" :key="s.id" class="small" style="margin-top:6px">
            <b>{{ s.id }}</b><div class="muted">{{ s.name }} · {{ s.scopes.join(' / ') }}</div>
          </div>
          <div v-for="r in ext.oracle.records.slice(-2)" :key="r.digest" class="small mono muted" style="margin-top:6px;border-top:1px solid var(--border);padding-top:6px">
            {{ short(r.digest) }} {{ r.claim }}={{ r.value }}
          </div>
        </div>
        <div style="border:1px solid var(--border);border-radius:8px;padding:12px">
          <div style="font-weight:600;margin-bottom:8px">历史状态树（按高度查询）</div>
          <div class="small muted" style="line-height:1.8">
            历史条目与账本逐块对应，每高度状态根为历史 Merkle 树叶子，可独立复算存在性证明。
          </div>
          <div style="display:flex;gap:8px;margin-top:10px">
            <input v-model="heightQuery" placeholder="区块高度（留空为最新）" style="flex:1;min-width:0" @keyup.enter="queryHeight" />
            <button class="btn sm primary" @click="queryHeight">查询</button>
          </div>
          <div v-if="stateRes" class="small" style="margin-top:10px;line-height:1.9">
            <div v-if="stateRes.ok">
              高度 <b>#{{ stateRes.height }}</b> · 商品 {{ stateRes.summary.productCount }} · 事件 {{ stateRes.summary.eventCount }}<br />
              <span class="mono">stateRoot {{ short(stateRes.stateRoot) }}</span><br />
              <span class="badge" :class="stateRes.consistent ? 'green' : 'red'">回放{{ stateRes.consistent ? '一致' : '不一致' }}</span>
              <span class="badge" :class="stateRes.proofVerified ? 'green' : 'red'">证明{{ stateRes.proofVerified ? '有效' : '无效' }}</span>
            </div>
            <div v-else class="alert error">{{ stateRes.error }}</div>
          </div>
        </div>
      </div>
    </div>

    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><span class="card-title">联盟成员与共识参与方</span><span class="small muted">PBFT 主节点按 view % N 轮换，视图切换需 NEW-VIEW 证据包</span></div>
      <table>
        <thead><tr><th>顺序</th><th>节点 ID</th><th>业务方</th><th>角色</th><th>服务地址</th><th>状态</th><th>区块高度</th></tr></thead>
        <tbody>
          <tr v-for="(n, i) in nodes" :key="n.id">
            <td><b>{{ i }}</b></td>
            <td class="mono">{{ n.id }}</td>
            <td>{{ n.name }}</td>
            <td><span class="badge blue">{{ n.roleLabel }}</span></td>
            <td class="mono small">{{ n.url }}</td>
            <td><span class="badge" :class="n.online ? 'green' : 'red'">{{ n.online ? '在线' : '离线' }}</span></td>
            <td>{{ n.height }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="card">
      <div class="card-head"><span class="card-title">区块列表</span><span class="small muted">最新 {{ blocks.length }} 个区块（高度倒序）</span></div>
      <table>
        <thead><tr><th>高度</th><th>区块哈希</th><th>前序哈希</th><th>Merkle 根</th><th>出块节点</th><th>交易</th><th>时间</th><th></th></tr></thead>
        <tbody>
          <template v-for="b in blocks" :key="b.hash">
            <tr>
              <td><b>#{{ b.index }}</b></td>
              <td class="mono">{{ short(b.hash) }}</td>
              <td class="mono small">{{ short(b.prevHash) }}</td>
              <td class="mono small">{{ short(b.merkle) }}</td>
              <td><span class="badge teal">{{ b.producer }}</span></td>
              <td>{{ b.transactions.length }}</td>
              <td class="small muted">{{ time(b.timestamp) }}</td>
              <td><button class="btn sm ghost" @click="expanded = expanded === b.hash ? null : b.hash">{{ expanded === b.hash ? '收起' : '详情' }}</button></td>
            </tr>
            <tr v-if="expanded === b.hash">
              <td colspan="8" style="background:#f8fafc">
                <div class="small" style="margin-bottom:8px">
                  <b>区块完整哈希：</b><span class="mono">{{ b.hash }}</span><br />
                  <b>状态根：</b><span class="mono">{{ b.stateRoot }}</span><br />
                  <b>出块者签名：</b><span class="mono">{{ b.signature }}</span>
                </div>
                <div v-for="t in b.transactions" :key="t.hash" style="border:1px solid var(--border);border-radius:8px;padding:10px 12px;margin-bottom:8px;background:#fff">
                  <div><b>{{ t.method }}</b> <span class="badge gray">发起方 {{ t.caller }}</span> <span class="badge amber">nonce {{ t.nonce }}</span></div>
                  <div class="mono small muted" style="margin-top:5px">tx: {{ t.hash }}</div>
                  <div class="small" style="margin-top:5px">参数：{{ JSON.stringify(t.params) }}</div>
                </div>
                <div v-if="!b.transactions.length" class="small muted">该区块无交易（创世块）</div>
              </td>
            </tr>
          </template>
          <tr v-if="!blocks.length"><td colspan="8" class="empty">暂无区块数据</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
