import { createRouter, createWebHashHistory } from 'vue-router';
import { auth } from '../store/auth';

const routes = [
  { path: '/login', name: 'login', component: () => import('../views/Login.vue'), meta: { public: true } },
  { path: '/', name: 'dashboard', component: () => import('../views/Dashboard.vue'), meta: { title: '系统总览' } },
  { path: '/supplier', name: 'supplier', component: () => import('../views/Supplier.vue'), meta: { title: '供应商工作台', roles: ['supplier'] } },
  { path: '/exporter', name: 'exporter', component: () => import('../views/Exporter.vue'), meta: { title: '出口商工作台', roles: ['exporter'] } },
  { path: '/warehouse', name: 'warehouse', component: () => import('../views/Warehouse.vue'), meta: { title: '仓储工作台', roles: ['warehouse'] } },
  { path: '/logistics', name: 'logistics', component: () => import('../views/Logistics.vue'), meta: { title: '物流工作台', roles: ['logistics'] } },
  { path: '/customs', name: 'customs', component: () => import('../views/Customs.vue'), meta: { title: '海关工作台', roles: ['customs'] } },
  { path: '/buyer', name: 'buyer', component: () => import('../views/Buyer.vue'), meta: { title: '买家工作台', roles: ['buyer'] } },
  { path: '/regulator', name: 'regulator', component: () => import('../views/Regulator.vue'), meta: { title: '监管中心', roles: ['regulator'] } },
  { path: '/trace', name: 'trace', component: () => import('../views/Trace.vue'), meta: { title: '溯源查询与存证校验', public: true } },
  { path: '/qrcode', name: 'qrcode', component: () => import('../views/Qrcode.vue'), meta: { title: '一物一码溯源码' } },
  { path: '/evidence', name: 'evidence', component: () => import('../views/Evidence.vue'), meta: { title: '敏感单据链下存证' } },
  { path: '/iot', name: 'iot', component: () => import('../views/Iot.vue'), meta: { title: 'IoT 可信采集监控' } },
  { path: '/settlement', name: 'settlement', component: () => import('../views/Settlement.vue'), meta: { title: '条件触发自动结算' } },
  { path: '/chain', name: 'chain', component: () => import('../views/Chain.vue'), meta: { title: '区块链浏览器' } },
  { path: '/governance', name: 'governance', component: () => import('../views/Governance.vue'), meta: { title: '联盟治理 · 多签提案与投票', roles: ['regulator'] } },
];

const router = createRouter({
  history: createWebHashHistory(),
  routes,
});

router.beforeEach((to, from, next) => {
  if (!auth.isLogin.value && !to.meta.public) return next('/login');
  if (auth.isLogin.value && to.name === 'login') return next('/');
  if (to.meta.roles && !to.meta.roles.includes(auth.role.value)) return next('/');
  next();
});

export default router;
