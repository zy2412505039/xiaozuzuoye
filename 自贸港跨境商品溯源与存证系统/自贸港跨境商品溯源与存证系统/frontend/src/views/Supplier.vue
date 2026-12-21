<script setup>
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../api';
import { statusBadge } from '../utils/status';

const router = useRouter();
const products = ref([]);
const message = ref('');
const error = ref('');
const busy = ref(false);
const showQuality = ref(false);
const qualityTarget = ref('');
const qualityForm = ref({ reportNo: '', result: '合格', lab: '自贸港检验检疫中心', temp: '', remark: '' });

function genId() {
  return 'FTZ-' + new Date().getFullYear() + '-' + String(Date.now()).slice(-6);
}
const form = ref({
  productId: genId(), name: '', hsCode: '', batchNo: '', origin: '',
  destination: '中国海口', quantity: '', unit: 'kg', producer: '', description: '',
});
/** 字段级隐私：勾选后这些字段在链上只保存 SM4 密文，公开查询只见掩码 */
const privateOptions = [
  { key: 'producer', label: '生产商' },
  { key: 'origin', label: '原产地' },
  { key: 'destination', label: '目的地' },
  { key: 'quantity', label: '数量' },
  { key: 'description', label: '商品描述' },
];
const privateFields = ref([]);

async function load() {
  try { products.value = await api.products(); } catch (e) { error.value = e.message; }
}
onMounted(load);

async function register() {
  error.value = ''; message.value = '';
  if (!form.value.name || !form.value.productId) { error.value = '请填写商品编号与商品名称'; return; }
  busy.value = true;
  try {
    const r = await api.act('/api/products/register', { ...form.value, privateFields: privateFields.value });
    message.value = `登记成功，交易已写入区块 #${r.blockIndex}${privateFields.value.length ? '（隐私字段已加密上链）' : ''}`;
    form.value = { productId: genId(), name: '', hsCode: '', batchNo: '', origin: '', destination: '中国海口', quantity: '', unit: 'kg', producer: '', description: '' };
    privateFields.value = [];
    await load();
  } catch (e) { error.value = e.message; } finally { busy.value = false; }
}

function openQuality(id) {
  qualityTarget.value = id;
  qualityForm.value = { reportNo: 'QC-' + String(Date.now()).slice(-6), result: '合格', lab: '自贸港检验检疫中心', temp: '', remark: '' };
  showQuality.value = true;
}

async function submitQuality() {
  error.value = '';
  busy.value = true;
  try {
    await api.act(`/api/products/${qualityTarget.value}/quality`, { data: { ...qualityForm.value } });
    showQuality.value = false;
    message.value = '质检报告已上链存证';
    await load();
  } catch (e) { error.value = e.message; } finally { busy.value = false; }
}

function badge(status) { return statusBadge(status); }
</script>

<template>
  <div>
    <div class="page-head">
      <div><h2>供应商工作台</h2><p>登记跨境商品基础信息，上传质检报告，所有操作由供应商节点签名上链</p></div>
      <button class="btn ghost" @click="load">刷新列表</button>
    </div>

    <div v-if="error" class="alert error">{{ error }}</div>
    <div v-if="message" class="alert success">{{ message }}</div>

    <div class="grid grid-2" style="grid-template-columns: 400px 1fr; align-items: start;">
      <div class="card">
        <div class="card-head"><span class="card-title">新商品登记</span><span class="small muted">合约方法 registerProduct</span></div>
        <div class="card-body">
          <div class="field"><label>商品编号 *</label><input v-model="form.productId" /></div>
          <div class="field"><label>商品名称 *</label><input v-model="form.name" placeholder="例：新西兰冷冻三文鱼" /></div>
          <div class="form-grid-2">
            <div class="field"><label>HS 编码</label><input v-model="form.hsCode" placeholder="03031400" /></div>
            <div class="field"><label>批次号</label><input v-model="form.batchNo" /></div>
          </div>
          <div class="form-grid-2">
            <div class="field"><label>原产国/地区</label><input v-model="form.origin" /></div>
            <div class="field"><label>目的地</label><input v-model="form.destination" /></div>
          </div>
          <div class="form-grid-2">
            <div class="field"><label>数量</label><input v-model="form.quantity" /></div>
            <div class="field"><label>单位</label><input v-model="form.unit" /></div>
          </div>
          <div class="field"><label>生产商</label><input v-model="form.producer" /></div>
          <div class="field"><label>商品描述</label><textarea v-model="form.description" placeholder="储存条件、运输方式等" /></div>
          <div class="field">
            <label>隐私保护（链上仅存 SM4 密文）</label>
            <div class="btn-row" style="flex-wrap:wrap;gap:10px">
              <label v-for="o in privateOptions" :key="o.key" class="small" style="display:flex;align-items:center;gap:4px">
                <input type="checkbox" :value="o.key" v-model="privateFields" />{{ o.label }}
              </label>
            </div>
            <div class="small muted" style="margin-top:4px">仅联盟成员可解密查看，社会公众查询显示掩码</div>
          </div>
          <button class="btn primary" style="width:100%" :disabled="busy" @click="register">
            <span v-if="busy" class="spinner"></span> 提交登记上链
          </button>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><span class="card-title">我登记的商品</span><span class="small muted">共 {{ products.length }} 件</span></div>
        <table>
          <thead><tr><th>商品编号</th><th>名称</th><th>原产地</th><th>状态</th><th>存证数</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-for="p in products" :key="p.productId">
              <td class="mono">{{ p.productId }}</td>
              <td><b>{{ p.name }}</b></td>
              <td>{{ p.origin }}</td>
              <td><span class="badge" :class="badge(p.status)">{{ p.statusLabel }}</span></td>
              <td>{{ p.eventCount }}</td>
              <td>
                <div class="btn-row">
                  <button class="btn sm ghost" @click="router.push('/trace?product=' + p.productId)">溯源</button>
                  <button class="btn sm primary" @click="openQuality(p.productId)">质检</button>
                </div>
              </td>
            </tr>
            <tr v-if="!products.length"><td colspan="6" class="empty">暂无商品，请在左侧登记</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="showQuality" class="modal-mask" @click.self="showQuality = false">
      <div class="modal">
        <div class="modal-head">上传质检报告 <button class="close-x" @click="showQuality = false">×</button></div>
        <div class="modal-body">
          <p class="small muted">存证商品：{{ qualityTarget }}</p>
          <div class="form-grid-2">
            <div class="field"><label>报告编号</label><input v-model="qualityForm.reportNo" /></div>
            <div class="field"><label>检测结果</label><select v-model="qualityForm.result"><option>合格</option><option>不合格</option></select></div>
          </div>
          <div class="form-grid-2">
            <div class="field"><label>检测机构</label><input v-model="qualityForm.lab" /></div>
            <div class="field"><label>冷链温度</label><input v-model="qualityForm.temp" placeholder="-18℃" /></div>
          </div>
          <div class="field"><label>备注</label><textarea v-model="qualityForm.remark" /></div>
          <div class="alert info small">系统会对报告内容计算 SHA-256 摘要并写入链上存证，后续可校验单据是否被篡改。</div>
        </div>
        <div class="modal-foot">
          <button class="btn ghost" @click="showQuality = false">取消</button>
          <button class="btn primary" :disabled="busy" @click="submitQuality">提交存证</button>
        </div>
      </div>
    </div>
  </div>
</template>
