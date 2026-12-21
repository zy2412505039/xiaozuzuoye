<script setup>
import { ref, computed, watch, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { api } from '../api';
import { t } from '../i18n';
import { statusBadge, roleBadge as roleColor } from '../utils/status';
import { verifyMerkleProof } from '../utils/sm3';

const route = useRoute();
const keyword = ref(route.query.product || '');
const product = ref(null);
const error = ref('');
const loading = ref(false);
const verifyEvent = ref(null);
const rawJson = ref('');
const verifyResult = ref(null);
const verifying = ref(false);

// ===== Merkle 存在性证明 =====
const proofEvent = ref(null);
const proofData = ref(null);
const proofLoading = ref(false);
const localCheck = ref(null);

// ===== 流程耗时统计：相邻事件的链上时间差即为该环节的上链耗时 =====
const steps = computed(() => {
  const evs = product.value?.events || [];
  return evs.map((ev, i) => {
    const t = new Date(ev.timestamp).getTime();
    const prev = i > 0 ? new Date(evs[i - 1].timestamp).getTime() : null;
    return { ev, i, dt: prev === null ? null : Math.max(0, t - prev), block: ev.blockIndex };
  });
});
const stats = computed(() => {
  const ds = steps.value.map(s => s.dt).filter(v => v !== null);
  const total = ds.reduce((a, b) => a + b, 0);
  const max = ds.length ? Math.max(...ds) : 0;
  const avg = ds.length ? total / ds.length : 0;
  let slowest = null;
  steps.value.forEach(s => { if (s.dt !== null && (!slowest || s.dt > slowest.dt)) slowest = s; });
  return { total, max, avg, slowest, count: steps.value.length };
});
function dtText(dt) {
  if (dt === null || dt === undefined) return '—';
  return dt >= 1000 ? (dt / 1000).toFixed(2) + ' s' : dt + ' ms';
}
function barWidth(dt) {
  if (dt === null || dt === undefined || !stats.value.max) return 0;
  return Math.max(5, Math.round(dt / stats.value.max * 100));
}

// ===== 存证报告导出（浏览器本地生成，可打印 / 另存为 PDF）=====
const reportBusy = ref(false);
function esc(v) {
  return String(v === undefined || v === null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
async function exportReport() {
  if (!product.value) return;
  reportBusy.value = true; error.value = '';
  try {
    const evs = product.value.events || [];
    const proofs = await Promise.all(evs.map(ev => api.proof(ev.txHash).catch(() => null)));
    const rows = evs.map((ev, i) => {
      const p = proofs[i];
      const ok = !!(p && p.ok && verifyMerkleProof(p.leaf, p.proof, p.merkleRoot));
      return { ev, step: steps.value[i], p, ok };
    });
    const passed = rows.filter(r => r.ok).length;
    const html = buildReportHtml(rows, passed);
    const w = window.open('', '_blank');
    if (!w) { error.value = '浏览器拦截了新窗口，请允许弹出窗口后重试'; return; }
    w.document.open();
    w.document.write(html);
    w.document.close();
  } catch (e) {
    error.value = '生成报告失败：' + e.message;
  } finally {
    reportBusy.value = false;
  }
}
function buildReportHtml(rows, passed) {
  const p = product.value;
  const now = new Date();
  const genAt = now.toLocaleString('zh-CN', { hour12: false });
  const total = rows.length;
  const okAll = total > 0 && passed === total;
  const eventRows = rows.map(({ ev, step, p: pr, ok }) => `
    <tr>
      <td class="c">${ev.seq}</td>
      <td>${esc(ev.typeLabel)}</td>
      <td>${esc(ev.roleLabel)}</td>
      <td class="nowrap">${esc(time(ev.timestamp))}</td>
      <td class="c">#${ev.blockIndex}</td>
      <td class="c nowrap">${step && step.dt !== null ? dtText(step.dt) : '—'}</td>
      <td class="mono">${esc(ev.dataHash)}</td>
    </tr>
    <tr class="sub">
      <td></td>
      <td colspan="6">
        <span class="muted">交易哈希</span> <span class="mono">${esc(ev.txHash)}</span>
        <span class="muted" style="margin-left:14px">Merkle 根</span> <span class="mono">${esc(pr?.merkleRoot || '—')}</span>
        <span class="muted" style="margin-left:14px">本地验算</span>
        <b class="${ok ? 'ok' : 'bad'}">${ok ? '✓ 通过' : '✗ 未通过'}</b>
      </td>
    </tr>`).join('');

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/>
<title>存证报告 · ${esc(p.productId)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif; color: #1e293b; margin: 0; padding: 34px 40px 60px; background: #f4f9fd; }
  .sheet { max-width: 1000px; margin: 0 auto; background: #fff; border-radius: 14px; padding: 34px 38px 40px; box-shadow: 0 10px 30px rgba(30,74,130,.10); }
  h1 { font-size: 22px; margin: 0 0 4px; color: #1e40af; }
  .sub-title { color: #64748b; font-size: 12px; margin-bottom: 22px; }
  .meta { display: flex; gap: 26px; flex-wrap: wrap; font-size: 12px; color: #475569; margin-bottom: 18px; }
  .concl { border: 1px solid #bbf7d0; background: #f0fdf4; color: #15803d; border-radius: 10px; padding: 12px 16px; font-size: 13px; margin-bottom: 20px; }
  .concl.bad { border-color: #fecaca; background: #fef2f2; color: #b91c1c; }
  h2 { font-size: 15px; margin: 24px 0 10px; color: #0f172a; border-left: 3px solid #2563eb; padding-left: 8px; }
  table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
  th, td { border: 1px solid #e3eef7; padding: 6px 8px; text-align: left; vertical-align: top; }
  th { background: #f3f9ff; color: #1e40af; font-weight: 600; }
  td.c, th.c { text-align: center; }
  .nowrap { white-space: nowrap; }
  .mono { font-family: Consolas, Menlo, monospace; font-size: 10.5px; word-break: break-all; }
  .muted { color: #94a3b8; }
  tr.sub td { background: #fbfdff; border-top: none; }
  .ok { color: #15803d; }
  .bad { color: #b91c1c; }
  .kv-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px 18px; font-size: 12px; }
  .kv-grid .k { color: #94a3b8; display: block; font-size: 11px; margin-bottom: 2px; }
  .foot { margin-top: 26px; padding-top: 14px; border-top: 1px dashed #dbeaf5; font-size: 11px; color: #64748b; line-height: 1.9; }
  .toolbar { max-width: 1000px; margin: 0 auto 14px; display: flex; justify-content: flex-end; gap: 10px; }
  .btn { padding: 9px 18px; border-radius: 8px; border: 1px solid #bfdbfe; background: #fff; color: #1d4ed8; font-size: 13px; font-weight: 600; cursor: pointer; }
  @media print {
    body { background: #fff; padding: 0; }
    .sheet { box-shadow: none; border-radius: 0; padding: 8mm 10mm; max-width: none; }
    .toolbar { display: none; }
    tr { page-break-inside: avoid; }
    h2 { page-break-after: avoid; }
  }
</style></head><body>
  <div class="toolbar"><button class="btn" onclick="window.print()">打印 / 另存为 PDF</button></div>
  <div class="sheet">
    <h1>自贸港跨境商品溯源与存证报告</h1>
    <div class="sub-title">Cross-Border Commodity Traceability &amp; On-Chain Evidence Report</div>
    <div class="meta">
      <span>报告生成时间：${esc(genAt)}</span>
      <span>商品编号：<b>${esc(p.productId)}</b></span>
      <span>链高度锚点：见各事件所在区块</span>
    </div>

    <h2>一、商品基本信息</h2>
    <div class="kv-grid">
      <div><span class="k">商品名称</span><b>${esc(p.name)}</b></div>
      <div><span class="k">HS 编码</span><b>${esc(p.hsCode || '-')}</b></div>
      <div><span class="k">批次号</span><b>${esc(p.batchNo || '-')}</b></div>
      <div><span class="k">数量</span><b>${esc(p.quantity)} ${esc(p.unit)}</b></div>
      <div><span class="k">原产国</span><b>${esc(p.origin || '-')}</b></div>
      <div><span class="k">目的地</span><b>${esc(p.destination || '-')}</b></div>
      <div><span class="k">生产商</span><b>${esc(p.producer || '-')}</b></div>
      <div><span class="k">当前状态</span><b>${esc(p.status)}</b></div>
      <div><span class="k">存证事件数</span><b>${total} 条</b></div>
      <div><span class="k">全流程跨度</span><b>${rows.length ? dtText(new Date(rows[rows.length - 1].ev.timestamp) - new Date(rows[0].ev.timestamp)) : '-'}</b></div>
    </div>

    <div class="concl ${okAll ? '' : 'bad'}" style="margin-top:18px">
      <b>${okAll ? '存证核验结论：全部通过' : '存证核验结论：存在未通过项'}</b> ——
      共 ${total} 条存证事件，浏览器本地重算 Merkle 存在性证明通过 <b>${passed} / ${total}</b> 条。
      哈希算法为国密 SM3，交易与区块由联盟节点 SM2 私钥签名。
    </div>

    <h2>二、全流程存证事件明细</h2>
    <table>
      <thead><tr><th class="c">序号</th><th>业务环节</th><th>责任方</th><th>时间</th><th class="c">区块</th><th class="c">上链间隔</th><th>数据摘要 SM3</th></tr></thead>
      <tbody>${eventRows}</tbody>
    </table>

    <h2>三、Merkle 存在性证明验算</h2>
    <table>
      <thead><tr><th class="c">序号</th><th class="c">区块</th><th>Merkle 根</th><th class="c">proof 层数</th><th class="c">本地验算结果</th></tr></thead>
      <tbody>
        ${rows.map(({ ev, p: pr, ok }) => `<tr>
          <td class="c">${ev.seq}</td><td class="c">#${ev.blockIndex}</td>
          <td class="mono">${esc(pr?.merkleRoot || '—')}</td>
          <td class="c">${pr?.proof ? pr.proof.length : '—'}</td>
          <td class="c"><b class="${ok ? 'ok' : 'bad'}">${ok ? '✓ 通过' : '✗ 未通过'}</b></td>
        </tr>`).join('')}
      </tbody>
    </table>

    <div class="foot">
      说明：本报告由溯源系统前端直接在浏览器本地生成，Merkle 证明使用前端纯 JS SM3 重算（不采信后端返回结论）；
      每条事件的数据摘要 dataHash 可由原始单据内容重算比对，校验方法见系统「溯源查询与存证校验」页。
      任何链上数据被篡改都会导致交易哈希、Merkle 根或区块签名变化，并被其他联盟节点拒绝。
    </div>
  </div>
</body></html>`;
}


async function showProof(ev) {
  proofEvent.value = ev;
  proofData.value = null;
  localCheck.value = null;
  proofLoading.value = true;
  try {
    const p = await api.proof(ev.txHash);
    proofData.value = p;
    // 前端本地重算：仅凭 leaf + proof[]，不信任后端 returned verified
    localCheck.value = verifyMerkleProof(p.leaf, p.proof, p.merkleRoot);
  } catch (e) {
    error.value = '获取存在性证明失败：' + e.message;
  } finally {
    proofLoading.value = false;
  }
}

async function search(id = keyword.value) {
  if (!id.trim()) { error.value = '请输入商品编号'; return; }
  loading.value = true; error.value = ''; product.value = null;
  verifyResult.value = null; verifyEvent.value = null;
  try {
    product.value = await api.trace(id.trim());
    keyword.value = id.trim();
  } catch (e) { error.value = e.message; } finally { loading.value = false; }
}
onMounted(() => { if (keyword.value) search(keyword.value); });
watch(() => route.query.product, v => { if (v) search(v); });

function startVerify(ev) {
  verifyEvent.value = ev;
  rawJson.value = JSON.stringify(ev.data, null, 2);
  verifyResult.value = null;
}

async function doVerify() {
  verifying.value = true; error.value = '';
  try {
    const data = JSON.parse(rawJson.value);
    verifyResult.value = await api.verify(product.value.productId, verifyEvent.value.seq, data);
  } catch (e) {
    error.value = e.message.includes('JSON') ? '单据内容不是合法 JSON，请检查格式' : e.message;
  } finally { verifying.value = false; }
}

function badge(status) { return statusBadge(status); }
function roleBadge(role) { return roleColor(role); }
function time(ts) { return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-'; }
</script>

<template>
  <div>
    <div class="page-head">
      <div><h2>{{ t('trace.h2') }}</h2><p>{{ t('trace.p') }}</p></div>
      <button v-if="product" class="btn primary" :disabled="reportBusy" @click="exportReport">
        <span v-if="reportBusy" class="spinner"></span>{{ reportBusy ? t('trace.exporting') : t('trace.export') }}
      </button>
    </div>

    <div class="card" style="padding:16px;margin-bottom:16px">
      <div style="display:flex;gap:10px;max-width:620px">
        <input v-model="keyword" class="search-input" :placeholder="t('trace.searchPh')" @keyup.enter="search()" />
        <button class="btn primary" :disabled="loading" @click="search()">
          <span v-if="loading" class="spinner"></span>{{ t('trace.search') }}
        </button>
      </div>
      <div v-if="error" class="alert error" style="margin:14px 0 0">{{ error }}</div>
    </div>

    <template v-if="product">
      <div class="card" style="margin-bottom:16px">
        <div class="card-head">
          <span class="card-title">{{ product.name }}</span>
          <span class="badge" :class="badge(product.status)">{{ product.status }}</span>
        </div>
        <div class="card-body">
          <div class="kv" style="grid-template-columns:repeat(4, 1fr);gap:14px">
            <div><span class="k">商品编号</span><br /><b class="mono">{{ product.productId }}</b></div>
            <div><span class="k">HS 编码</span><br /><b>{{ product.hsCode || '-' }}</b></div>
            <div><span class="k">批次号</span><br /><b>{{ product.batchNo || '-' }}</b></div>
            <div><span class="k">数量</span><br /><b>{{ product.quantity }} {{ product.unit }}</b></div>
            <div><span class="k">原产国</span><br /><b>{{ product.origin || '-' }}</b></div>
            <div><span class="k">目的地</span><br /><b>{{ product.destination || '-' }}</b></div>
            <div><span class="k">生产商</span><br /><b>{{ product.producer || '-' }}</b></div>
            <div><span class="k">存证事件</span><br /><b>{{ product.events.length }} 条</b></div>
          </div>
        </div>
      </div>

      <div class="card" style="margin-bottom:16px">
        <div class="card-head"><span class="card-title">{{ t('trace.stat.title') }}</span><span class="small muted">{{ t('trace.stat.sub', { n: stats.count }) }}</span></div>
        <div class="card-body">
          <div class="grid grid-4" style="gap:12px;margin-bottom:14px">
            <div class="stat-box"><div class="k">{{ t('trace.stat.total') }}</div><b>{{ dtText(stats.total) }}</b></div>
            <div class="stat-box"><div class="k">{{ t('trace.stat.avg') }}</div><b>{{ dtText(Math.round(stats.avg)) }}</b></div>
            <div class="stat-box"><div class="k">{{ t('trace.stat.slowest') }}</div><b>{{ stats.slowest ? stats.slowest.ev.typeLabel : '-' }}</b><div class="small muted">{{ stats.slowest ? dtText(stats.slowest.dt) : '' }}</div></div>
            <div class="stat-box"><div class="k">{{ t('trace.stat.range') }}</div><b>#{{ product.events[0] ? product.events[0].blockIndex : '-' }} → #{{ product.events[product.events.length - 1].blockIndex }}</b></div>
          </div>
          <div class="dur-bars">
            <div v-for="s in steps" :key="s.i" class="dur-bar-item" :title="s.ev.typeLabel + ' · ' + dtText(s.dt)">
              <div class="dur-bar" :style="{ height: Math.max(4, barWidth(s.dt) * 0.62) + '%' }"></div>
              <span class="dur-bar-label">{{ dtText(s.dt) }}</span>
            </div>
          </div>
          <div class="small muted" style="margin-top:6px">柱高代表该环节上链间隔（相对最慢一步，悬停可看环节名）</div>
        </div>
      </div>

      <div class="grid grid-2" style="grid-template-columns: 1.15fr .85fr; align-items:start">
        <div class="card">
          <div class="card-head"><span class="card-title">{{ t('trace.timeline') }}</span><span class="small muted">{{ t('trace.timelineSub') }}</span></div>
          <div class="card-body">
            <div class="timeline">
              <div class="tl-item" v-for="(ev, index) in product.events" :key="ev.seq">
                <div class="tl-head">
                  <span class="tl-title">{{ ev.typeLabel }}</span>
                  <span class="badge" :class="roleBadge(ev.actorRole)">{{ ev.roleLabel }}</span>
                  <span class="tl-time">{{ time(ev.timestamp) }}</span>
                  <span class="tl-chip">区块 #{{ ev.blockIndex }}</span>
                  <span v-if="steps[index] && steps[index].dt !== null" class="tl-chip dur">+{{ dtText(steps[index].dt) }}</span>
                  <button class="btn sm ghost" @click="showProof(ev)">{{ t('trace.proofBtn') }}</button>
                  <button class="btn sm ghost" style="margin-left:6px" @click="startVerify(ev)">{{ t('trace.verifyBtn') }}</button>
                </div>
                <div class="tl-data">
                  <div class="kv" style="grid-template-columns: 90px 1fr">
                    <template v-for="(v, k) in ev.data" :key="k">
                      <span class="k">{{ k }}</span><span>{{ v }}</span>
                    </template>
                  </div>
                  <div class="small muted" style="margin-top:9px">
                    dataHash: <span class="mono">{{ ev.dataHash }}</span>
                  </div>
                  <div class="small muted">txHash: <span class="mono">{{ ev.txHash }}</span></div>
                  <div v-if="steps[index] && steps[index].dt !== null" class="tl-bar-wrap" :title="'上链耗时 ' + dtText(steps[index].dt)">
                    <div class="tl-bar" :style="{ width: barWidth(steps[index].dt) + '%' }"></div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><span class="card-title">{{ t('trace.verify') }}</span></div>
          <div class="card-body">
            <template v-if="!verifyEvent">
              <div class="empty">点击左侧任一事件的「校验存证」按钮<br />将原始单据内容粘贴到此处进行哈希比对</div>
            </template>
            <template v-else>
              <div class="alert info small">
                正在校验：第 {{ verifyEvent.seq }} 条 · {{ verifyEvent.typeLabel }}（{{ verifyEvent.roleLabel }}）
              </div>
              <div class="field">
                <label>原始单据内容（JSON 格式，可修改以模拟篡改）</label>
                <textarea v-model="rawJson" style="min-height:180px;font-family:ui-monospace,monospace;font-size:12px"></textarea>
              </div>
              <button class="btn primary" style="width:100%" :disabled="verifying" @click="doVerify">
                <span v-if="verifying" class="spinner"></span>执行哈希校验
              </button>
              <div v-if="verifyResult" class="alert" :class="verifyResult.verified ? 'success' : 'error'" style="margin-top:14px">
                <b>{{ verifyResult.verified ? '校验通过：单据与链上存证一致' : '校验失败：单据已被篡改或不匹配' }}</b>
                <div class="mono small" style="margin-top:7px">链上哈希　{{ verifyResult.dataHash || verifyResult.onChainHash }}</div>
                <div class="mono small">本地计算　{{ verifyResult.computedHash }}</div>
              </div>
              <div class="small muted" style="margin-top:14px;line-height:1.8">
                校验原理：对单据内容做稳定序列化后计算国密 SM3，与链上事件记录的 dataHash 逐字节比对。任何字段被修改都会导致哈希不一致。
              </div>
            </template>
          </div>
        </div>
      </div>

      <!-- Merkle 存在性证明：浏览器本地重算，无需信任后端返回的结论 -->
      <div v-if="proofEvent" class="card" style="margin-top:16px">
        <div class="card-head">
          <span class="card-title">Merkle 存在性证明 · 第 {{ proofEvent.seq }} 条 {{ proofEvent.typeLabel }}</span>
          <button class="btn sm ghost" @click="proofEvent = null">关闭</button>
        </div>
        <div class="card-body">
          <div v-if="proofLoading">正在生成证明…</div>
          <template v-else-if="proofData && proofData.ok">
            <div class="alert" :class="localCheck ? 'success' : 'error'">
              <b>{{ localCheck ? '本地校验通过：该交易确实存在于区块中' : '本地校验失败：proof 与区块 Merkle 根不符' }}</b>
              <div class="small" style="margin-top:6px">
                校验在浏览器本地用纯 JS SM3 完成，仅凭交易哈希与 proof 路径重算，未采用后端结论。
              </div>
            </div>
            <div class="kv" style="grid-template-columns:110px 1fr;gap:8px;margin:14px 0">
              <span class="k">所在区块</span><span class="mono">#{{ proofData.blockIndex }} · {{ proofData.blockHash.slice(0, 24) }}…</span>
              <span class="k">出块节点</span><span>{{ proofData.blockHeader.producer }}</span>
              <span class="k">区块 Merkle 根</span><span class="mono">{{ proofData.merkleRoot }}</span>
              <span class="k">交易哈希(叶子)</span><span class="mono">{{ proofData.leaf }}</span>
              <span class="k">区块内交易数</span><span>{{ proofData.leafCount }}</span>
              <span class="k">proof 长度</span><span>{{ proofData.proof.length }} 层</span>
            </div>
            <div class="small muted" style="margin-bottom:6px">证明路径（自底向上，与兄弟哈希拼接后逐层 SM3）：</div>
            <div v-for="(step, i) in proofData.proof" :key="i" class="mono small" style="padding:5px 8px;background:#f9fdff;color:#1e40af;border:1px solid #e9f3fb;border-radius:6px;margin-bottom:4px;word-break:break-all">
              L{{ i + 1 }} · 兄弟节点在{{ step.position === 'left' ? '左' : '右' }}侧 · 兄弟哈希 {{ step.hash }}
            </div>
            <div v-if="!proofData.proof.length" class="small muted">该区块仅含 1 笔交易，Merkle 根即交易哈希本身，无需中间路径。</div>
            <div class="small muted" style="margin-top:12px;line-height:1.8">
              信任链：交易哈希 → Merkle 根 → 区块头（含出块者签名）→ 联盟成员公钥。区块头由出块节点 SM2 签名，任何篡改都会导致区块哈希变化并被其他节点拒绝。
            </div>
          </template>
          <div v-else class="alert error">无法生成证明：交易可能尚未出块。</div>
        </div>
      </div>
    </template>

    <div v-else-if="!error" class="card"><div class="empty">输入商品编号开始查询全链条溯源记录</div></div>
  </div>
</template>

<style scoped>
.search-input { flex: 1; padding: 11px 13px; border: 1px solid var(--border); border-radius: 8px; outline: none; }
.search-input:focus { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(13,148,136,.1); }
.stat-box { border: 1px solid var(--border); border-radius: 9px; padding: 10px 12px; background: #fbfdff; }
.stat-box .k { color: var(--muted); font-size: 11px; margin-bottom: 4px; }
.stat-box b { font-size: 15px; color: #1e40af; }
.dur-bars { display: flex; align-items: flex-end; gap: 4px; height: 96px; padding: 10px 6px 0; border: 1px solid var(--border); border-radius: 9px; background: linear-gradient(180deg, #fbfdff, #f3f9fe); overflow-x: auto; }
.dur-bar-item { flex: 1 1 14px; min-width: 14px; height: 100%; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; gap: 2px; }
.dur-bar { width: 100%; max-width: 20px; border-radius: 4px 4px 2px 2px; background: linear-gradient(180deg, #7cc4f5, #3b82f6); box-shadow: 0 1px 3px rgba(37,99,235,.25); }
.dur-bar-label { font-size: 9px; color: #8aa4c4; white-space: nowrap; transform: scale(.92); }
.tl-chip { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 20px; background: #f3f9ff; border: 1px solid #dcecfb; color: #4a6d96; font-size: 11px; }
.tl-chip.dur { background: #f0fdfa; border-color: #ccfbf1; color: #0f766e; }
.tl-bar-wrap { height: 6px; background: #eef6fc; border-radius: 6px; margin-top: 9px; overflow: hidden; }
.tl-bar { height: 100%; border-radius: 6px; background: linear-gradient(90deg, #67c3f3, #3b82f6); opacity: .8; }
</style>
