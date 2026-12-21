<script setup>
import { ref, onMounted } from 'vue';
import { api } from '../api';

const products = ref([]);
const form = ref({
  productId: '',
  category: '跨境贸易合同',
  summary: '智利车厘子冷链进口',
  price: '128000',
  contractNo: 'CT-2026-1201',
  tradeTerms: 'CIF 海口',
});
const depositResult = ref(null);
const depositing = ref(false);
const error = ref('');
const items = ref([]);
const verifyTarget = ref(null);
const verifyResult = ref(null);
const verifying = ref(false);

async function load() {
  error.value = '';
  try {
    const [p, e] = await Promise.all([api.products(), api.evidenceList()]);
    products.value = Array.isArray(p) ? p : (p.products || []);
    items.value = e.items || [];
    if (!form.value.productId && products.value.length) form.value.productId = products.value[0].productId;
  } catch (e) { error.value = e.message; }
}
onMounted(load);

async function deposit() {
  depositing.value = true; error.value = ''; depositResult.value = null;
  try {
    const sensitive = {
      price: form.value.price,
      contractNo: form.value.contractNo,
      tradeTerms: form.value.tradeTerms,
    };
    const r = await api.evidenceDeposit({
      productId: form.value.productId,
      category: form.value.category,
      sensitive,
      summary: { desc: form.value.summary },
    });
    depositResult.value = r;
    await load();
  } catch (e) { error.value = e.message; } finally { depositing.value = false; }
}

async function verify(offchainId, tamper) {
  verifyTarget.value = offchainId;
  verifying.value = true; verifyResult.value = null; error.value = '';
  try {
    verifyResult.value = await api.evidenceVerify(tamper ? { offchainId, tamper: { price: '1' } } : { offchainId });
  } catch (e) { error.value = e.message; } finally { verifying.value = false; }
}
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h2>敏感单据链下存证</h2>
        <p>价格、合同号、贸易条款等商业机密仅存链下，链上只留 SM3 哈希与非敏感摘要</p>
      </div>
    </div>

    <div class="alert info small" style="margin-bottom:16px">
      <b>隐私分级设计：</b>链上存证要证明"数据没被改"，但不该把商业机密摊在全网可见的账本上。
      本模块把敏感字段存放在链下库，链上事件只写 <span class="mono offchainId">offchainId + dataHash + 摘要</span>。
      校验时用链下原文重算 SM3 与链上哈希比对——既保证不可篡改，又保护商业机密。
    </div>

    <div v-if="error" class="alert error">{{ error }}</div>

    <div class="grid grid-2" style="grid-template-columns: 1fr 1fr; align-items:start">
      <div class="card">
        <div class="card-head"><span class="card-title">提交敏感单据存证</span></div>
        <div class="card-body">
          <div class="field">
            <label>关联商品</label>
            <select v-model="form.productId">
              <option v-for="p in products" :key="p.productId" :value="p.productId">{{ p.productId }} · {{ p.name }}</option>
            </select>
          </div>
          <div class="field">
            <label>单据类别</label>
            <input v-model="form.category" />
          </div>
          <div class="field">
            <label>非敏感摘要（可上链展示）</label>
            <input v-model="form.summary" />
          </div>
          <div class="field">
            <label>成交价格（敏感，仅存链下）</label>
            <input v-model="form.price" />
          </div>
          <div class="field">
            <label>合同编号（敏感，仅存链下）</label>
            <input v-model="form.contractNo" />
          </div>
          <div class="field">
            <label>贸易条款（敏感，仅存链下）</label>
            <input v-model="form.tradeTerms" />
          </div>
          <button class="btn primary" style="width:100%" :disabled="depositing || !form.productId" @click="deposit">
            <span v-if="depositing" class="spinner"></span>链下存证并上链哈希
          </button>
          <div v-if="depositResult" class="alert success small" style="margin-top:14px;line-height:1.9">
            <b>存证成功</b><br />
            凭证号：<span class="mono">{{ depositResult.offchainId }}</span><br />
            SM3 哈希：<span class="mono">{{ depositResult.dataHash }}</span><br />
            上链区块：#{{ depositResult.blockIndex }}
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><span class="card-title">链下凭证列表</span><span class="small muted">敏感原文不展示</span></div>
        <div class="card-body">
          <div v-if="!items.length" class="empty">暂无链下存证凭证</div>
          <div v-for="it in items" :key="it.offchainId" class="credential">
            <div class="cred-head">
              <b class="mono small">{{ it.offchainId }}</b>
              <span class="badge teal">{{ it.category }}</span>
            </div>
            <div class="small muted">{{ it.productId }} · {{ it.depositedAt && it.depositedAt.slice(0,19).replace('T',' ') }}</div>
            <div class="small muted mono" style="word-break:break-all">hash: {{ it.dataHash.slice(0,24) }}…</div>
            <div class="cred-actions">
              <button class="btn sm ghost" :disabled="verifying" @click="verify(it.offchainId, false)">校验原文</button>
              <button class="btn sm ghost" :disabled="verifying" @click="verify(it.offchainId, true)">模拟篡改</button>
            </div>
            <div v-if="verifyTarget === it.offchainId && verifyResult" class="alert" :class="verifyResult.verified ? 'success' : 'error'" style="margin-top:10px">
              <b>{{ verifyResult.verified ? '校验通过：链下原文与链上哈希一致' : '校验失败：原文与链上哈希不符' }}</b>
              <div class="small" style="margin-top:6px">{{ verifyResult.reason }}</div>
              <div class="mono small" style="margin-top:4px;word-break:break-all">链上　{{ verifyResult.chainHash }}</div>
              <div class="mono small" style="word-break:break-all">重算　{{ verifyResult.computedHash }}</div>
              <div v-if="verifyResult.sensitive" class="small" style="margin-top:6px">原文：{{ verifyResult.sensitive }}</div>
              <div v-else class="small" style="margin-top:6px">{{ verifyResult.note || '当前角色仅可校验哈希一致性，原文不对社会公众展示' }}</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.field { margin-bottom: 12px; }
.field label { display:block; margin-bottom:5px; font-size:12px; color:var(--muted-foreground); }
.field input, .field select { width:100%; padding:9px 11px; border:1px solid var(--border); border-radius:8px; background:var(--background); color:var(--foreground); outline:none; }
.field input:focus, .field select:focus { border-color:var(--primary); }
.credential { padding:12px 0; border-bottom:1px solid var(--border); }
.credential:last-child { border-bottom:none; }
.cred-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:5px; }
.cred-actions { display:flex; gap:8px; margin-top:10px; }
</style>
