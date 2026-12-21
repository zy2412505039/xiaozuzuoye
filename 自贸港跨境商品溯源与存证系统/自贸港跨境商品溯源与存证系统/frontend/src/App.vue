<script setup>
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { auth } from './store/auth';
import { api } from './api';
import { t, i18n, toggleLocale } from './i18n';

const route = useRoute();
const router = useRouter();
const online = ref(false);
const height = ref(0);

const navGroups = computed(() => {
  // 依赖 i18n.locale，切换语言时导航文案实时刷新
  // eslint-disable-next-line no-unused-expressions
  i18n.locale;
  const role = auth.role.value;
  const rolePath = {
    supplier: '/supplier', exporter: '/exporter', warehouse: '/warehouse', logistics: '/logistics',
    customs: '/customs', buyer: '/buyer', regulator: '/regulator',
  };
  const items = [
    { group: 'nav.group.overview', list: [{ path: '/', label: 'nav.dashboard' }] },
    {
      group: 'nav.group.business',
      list: rolePath[role] ? [{ path: rolePath[role], label: 'nav.' + role }] : [],
    },
    {
      group: 'nav.group.chain',
      list: [
        { path: '/trace', label: 'nav.trace' },
        { path: '/qrcode', label: 'nav.qrcode' },
        { path: '/evidence', label: 'nav.evidence' },
        { path: '/iot', label: 'nav.iot' },
        { path: '/settlement', label: 'nav.settlement' },
        { path: '/chain', label: 'nav.chain' },
        // 治理面板会动用联盟节点私钥多签并改动全局合约/CA 状态，仅对监管机构（治理召集方）开放
        ...(role === 'regulator' ? [{ path: '/governance', label: 'nav.governance' }] : []),
      ],
    },
  ];
  return items.filter(g => g.list.length);
});

const pageTitle = computed(() => {
  const key = 'page.' + (route.name || 'dashboard');
  const v = t(key);
  return v === key ? (route.meta.title || t('app.name')) : v;
});

async function refreshNetwork() {
  try {
    const r = await api.nodes();
    online.value = r.nodes.some(n => n.online);
    height.value = Math.max(0, ...r.nodes.map(n => n.height || 0));
  } catch (e) { online.value = false; }
}

onMounted(() => {
  if (auth.isLogin.value) refreshNetwork();
  setInterval(() => { if (auth.isLogin.value) refreshNetwork(); }, 10000);
});

function logout() {
  auth.logout();
  router.push('/login');
}
function certShort(serial) {
  return serial ? String(serial).slice(0, 10) + '…' : '未绑定';
}
</script>

<template>
  <div v-if="route.name === 'login'"><router-view /></div>
  <div v-else class="app-shell">
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-mark">
          <span class="brand-logo-wrap"><img class="brand-logo" src="/logo-icon.png" alt="跨境商品溯源联盟 logo" /></span>
          <div>
            <div class="brand-title">自贸港溯源存证</div>
            <div class="brand-sub">CROSS-BORDER TRACEABILITY</div>
          </div>
        </div>
      </div>
      <nav class="nav">
        <template v-for="g in navGroups" :key="g.group">
          <div class="nav-group">{{ t(g.group) }}</div>
          <div v-for="item in g.list" :key="item.path"
               class="nav-item" :class="{ active: route.path === item.path }"
               @click="router.push(item.path)">
            <span class="nav-dot"></span>{{ t(item.label) }}
          </div>
        </template>
      </nav>
      <div class="sidebar-foot">
        {{ t('shell.foot1') }}<br />
        {{ t('shell.foot2') }}
      </div>
    </aside>

    <div class="main">
      <header class="topbar">
        <h1>{{ pageTitle }}</h1>
        <div class="topbar-right">
          <div class="net-pill">
            <span class="net-dot" :class="{ off: !online }"></span>
            {{ online ? t('shell.online', { h: height }) : t('shell.offline') }}
          </div>
          <button class="link-btn lang-btn" @click="toggleLocale" :title="i18n.locale === 'zh' ? 'Switch to English' : '切换为中文'">{{ t('shell.lang') }}</button>
          <div class="user-chip" v-if="auth.state.user">
            <div class="avatar">{{ auth.state.user.name?.slice(0, 1) }}</div>
            <div>
              <div class="user-name">{{ auth.state.user.name }}</div>
              <div class="user-role">{{ t('role.' + auth.state.user.role) }}</div>
              <div class="small muted" v-if="auth.state.user.node" :title="`CA 证书序列号：${auth.state.user.node.certificateSerial || '未签发'}`">
                节点 {{ auth.state.user.node.id }} · 证书 {{ certShort(auth.state.user.node.certificateSerial) }}
              </div>
            </div>
            <button class="link-btn" @click="logout">{{ t('shell.logout') }}</button>
          </div>
        </div>
      </header>
      <main style="padding: 22px 26px; max-width: 1440px; width: 100%;">
        <router-view />
      </main>
    </div>
  </div>
</template>
