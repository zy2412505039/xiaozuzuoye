/**
 * 独立 API SDK（与 Vue 框架无关，零外部依赖）
 *
 * 从 frontend/src/api/index.js 抽出的可复用层：任何浏览器页面、Node 脚本或第三方客户端
 * 都可以 `createApi({ baseUrl, getToken, onUnauthorized })` 获得同一套接口方法。
 * index.js 仅负责注入登录态与 401 跳转，保持原有导出 `api` 不变。
 *
 * 用法（Node / 浏览器）：
 *   const { createApi } = require('./sdk.js');  // 浏览器用 import
 *   const api = createApi({ baseUrl: 'http://127.0.0.1:3000', getToken: () => token });
 *   const stats = await api.stats();
 */
const DEFAULT_BASE = '';

function createApi(options = {}) {
  const baseUrl = String(options.baseUrl || DEFAULT_BASE).replace(/\/$/, '');
  const getToken = options.getToken || (() => null);
  const onUnauthorized = options.onUnauthorized || (() => {});

  async function request(path, { method = 'GET', body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetch(baseUrl + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch (e) {
      throw new Error('无法连接后端服务，请确认后端已启动');
    }
    let data;
    try { data = await res.json(); } catch (e) { throw new Error('服务返回异常'); }
    if (res.status === 401 && token) {
      onUnauthorized();
      throw new Error('登录已过期，请重新登录');
    }
    if (!res.ok || data.error) throw new Error(data.error || `请求失败 (${res.status})`);
    return data;
  }

  return {
    // 认证与基础查询
    login: (username, password) => request('/api/auth/login', { method: 'POST', body: { username, password } }),
    products: () => request('/api/products'),
    stats: () => request('/api/stats'),
    nodes: () => request('/api/nodes'),
    view: () => request('/api/view'),
    blocks: (limit = 30) => request(`/api/chain/blocks?limit=${limit}`),
    trace: (id) => request(`/api/trace/${encodeURIComponent(id)}`),
    verify: (productId, eventSeq, data) => request('/api/trace/verify', { method: 'POST', body: { productId, eventSeq, data } }),
    proof: (txHash) => request(`/api/proof/${encodeURIComponent(txHash)}`),
    // 一物一码与扫码风控
    qrcode: (productId) => request(`/api/qrcode/${encodeURIComponent(productId)}`),
    qrcodes: () => request('/api/qrcodes'),
    qrcodeScan: (productId, region) => request(`/api/qrcode/scan/${encodeURIComponent(productId)}${region ? `?region=${encodeURIComponent(region)}` : ''}`),
    qrRiskOverview: () => request('/api/qrcode/risk/overview'),
    qrRiskAlerts: (limit = 50) => request(`/api/qrcode/risk/alerts?limit=${limit}`),
    qrRiskReset: () => request('/api/qrcode/risk/reset', { method: 'POST' }),
    // 链下存证
    evidenceDeposit: (data) => request('/api/evidence/deposit', { method: 'POST', body: data }),
    evidenceVerify: (data) => request('/api/evidence/verify', { method: 'POST', body: data }),
    evidenceList: () => request('/api/evidence/list'),
    // IoT 可信采集 + 条件触发自动结算
    iotDevices: () => request('/api/iot/devices'),
    iotDeviceCerts: () => request('/api/iot/device-certs'),
    iotCollect: (data) => request('/api/iot/collect', { method: 'POST', body: data }),
    iotVerify: (data) => request('/api/iot/verify', { method: 'POST', body: data }),
    settlementCheck: (productId) => request(`/api/settlement/check/${encodeURIComponent(productId)}`),
    settlementAuto: (data) => request('/api/settlement/auto', { method: 'POST', body: data }),
    // 升级能力：CA / 合约生命周期 / 预言机 / 历史状态树
    extensions: () => request('/api/extensions'),
    ca: () => request('/api/ca'),
    oracle: () => request('/api/oracle'),
    contracts: () => request('/api/contracts'),
    stateAt: (height) => request(height === undefined || height === null || height === '' ? '/api/state' : `/api/state?height=${encodeURIComponent(height)}`),
    stateProof: (height) => request(`/api/state/proof?height=${encodeURIComponent(height)}`),
    stateTimeline: () => request('/api/state/timeline'),
    // 联盟治理多签 + 策略与成员邀请
    governanceList: () => request('/api/governance/proposals'),
    governancePropose: (data) => request('/api/governance/proposals', { method: 'POST', body: data }),
    governanceSign: (id, signerId) => request(`/api/governance/proposals/${encodeURIComponent(id)}/sign`, { method: 'POST', body: { signerId } }),
    governanceSignAll: (id) => request(`/api/governance/proposals/${encodeURIComponent(id)}/sign-all`, { method: 'POST' }),
    governanceExecute: (id) => request(`/api/governance/proposals/${encodeURIComponent(id)}/execute`, { method: 'POST' }),
    governancePolicy: () => request('/api/governance/policy'),
    governanceSetPolicy: (mode) => request('/api/governance/policy', { method: 'POST', body: { mode } }),
    governanceMembers: () => request('/api/governance/members'),
    governanceInvite: (data) => request('/api/governance/members/invite', { method: 'POST', body: data }),
    governanceConfirmInvite: (id, voter) => request(`/api/governance/members/${encodeURIComponent(id)}/confirm`, { method: 'POST', body: { voter } }),
    governance: (data) => request('/api/governance/submit', { method: 'POST', body: data }),
    oracleSubmit: (data) => request('/api/oracle/submit', { method: 'POST', body: data }),
    contractCall: (data) => request('/api/contract/call', { method: 'POST', body: data }),
    // 可观测性
    overview: () => request('/api/observability/overview'),
    consistency: () => request('/api/observability/consistency'),
    metricsText: async () => {
      const res = await fetch(baseUrl + '/api/observability/metrics');
      if (!res.ok) throw new Error('指标采集失败');
      return res.text();
    },
    storage: () => request('/api/storage'),
    act: (path, data) => request(path, { method: 'POST', body: data }),
  };
}

export { createApi };
export default { createApi };
