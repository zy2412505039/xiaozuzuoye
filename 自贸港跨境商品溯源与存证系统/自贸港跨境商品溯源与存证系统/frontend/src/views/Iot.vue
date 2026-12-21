<script setup>
/** IoT 可信采集监控：设备清单、模拟采集上链、签名篡改演示 */
import { ref, computed, onMounted } from 'vue';
import { api } from '../api';
import { auth } from '../store/auth';

// 写链采集仅限设备归属方（仓储 / 物流）与监管方，与后端 /api/iot/collect 的角色限制一致
const canCollect = computed(() => ['warehouse', 'logistics', 'regulator'].includes(auth.role.value));

const devices = ref([]);
const products = ref([]);
const form = ref({ deviceId: '', productId: '', value: '' });
const busy = ref(false);
const message = ref('');
const error = ref('');
const lastReading = ref(null); // { reading, signature }
const tamperValue = ref('');
const verifyResult = ref(null);

async function load() {
  try {
    const [d, p] = await Promise.all([api.iotDevices(), api.products()]);
    devices.value = d.devices;
    products.value = p;
    if (!form.value.deviceId && d.devices.length) {
      form.value.deviceId = d.devices[0].id;
      syncPlaceholder();
    }
    if (!form.value.productId && p.length) form.value.productId = p[0].productId;
  } catch (e) { error.value = e.message; }
}
onMounted(load);

function currentDevice() { return devices.value.find(x => x.id === form.value.deviceId) || {}; }
function syncPlaceholder() {
  const d = currentDevice();
  form.value.value = (d.type === 'temperature' || d.type === 'humidity') ? '' : '';
}

async function collect() {
  busy.value = true; error.value = ''; message.value = ''; verifyResult.value = null;
  try {
    const payload = { deviceId: form.value.deviceId, productId: form.value.productId };
    if (form.value.value !== '') {
      payload.value = (currentDevice().type === 'gps') ? form.value.value : Number(form.value.value);
    }
    const r = await api.iotCollect(payload);
    message.value = `采集已由设备 SM2 签名并上链（区块 #${r.blockIndex}），链上验签通过`;
    lastReading.value = {
      deviceId: r.reading.deviceId, productId: r.reading.productId, ts: r.reading.ts,
      metric: r.reading.metric, value: r.reading.value, unit: r.reading.unit,
      signature: r.signature,
    };
    tamperValue.value = String(r.reading.value);
  } catch (e) { error.value = e.message; } finally { busy.value = false; }
}

async function verify(tampered) {
  if (!lastReading.value) return;
  verifyResult.value = null; error.value = '';
  try {
    const payload = { ...lastReading.value };
    if (tampered) payload.value = tamperValue.value;
    // 用采集时设备生成的真实签名，按注册公钥重算校验；改动读数后必然验签失败
    verifyResult.value = await api.iotVerify(payload);
  } catch (e) { error.value = e.message; }
}

