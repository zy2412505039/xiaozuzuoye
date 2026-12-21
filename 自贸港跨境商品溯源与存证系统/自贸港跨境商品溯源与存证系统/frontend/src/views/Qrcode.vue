<script setup>
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../api';

const router = useRouter();
const items = ref([]);
const loading = ref(false);
const error = ref('');
const keyword = ref('');
const selected = ref(null);

const overview = ref(null);
const alerts = ref([]);
const riskError = ref('');
const scanProduct = ref('');
const scanRegion = ref('本地回环');
const regions = ['本地回环', '海口', '上海', '境外'];
const notice = ref('');

async function loadRisk() {
  riskError.value = '';
  try {
    const [o, a] = await Promise.all([api.qrRiskOverview(), api.qrRiskAlerts(50)]);
    overview.value = o;
    alerts.value = a.items || [];
  } catch (e) { riskError.value = e.message; }
}

async function load() {
  loading.value = true; error.value = '';
  try {
    const r = await api.qrcodes();
    items.value = r.items || [];
    if (!scanProduct.value && items.value.length) scanProduct.value = items.value[0].productId;
    await loadRisk();
  } catch (e) { error.value = e.message; } finally { loading.value = false; }
}
onMounted(load);

async function simulateScan(times = 1) {
  if (!scanProduct.value) { notice.value = '请先选择商品'; return; }
  notice.value = '';
  try {
    let last = null;
    for (let i = 0; i < times; i++) last = await api.qrcodeScan(scanProduct.value, scanRegion.value);
    notice.value = `已记录 ${times} 次扫码，最近一次风险等级：${last.scan.level}（命中 ${last.scan.rules.length} 条规则）`;
    await loadRisk();
  } catch (e) { notice.value = e.message; }
}

async function resetRisk() {
  try { await api.qrRiskReset(); notice.value = '风控演示数据已复位'; await loadRisk(); }
  catch (e) { notice.value = e.message; }
}

