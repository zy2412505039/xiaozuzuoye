<script setup>
/** 通用业务工作台：按角色配置可执行动作与表单字段 */
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../api';
import { statusBadge } from '../utils/status';

const props = defineProps({
  title: String,
  desc: String,
  actions: { type: Array, required: true },
});
const router = useRouter();
const products = ref([]);
const error = ref('');
const message = ref('');
const busy = ref(false);
const dialog = ref(null);
const form = ref({});

async function load() {
  try { products.value = await api.products(); } catch (e) { error.value = e.message; }
}
onMounted(load);

function isAllowed(action, p) {
  return !action.statuses || action.statuses.includes(p.status);
}
function badge(status) { return statusBadge(status); }
function open(action, p) {
  dialog.value = { action, product: p };
  const defaults = {};
  action.fields.forEach(f => {
    defaults[f.name] = f.default !== undefined ? f.default : '';
  });
  if (defaults.reportNo === '') defaults.reportNo = 'REC-' + String(Date.now()).slice(-6);
  if (defaults.trackingNo === '') defaults.trackingNo = 'TRK-' + String(Date.now()).slice(-6);
  if (defaults.declareNo === '') defaults.declareNo = 'DEC-' + String(Date.now()).slice(-6);
  form.value = defaults;
  error.value = ''; message.value = '';
}

async function submit() {
  if (!dialog.value) return;
  busy.value = true; error.value = '';
  try {
    const { action, product } = dialog.value;
    const r = await api.act(action.endpoint(product.productId), { data: { ...form.value } });
    message.value = `${action.label}已上链存证（区块 #${r.blockIndex}）`;
    dialog.value = null;
    await load();
  } catch (e) { error.value = e.message; } finally { busy.value = false; }
}
</script>

<template>
  <div>
    <div class="page-head">
      <div><h2>{{ title }}</h2><p>{{ desc }}</p></div>
      <button class="btn ghost" @click="load">刷新列表</button>
    </div>
    <div v-if="error" class="alert error">{{ error }}</div>
    <div v-if="message" class="alert success">{{ message }}</div>

    <div class="card" style="margin-bottom:16px">
      <div class="card-head">
        <span class="card-title">可执行业务操作</span>
        <span class="small muted">{{ actions.length }} 类操作 · 均由当前角色节点签名</span>
      </div>
      <div class="card-body">
        <div class="grid grid-4">
          <div v-for="a in actions" :key="a.key" class="card" style="padding:15px;box-shadow:none">
            <div style="font-weight:600;margin-bottom:5px">{{ a.label }}</div>
            <div class="small muted" style="min-height:36px;line-height:1.6">{{ a.desc }}</div>
            <div class="small mono" style="color:var(--primary);margin-top:8px">{{ a.method }}</div>
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><span class="card-title">商品列表</span><span class="small muted">仅显示当前状态下可执行操作的商品</span></div>
      <table>
        <thead><tr><th>商品编号</th><th>名称</th><th>原产地 → 目的地</th><th>当前状态</th><th>存证数</th><th>执行操作</th></tr></thead>
        <tbody>
          <template v-for="p in products" :key="p.productId">
            <tr v-if="actions.some(a => isAllowed(a, p))">
              <td class="mono">{{ p.productId }}</td>
              <td><b>{{ p.name }}</b></td>
              <td class="small">{{ p.origin }} → {{ p.destination }}</td>
              <td><span class="badge" :class="badge(p.status)">{{ p.statusLabel }}</span></td>
              <td>{{ p.eventCount }}</td>
              <td>
                <div class="btn-row">
                  <button v-for="a in actions.filter(x => isAllowed(x, p))" :key="a.key"
                          class="btn sm" :class="a.style || 'primary'" @click="open(a, p)">{{ a.label }}</button>
                  <button class="btn sm ghost" @click="router.push('/trace?product=' + p.productId)">溯源</button>
                </div>
              </td>
            </tr>
          </template>
          <tr v-if="!products.some(p => actions.some(a => isAllowed(a, p)))">
            <td colspan="6" class="empty">当前没有可执行操作的商品，请等待其他业务方完成前序环节</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="dialog" class="modal-mask" @click.self="dialog = null">
      <div class="modal">
        <div class="modal-head">
          {{ dialog.action.label }} · {{ dialog.product.name }}
          <button class="close-x" @click="dialog = null">×</button>
        </div>
        <div class="modal-body">
          <p class="small muted">商品编号：{{ dialog.product.productId }}　|　当前状态：{{ dialog.product.statusLabel }}</p>
          <div :class="dialog.action.fields.length > 3 ? 'form-grid-2' : ''">
            <div class="field" v-for="f in dialog.action.fields" :key="f.name">
              <label>{{ f.label }}</label>
              <select v-if="f.options" v-model="form[f.name]">
                <option v-for="o in f.options" :key="o">{{ o }}</option>
              </select>
              <textarea v-else-if="f.type === 'textarea'" v-model="form[f.name]" :placeholder="f.placeholder"></textarea>
              <input v-else v-model="form[f.name]" :placeholder="f.placeholder || ''" />
            </div>
          </div>
          <div class="alert info small">{{ dialog.action.desc }}。提交后由「{{ dialog.action.method }}」合约执行，状态变更与证据哈希写入区块。</div>
        </div>
        <div class="modal-foot">
          <button class="btn ghost" @click="dialog = null">取消</button>
          <button class="btn primary" :disabled="busy" @click="submit"><span v-if="busy" class="spinner"></span>确认上链</button>
        </div>
      </div>
    </div>
  </div>
</template>