function time(ts) { return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-'; }
function typeLabel(t) { return { temperature: '温度', humidity: '湿度', gps: 'GPS 定位' }[t] || t; }
</script>

<template>
  <div>
    <div class="page-head">
      <div><h2>IoT 可信采集监控</h2><p>设备 SM2 私钥签名采集读数，链上用注册公钥验签；伪造或篡改读数无法上链</p></div>
      <button class="btn ghost" @click="load">刷新</button>
    </div>

    <div v-if="error" class="alert error">{{ error }}</div>
    <div v-if="message" class="alert success">{{ message }}</div>

    <div class="grid grid-2" style="grid-template-columns: 1.1fr .9fr; align-items:start">
      <div class="card">
        <div class="card-head"><span class="card-title">注册设备</span><span class="small muted">{{ devices.length }} 台 · SM2 密钥 + 联盟 CA 证书</span></div>
        <div class="card-body">
          <table style="width:100%">
            <thead><tr><th>设备编号</th><th>名称</th><th>类型</th><th>归属角色</th><th>CA 证书</th><th>安全区间</th></tr></thead>
            <tbody>
              <tr v-for="d in devices" :key="d.id" @click="form.deviceId = d.id; syncPlaceholder()" style="cursor:pointer"
                  :class="form.deviceId === d.id ? 'row-active' : ''">
                <td class="mono">{{ d.id }}</td>
                <td><b class="small">{{ d.name }}</b></td>
                <td><span class="badge blue">{{ typeLabel(d.type) }}</span></td>
                <td class="small">{{ d.role }}</td>
                <td><span class="badge" :class="d.certificate?.ok ? 'green' : 'red'" :title="d.certificate?.reason">
                  {{ d.certificate?.ok ? '有效' : '无效' }} <span class="mono" style="font-size:11px">{{ d.certificate?.serial?.slice(0, 14) }}</span>
                </span><div class="small muted" style="font-size:11px">{{ d.certificate?.expiresAt?.slice(0, 10) }}</div></td>
                <td class="small mono">{{ d.safeMin !== null ? `[${d.safeMin}, ${d.safeMax}] ${d.unit}` : '—' }}</td>
              </tr>
            </tbody>
          </table>

          <div style="margin-top:18px;padding-top:16px;border-top:1px solid var(--border)">
            <div style="font-weight:600;margin-bottom:12px">模拟一次采集并上链</div>
            <div class="field">
              <label>商品</label>
              <select v-model="form.productId">
                <option v-for="p in products" :key="p.productId" :value="p.productId">{{ p.productId }} · {{ p.name }}</option>
              </select>
            </div>
            <div class="field">
              <label>采集读数（留空则自动生成安全区间内的值）</label>
              <input v-model="form.value" :placeholder="currentDevice().type === 'gps' ? '如 18.5074,109.9123' : '如 4.5'" />
            </div>
            <button class="btn primary" :disabled="busy || !form.deviceId || !form.productId || !canCollect" @click="collect">
              <span v-if="busy" class="spinner"></span>设备签名并上链
            </button>
            <div v-if="!canCollect" class="small muted" style="margin-top:10px;line-height:1.7">
              当前角色为只读查看与验签演示；发起设备采集写链需切换为「仓储方」「物流承运商」或「监管机构」登录。
            </div>
            <div class="small muted" style="margin-top:10px;line-height:1.7">
              提交后由设备私钥对读数签名，经归属角色节点提交；链上合约验签通过才写入账本。想演示超温告警，可填入安全区间外的值（如 15）。
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><span class="card-title">签名篡改演示</span><span class="small muted">验证"读数不可伪造"</span></div>
        <div class="card-body">
          <template v-if="!lastReading">
            <div class="empty">先在左侧模拟一次采集，验签结果将在此展示</div>
          </template>
          <template v-else>
            <div class="alert info small">
              最近采集：{{ lastReading.metric }} = <b>{{ lastReading.value }} {{ lastReading.unit }}</b><br />
              {{ time(lastReading.ts) }}
            </div>
            <div class="field">
              <label>模拟篡改后的读数</label>
              <input v-model="tamperValue" />
            </div>
            <div class="btn-row">
              <button class="btn ghost" @click="verify(false)">校验原始读数</button>
              <button class="btn danger" @click="verify(true)">篡改读数并校验</button>
            </div>
            <div v-if="verifyResult" class="alert" :class="verifyResult.verified ? 'success' : 'error'" style="margin-top:14px">
              <b>{{ verifyResult.verified ? '验签通过：读数与设备签名一致' : '验签失败：读数被篡改' }}</b>
              <div class="small" style="margin-top:5px">{{ verifyResult.reason }} · {{ verifyResult.deviceName }}</div>
            </div>
            <div class="small muted" style="margin-top:14px;line-height:1.8">
              原理：设备对 {设备号, 商品, 时间, 指标, 读数} 做规范序列化后用 SM2 私钥签名。改动任一字段都会使验签失败，链上合约据此拒绝伪造采集。
            </div>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>