function levelLabel(l) { return ({ high: '高风险', medium: '中风险', low: '低风险', none: '正常' })[l] || l; }
function time(ts) { return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-'; }
function maxTrend() { return Math.max(1, ...(overview.value?.trend || []).map(t => t.total)); }

const filtered = () => {
  const k = keyword.value.trim().toLowerCase();
  if (!k) return items.value;
  return items.value.filter(p =>
    (p.productId || '').toLowerCase().includes(k) || (p.name || '').toLowerCase().includes(k));
};

function goTrace(productId) {
  router.push({ path: '/trace', query: { product: productId } });
}

function download(qr) {
  const a = document.createElement('a');
  a.href = qr.dataUrl;
  a.download = `溯源码-${qr.productId}.png`;
  a.click();
}
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h2>一物一码 · 溯源码</h2>
        <p>每件商品绑定唯一溯源码，扫码直达全生命周期链上溯源页，防止真货调包</p>
      </div>
      <button class="btn ghost" @click="load">刷新</button>
    </div>

    <div class="alert info small" style="margin-bottom:16px">
      <b>实物锚定说明：</b>二维码内容为该商品的溯源页地址（<span class="mono">/#/trace?product=商品编号</span>）。
      将二维码打印粘贴到商品/包装，消费者扫码即可查看链上存证的完整流转记录。二维码与商品编号一一绑定，本地即可扫码访问，无需外网。
    </div>

    <div class="card" style="padding:14px;margin-bottom:16px">
      <input v-model="keyword" class="search-input" placeholder="按商品编号或名称筛选" />
    </div>

    <div v-if="error" class="alert error">{{ error }}</div>
    <div v-if="loading" class="card"><div class="empty">正在生成溯源码…</div></div>

    <div v-else-if="filtered().length" class="qr-grid">
      <div class="card qr-card" v-for="p in filtered()" :key="p.productId">
        <div class="qr-code" @click="selected = p" title="点击查看大图">
          <img :src="p.dataUrl" :alt="`${p.productId} 溯源码`" />
        </div>
        <div class="qr-info">
          <div class="qr-name">{{ p.name }}</div>
          <div class="small muted mono">{{ p.productId }}</div>
          <div class="small muted">{{ p.origin }} · {{ p.quantity }}{{ p.unit }}</div>
          <div class="qr-actions">
            <button class="btn sm primary" @click="goTrace(p.productId)">查看溯源</button>
            <button class="btn sm ghost" @click="download(p)">下载码</button>
          </div>
        </div>
      </div>
    </div>
    <div v-else class="card"><div class="empty">暂无商品，请先在业务工作台登记商品</div></div>

    <!-- 扫码风控与数据看板 -->
    <div class="page-head" style="margin-top:28px">
      <div>
        <h2>扫码风控与数据看板</h2>
        <p>规则引擎识别重复扫码、异地窜货、异常频次与疑似仿冒码，聚合趋势与预警</p>
      </div>
      <button class="btn ghost" @click="loadRisk">刷新看板</button>
    </div>

    <div class="alert info small" style="margin-bottom:16px">
      <b>地域口径：</b>本地演示无公网 IP 地理库，地域由可信注入参数或 IP 段确定性推定；生产环境可替换为 IP 地理库，规则引擎不变。所有风险判定均为确定性规则，可复现、可审计。
    </div>

    <div class="metric-row" v-if="overview">
      <div class="metric"><div class="metric-label">累计扫码</div><div class="metric-value">{{ overview.total }}</div></div>
      <div class="metric"><div class="metric-label">风险事件</div><div class="metric-value">{{ overview.riskCount }}</div></div>
      <div class="metric"><div class="metric-label">高风险</div><div class="metric-value danger">{{ overview.levels.high }}</div></div>
      <div class="metric"><div class="metric-label">命中规则种类</div><div class="metric-value">{{ overview.ruleHits.length }}</div></div>
    </div>

    <div class="risk-grid" v-if="overview">
      <div class="card" style="padding:18px">
        <div class="card-title">近 24 小时扫码趋势</div>
        <div class="trend">
          <div class="trend-col" v-for="t in overview.trend" :key="t.hour" :title="`${t.hour} 时：扫码 ${t.total}，风险 ${t.risk}`">
            <div class="trend-bar" :style="{ height: (t.total / maxTrend() * 100) + '%' }">
              <div class="trend-risk" :style="{ height: t.total ? (t.risk / t.total * 100) + '%' : '0%' }"></div>
            </div>
          </div>
        </div>
        <div class="trend-axis small muted"><span>23 小时前</span><span>当前</span></div>
      </div>
      <div class="card" style="padding:18px">
        <div class="card-title">规则命中 Top</div>
        <div v-if="overview.ruleHits.length" class="rule-list">
          <div class="rule-item" v-for="r in overview.ruleHits" :key="r.label">
            <span>{{ r.label }}</span><b>{{ r.count }}</b>
          </div>
        </div>
        <div v-else class="empty small">暂无规则命中</div>
        <div class="card-title" style="margin-top:18px">风险商品 Top</div>
        <div v-if="overview.topProducts.length" class="rule-list">
          <div class="rule-item" v-for="p in overview.topProducts" :key="p.productId">
            <span class="mono small">{{ p.productId }}</span><b>{{ p.count }}</b>
          </div>
        </div>
        <div v-else class="empty small">暂无风险商品</div>
      </div>
    </div>

    <div class="card" style="padding:18px;margin-bottom:16px">
      <div class="card-title">扫码演示（驱动风控规则）</div>
      <div class="sim-row">
        <select v-model="scanProduct" class="sim-select">
          <option v-for="p in items" :key="p.productId" :value="p.productId">{{ p.productId }} · {{ p.name }}</option>
        </select>
        <select v-model="scanRegion" class="sim-select">
          <option v-for="r in regions" :key="r" :value="r">{{ r }}</option>
        </select>
        <button class="btn sm primary" @click="simulateScan(1)">扫码 1 次</button>
        <button class="btn sm ghost" @click="simulateScan(3)">连续 3 次（重复）</button>
        <button class="btn sm ghost" @click="resetRisk">复位数据</button>
      </div>
      <div v-if="notice" class="small" style="margin-top:10px;color:var(--primary)">{{ notice }}</div>
      <div v-if="riskError" class="alert error small" style="margin-top:10px">{{ riskError }}</div>
    </div>

    <div class="card" style="padding:18px;margin-bottom:16px">
      <div class="card-title">风险预警列表（最近 50 条）</div>
      <div v-if="alerts.length" class="alert-table">
        <div class="alert-tr alert-th"><span>时间</span><span>商品编号</span><span>地域</span><span>等级</span><span>命中规则</span></div>
        <div class="alert-tr" v-for="a in alerts" :key="a.id">
          <span class="small">{{ time(a.ts) }}</span>
          <span class="small mono">{{ a.productId }}</span>
          <span class="small">{{ a.region }}</span>
          <span><span class="level" :class="a.level">{{ levelLabel(a.level) }}</span></span>
          <span class="small muted">{{ a.rules.map(r => r.label).join('、') }}</span>
        </div>
      </div>
      <div v-else class="empty small">暂无风险预警，可用上方「扫码演示」触发规则</div>
    </div>

    <!-- 大图弹层 -->
    <div v-if="selected" class="modal-mask" @click.self="selected = null">
      <div class="modal-card">
        <div class="modal-head">
          <b>溯源码 · {{ selected.productId }}</b>
          <button class="link-btn" @click="selected = null">关闭</button>
        </div>
        <img :src="selected.dataUrl" class="modal-qr" :alt="selected.productId" />
        <div class="small muted mono" style="text-align:center;word-break:break-all">{{ selected.url }}</div>
        <button class="btn primary" style="width:100%;margin-top:14px" @click="download(selected)">下载二维码</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.search-input { width:100%; padding:11px 13px; border:1px solid var(--border); border-radius:8px; outline:none; }
.search-input:focus { border-color:var(--primary); }
.qr-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(320px,1fr)); gap:16px; }
.qr-card { display:flex; gap:16px; padding:16px; align-items:center; }
.qr-code { width:120px; height:120px; flex-shrink:0; cursor:zoom-in; background:#fff; padding:6px; border:1px solid var(--border); border-radius:10px; }
.qr-code img { width:100%; height:100%; display:block; }
.qr-info { min-width:0; flex:1; }
.qr-name { font-weight:500; margin-bottom:4px; }
.qr-actions { display:flex; gap:8px; margin-top:12px; }
.modal-mask { position:fixed; inset:0; background:rgba(0,0,0,.45); display:grid; place-items:center; z-index:50; }
.modal-card { background:var(--card); color:var(--card-foreground); padding:22px; border-radius:16px; width:340px; }
.modal-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; }
.modal-qr { width:260px; height:260px; display:block; margin:0 auto 12px; background:#fff; padding:10px; border-radius:12px; }
.metric-row { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:12px; margin-bottom:16px; }
.metric { background:var(--muted); border-radius:8px; padding:14px 16px; }
.metric-label { font-size:12px; color:var(--muted-foreground); }
.metric-value { font-size:24px; font-weight:500; margin-top:4px; }
.metric-value.danger { color:var(--status-danger); }
.card-title { font-weight:500; font-size:14px; margin-bottom:14px; }
.risk-grid { display:grid; grid-template-columns:minmax(0,1.6fr) minmax(0,1fr); gap:16px; margin-bottom:16px; }
.trend { height:140px; display:flex; align-items:flex-end; gap:3px; }
.trend-col { flex:1; height:100%; display:flex; align-items:flex-end; }
.trend-bar { width:100%; min-height:2px; background:var(--primary); opacity:.32; border-radius:2px 2px 0 0; position:relative; overflow:hidden; }
.trend-risk { position:absolute; bottom:0; left:0; right:0; background:var(--status-danger); opacity:.9; }
.trend-axis { display:flex; justify-content:space-between; margin-top:8px; }
.rule-list { display:flex; flex-direction:column; gap:8px; }
.rule-item { display:flex; justify-content:space-between; gap:10px; font-size:13px; border-bottom:1px solid var(--border); padding-bottom:6px; }
.rule-item b { font-weight:500; }
.sim-row { display:flex; flex-wrap:wrap; gap:10px; align-items:center; }
.sim-select { padding:8px 10px; border:1px solid var(--border); border-radius:8px; outline:none; max-width:280px; }
.alert-table { display:flex; flex-direction:column; }
.alert-tr { display:grid; grid-template-columns:150px 1.4fr .8fr 80px 2fr; gap:10px; padding:8px 4px; border-bottom:1px solid var(--border); align-items:center; }
.alert-th { font-size:12px; color:var(--muted-foreground); }
.level { font-size:12px; padding:2px 8px; border-radius:10px; }
.level.high { background:var(--status-danger-surface); color:var(--status-danger); }
.level.medium { background:var(--status-warning-surface); color:var(--status-warning); }
.level.low { background:var(--status-info-surface); color:var(--status-info); }
@media (max-width:900px) { .metric-row { grid-template-columns:repeat(2,minmax(0,1fr)); } .risk-grid { grid-template-columns:1fr; } }
</style>
