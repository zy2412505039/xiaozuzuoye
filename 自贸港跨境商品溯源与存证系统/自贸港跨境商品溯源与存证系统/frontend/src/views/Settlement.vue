<script setup>
/** 条件触发自动结算：规则引擎预检 + 链上复核后触发结算 */
import { ref, computed, onMounted } from 'vue';
import { api } from '../api';
import { auth } from '../store/auth';
import { normalizeAmount } from '../utils/amount';

// 触发写链仅限买家与监管机构（与后端 /api/settlement/auto 的角色限制一致），其余角色只读查勘
const canTrigger = computed(() => ['buyer', 'regulator'].includes(auth.role.value));

const products = ref([]);
const selected = ref('');
const result = ref(null);
const amount = ref('');
const method = ref('T/T');
const busy = ref(false);
const error = ref('');
const message = ref('');

async function load() {
  try {
    products.value = await api.products();
    if (!selected.value && products.value.length) selected.value = products.value[0].productId;
    if (selected.value) await check();
  } catch (e) { error.value = e.message; }
}
onMounted(load);

async function check() {
  if (!selected.value) return;
  error.value = ''; message.value = ''; result.value = null;
  try { result.value = await api.settlementCheck(selected.value); }
  catch (e) { error.value = e.message; }
}

async function trigger() {
  error.value = ''; message.value = '';
  const amt = normalizeAmount(amount.value);
  if (!amt) {
    error.value = '请填写合法结算金额：大于 0，最多两位小数，可带币种代码（如 85000 USD）';
    return;
  }
  busy.value = true;
  try {
    const r = await api.settlementAuto({ productId: selected.value, amount: amt, method: method.value });
    message.value = `自动结算已上链（区块 #${r.blockIndex}），状态已变为「货款已结算」`;
    await check();
  } catch (e) { error.value = e.message; } finally { busy.value = false; }
}

function ok(c) { return c.ok ? 'green' : 'red'; }
function time(ts) { return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-'; }
</script>

<template>
  <div>
    <div class="page-head">
      <div><h2>条件触发自动结算</h2><p>规则引擎核验质检、放行、全程温控、验收四项条件，链上复核通过后自动触发货款结算</p></div>
      <button class="btn ghost" @click="load">刷新</button>
    </div>

    <div class="card" style="padding:16px;margin-bottom:16px">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <select v-model="selected" @change="check" style="padding:9px 11px;border:1px solid var(--border);border-radius:8px;min-width:260px">
          <option v-for="p in products" :key="p.productId" :value="p.productId">{{ p.productId }} · {{ p.name }} · {{ p.statusLabel }}</option>
        </select>
        <button class="btn primary" :disabled="!selected" @click="check">检查结算条件</button>
      </div>
      <div v-if="error" class="alert error" style="margin:14px 0 0">{{ error }}</div>
      <div v-if="message" class="alert success" style="margin:14px 0 0">{{ message }}</div>
    </div>

    <template v-if="result">
      <div class="grid grid-2" style="grid-template-columns: 1.1fr .9fr; align-items:start">
        <div class="card">
          <div class="card-head">
            <span class="card-title">规则引擎预检</span>
            <span class="badge" :class="result.eligible ? 'green' : 'red'">{{ result.eligible ? '条件全部满足' : '存在未满足条件' }}</span>
          </div>
          <div class="card-body">
            <div v-for="c in result.checks" :key="c.key" style="display:flex;align-items:flex-start;gap:12px;padding:11px 0;border-bottom:1px solid var(--border)">
              <span class="badge" :class="ok(c)">{{ c.ok ? '满足' : '未满足' }}</span>
              <div style="flex:1">
                <div style="font-weight:600;font-size:13px">{{ c.label }}</div>
                <div class="small muted" style="margin-top:3px">{{ c.detail }}</div>
              </div>
            </div>
            <div class="alert" :class="result.eligible ? 'success' : 'info'" style="margin-top:16px">
              {{ result.reason }}。链上合约将独立复核同一套规则，任一条件不满足则整笔交易被拒绝。
            </div>

            <div style="margin-top:18px;padding-top:16px;border-top:1px solid var(--border)">
              <div style="font-weight:600;margin-bottom:12px">触发自动结算（由买家节点签名）</div>
              <div class="form-grid-2">
                <div class="field"><label>结算金额（如 85000 USD，最多两位小数）</label><input v-model="amount" placeholder="如 85000 USD" /></div>
                <div class="field"><label>结算方式</label><select v-model="method"><option>T/T</option><option>L/C</option><option>其他</option></select></div>
              </div>
              <button class="btn primary" :disabled="busy || !result.eligible || !canTrigger" @click="trigger">
                <span v-if="busy" class="spinner"></span>触发自动结算
              </button>
              <div v-if="!canTrigger" class="small muted" style="margin-top:8px">当前角色为只读查看；触发自动结算需切换为「买家」或「监管机构」登录。</div>
              <div v-if="!result.eligible" class="small muted" style="margin-top:8px">条件未满足时按钮禁用；即使强行调用，链上也会拒绝。</div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><span class="card-title">全程温控记录</span><span class="small muted">IoT 设备签名数据</span></div>
          <div class="card-body">
            <div v-if="!result.tempSummary.length" class="empty">暂无 IoT 温控采集记录，自动结算要求至少一条且全部达标</div>
            <div v-for="(t, i) in result.tempSummary" :key="i" style="padding:10px 0;border-bottom:1px solid var(--border)">
              <div style="display:flex;justify-content:space-between;align-items:center">
                <span><b>{{ t.value }} {{ t.unit }}</b> <span class="badge" :class="t.inRange ? 'green' : 'red'" style="margin-left:6px">{{ t.inRange ? '达标' : '超温' }}</span></span>
                <span class="small muted">{{ time(t.ts) }}</span>
              </div>
              <div class="small muted" style="margin-top:4px">来源：{{ t.device }}</div>
            </div>
            <div class="small muted" style="margin-top:14px;line-height:1.8">
              信任链：设备 SM2 私钥签名 → 链上注册公钥验签 → 达标判定写入事件 → 结算规则读取事件。任何环节的读数篡改都会导致验签失败而无法上链。
            </div>
          </div>
        </div>
      </div>
    </template>
    <div v-else class="card"><div class="empty">选择商品并点击「检查结算条件」查看规则引擎预检结果</div></div>
  </div>
</template>
