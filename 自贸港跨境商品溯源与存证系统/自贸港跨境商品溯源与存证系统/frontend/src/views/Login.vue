<script setup>
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { auth } from '../store/auth';
import { api } from '../api';
import { t, i18n, toggleLocale } from '../i18n';

const router = useRouter();
const username = ref('supplier');
const password = ref('123456');
const error = ref('');
const loading = ref(false);

const roles = [
  { id: 'supplier' },
  { id: 'exporter' },
  { id: 'warehouse' },
  { id: 'logistics' },
  { id: 'customs' },
  { id: 'buyer' },
  { id: 'regulator' },
];

function pick(id) { username.value = id; error.value = ''; }

async function login() {
  loading.value = true;
  error.value = '';
  try {
    const r = await api.login(username.value, password.value);
    auth.set(r.token, r.user);
    router.push('/');
  } catch (e) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="login-wrap">
    <section class="login-hero">
      <div class="hero-brand">
        <div class="hero-logo"><img src="/logo.png" alt="跨境商品溯源联盟 logo" /></div>
        <div>
          <div class="hero-tag">BLOCKCHAIN · TRACEABILITY · EVIDENCE</div>
          <h1>{{ t('login.title1') }}<br />{{ t('login.title2') }}</h1>
        </div>
      </div>
      <p>{{ t('login.desc') }}</p>
      <div class="hero-tags">
        <span class="hero-tag">{{ t('login.tag1') }}</span>
        <span class="hero-tag">{{ t('login.tag2') }}</span>
        <span class="hero-tag">{{ t('login.tag4') }}</span>
        <span class="hero-tag">{{ t('login.tag3') }}</span>
        <span class="hero-tag">{{ t('login.tag5') }}</span>
      </div>
    </section>

    <section class="login-panel">
      <div class="login-box">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <h2>{{ t('login.h2') }}</h2>
          <button class="link-btn" @click="toggleLocale">{{ t('shell.lang') }}</button>
        </div>
        <p class="muted small">{{ t('login.hint') }}</p>
        <div class="role-cards">
          <div v-for="r in roles" :key="r.id" class="role-card" :class="{ active: username === r.id }" @click="pick(r.id)">
            <b>{{ t('role.' + r.id) }}</b>
            <span>{{ t('roleDesc.' + r.id) }}</span>
          </div>
        </div>
        <div v-if="error" class="alert error">{{ error }}</div>
        <div class="field">
          <label>{{ t('login.account') }}</label>
          <input v-model="username" placeholder="supplier / exporter / warehouse / logistics / customs / buyer / regulator / public" @keyup.enter="login" />
        </div>
        <div class="field">
          <label>{{ t('login.password') }}</label>
          <input v-model="password" type="password" @keyup.enter="login" />
        </div>
        <button class="btn primary" style="width: 100%; padding: 11px;" :disabled="loading" @click="login">
          <span v-if="loading" class="spinner"></span>{{ loading ? t('login.entering') : t('login.enter') }}
        </button>
        <p class="small muted" style="margin-top: 18px; line-height: 1.8;">
          {{ i18n.locale === 'en' ? 'Public users may sign in as public / 123456 for trace queries and evidence verification only.' : '社会公众可使用 public / 123456 登录，仅能进行溯源查询与存证校验。' }}
        </p>
      </div>
    </section>
  </div>
</template>
