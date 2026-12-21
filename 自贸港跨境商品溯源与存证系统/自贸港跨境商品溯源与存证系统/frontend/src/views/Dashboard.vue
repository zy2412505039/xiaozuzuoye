<script setup>
import { ref, onMounted, computed } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../api';
import { statusBadge } from '../utils/status';

const router = useRouter();
const stats = ref({ productCount: 0, eventCount: 0, byStatus: [] });
const nodes = ref([]);
const blocks = ref([]);
const consistency = ref({ consistent: false, online: 0, total: 0, mismatches: [] });
const error = ref('');

const height = computed(() => nodes.value.length ? Math.max(...nodes.value.map(n => n.height || 0)) : 0);
const onlineCount = computed(() => nodes.value.filter(n => n.online).length);
const totalEvents = computed(() => stats.value.eventCount || 0);
const maxStatus = computed(() => Math.max(1, ...stats.value.byStatus.map(s => s.count)));

function badgeClass(status) { return statusBadge(status); }

async function load() {
  try {
    const [s, n, b, c] = await Promise.all([api.stats(), api.nodes(), api.blocks(6), api.consistency()]);
    stats.value = s; nodes.value = n.nodes; blocks.value = b.blocks; consistency.value = c;
    error.value = '';
  } catch (e) { error.value = e.message; }
}
onMounted(load);

function short(hash) { return hash ? hash.slice(0, 10) + '…' + hash.slice(-6) : '-'; }
function time(ts) { return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-'; }
</script>

<template>
  <div>
    <div v-if="error" class="alert error">{{ error }}　请确认联盟链节点与后端服务已启动。</div>

    <div class="page-head">
      <div>
        <h2>系统总览</h2>
        <p>全链运行态势、联盟节点状态与最新上链记录</p>
      </div>
      <div class="btn-row">
        <span class="badge" :class="consistency.consistent ? 'green' : 'red'" :title="consistency.note || ''">
          {{ consistency.consistent ? '联盟账本一致' : `联盟不一致（${consistency.online}/${consistency.total} 在线）` }}
        </span>
        <button class="btn ghost" @click="load">刷新数据</button>
        <button class="btn primary" @click="router.push('/trace')">开始溯源查询</button>
      </div>
    </div>

    <div class="grid grid-4" style="margin-bottom: 16px;">
      <div class="card stat-card">
        <div class="stat-label">链上商品总数</div>
        <div class="stat-value">{{ stats.productCount }}</div>
        <div class="stat-hint">已登记溯源商品</div>
        <span class="stat-icon">商品</span>
      </div>
      <div class="card stat-card">
        <div class="stat-label">存证事件总数</div>
        <div class="stat-value">{{ totalEvents }}</div>
        <div class="stat-hint">不可篡改的链上记录</div>
        <span class="stat-icon">存证</span>
      </div>
      <div class="card stat-card">
        <div class="stat-label">在线联盟节点</div>
        <div class="stat-value">{{ onlineCount }}<span style="font-size:16px;color:var(--muted)">/{{ nodes.length || 7 }}</span></div>
        <div class="stat-hint">供应商 · 出口商 · 仓储 · 物流 · 海关 · 买家 · 监管</div>
        <span class="stat-icon">节点</span>
      </div>
      <div class="card stat-card">
        <div class="stat-label">当前区块链高度</div>
        <div class="stat-value">{{ height }}</div>
        <div class="stat-hint">创世块为 #0</div>
        <span class="stat-icon">区块</span>
      </div>
    </div>

    <div class="grid grid-2" style="margin-bottom: 16px;">
      <div class="card">
        <div class="card-head">
          <span class="card-title">联盟链节点</span>
          <span class="small muted">{{ onlineCount }} 个在线</span>
        </div>
        <div class="card-body">
          <div v-for="n in nodes" :key="n.id" style="display:flex;align-items:center;justify-content:space-between;padding:10px 0;border-bottom:1px solid #f1f5f9">
            <div style="display:flex;align-items:center;gap:10px">
              <span class="net-dot" :class="{ off: !n.online }"></span>
              <div>
                <div style="font-weight:600;font-size:13px">{{ n.roleLabel }}</div>
                <div class="small muted">{{ n.name }} · {{ n.url }}</div>
              </div>
            </div>
            <span class="badge" :class="n.online ? 'green' : 'red'">{{ n.online ? `高度 ${n.height}` : '离线' }}</span>
          </div>
          <div v-if="!nodes.length" class="empty">暂无节点数据</div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><span class="card-title">商品生命周期分布</span></div>
        <div class="card-body">
          <div v-for="s in stats.byStatus" :key="s.status" style="margin-bottom:13px">
            <div style="display:flex;justify-content:space-between;margin-bottom:5px">
              <span class="badge" :class="badgeClass(s.status)">{{ s.label }}</span>
              <b class="small">{{ s.count }} 件</b>
            </div>
            <div class="progress"><div :style="{ width: (s.count / maxStatus * 100) + '%' }"></div></div>
          </div>
          <div v-if="!stats.byStatus.length" class="empty">尚无商品上链，去供应商工作台登记第一件商品</div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <span class="card-title">最新区块</span>
        <button class="link-btn" @click="router.push('/chain')">查看全部 →</button>
      </div>
      <table>
        <thead><tr><th>高度</th><th>区块哈希</th><th>出块节点</th><th>交易数</th><th>时间</th></tr></thead>
        <tbody>
          <tr v-for="b in blocks" :key="b.hash">
            <td><b>#{{ b.index }}</b></td>
            <td class="mono">{{ short(b.hash) }}</td>
            <td><span class="badge blue">{{ b.producer }}</span></td>
            <td>{{ b.transactions.length }}</td>
            <td class="small muted">{{ time(b.timestamp) }}</td>
          </tr>
          <tr v-if="!blocks.length"><td colspan="5" class="empty">暂无区块</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
