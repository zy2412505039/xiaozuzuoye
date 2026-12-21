/**
 * 轻量中英双语（零依赖）：
 * - 字典按 key 扁平存放，t(key, params) 支持 {name} 占位符；
 * - 语言存 localStorage（ftz_locale），切换后依赖它的 computed / 模板会自动刷新；
 * - 当前覆盖：登录页、侧边导航、顶栏、页面标题与溯源页主界面；其余业务页保留中文原文。
 */
import { reactive } from 'vue';

const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('ftz_locale') : null;
export const i18n = reactive({ locale: saved === 'en' ? 'en' : 'zh' });

const dict = {
  zh: {
    'app.name': '自贸港跨境商品溯源与存证系统',

    'nav.group.overview': '概览',
    'nav.group.business': '业务工作台',
    'nav.group.chain': '溯源与链上数据',
    'nav.dashboard': '系统总览',
    'nav.supplier': '供应商工作台',
    'nav.exporter': '出口商工作台',
    'nav.warehouse': '仓储工作台',
    'nav.logistics': '物流工作台',
    'nav.customs': '海关工作台',
    'nav.buyer': '买家工作台',
    'nav.regulator': '监管中心',
    'nav.trace': '溯源查询与存证校验',
    'nav.qrcode': '一物一码溯源码',
    'nav.evidence': '敏感单据链下存证',
    'nav.iot': 'IoT 可信采集监控',
    'nav.settlement': '条件触发自动结算',
    'nav.chain': '区块链浏览器',
    'nav.governance': '治理多签与投票',

    'shell.online': '联盟链在线 · 高度 {h}',
    'shell.offline': '联盟链离线',
    'shell.logout': '退出',
    'shell.foot1': '底层：自研联盟链 · PBFT 三阶段共识',
    'shell.foot2': '7 业务节点 · SM2 / SM3 / SM4 / Merkle 证明',
    'shell.lang': 'EN',

    'page.dashboard': '系统总览',
    'page.supplier': '供应商工作台',
    'page.exporter': '出口商工作台',
    'page.warehouse': '仓储工作台',
    'page.logistics': '物流工作台',
    'page.customs': '海关工作台',
    'page.buyer': '买家工作台',
    'page.regulator': '监管中心',
    'page.trace': '溯源查询与存证校验',
    'page.qrcode': '一物一码溯源码',
    'page.evidence': '敏感单据链下存证',
    'page.iot': 'IoT 可信采集监控',
    'page.settlement': '条件触发自动结算',
    'page.chain': '区块链浏览器',
    'page.governance': '联盟治理 · 多签提案与投票',

    'login.title1': '自贸港跨境商品',
    'login.title2': '溯源与存证系统',
    'login.desc': '以自研联盟链为底层，连接供应商、物流承运商、海关与监管机构。商品全生命周期的每一次交接、检测与通关都以不可篡改的交易上链存证，实现来源可查、去向可追、责任可究。',
    'login.tag1': '7 节点 PBFT 共识',
    'login.tag2': '国密 SM2 / SM3 / SM4',
    'login.tag3': 'Merkle 存证校验',
    'login.tag4': '状态机约束',
    'login.tag5': 'CA 多签治理',
    'login.h2': '登录工作台',
    'login.hint': '选择业务身份快速登录，演示密码统一为 123456',
    'login.account': '账号',
    'login.password': '密码',
    'login.enter': '进入系统',
    'login.entering': '登录中…',

    'role.supplier': '供应商',
    'role.exporter': '出口商',
    'role.warehouse': '仓储方',
    'role.logistics': '物流承运商',
    'role.customs': '海关',
    'role.buyer': '买家',
    'role.regulator': '监管机构',
    'roleDesc.supplier': '商品登记 / 质检',
    'roleDesc.exporter': '出口备货 / 清单',
    'roleDesc.warehouse': '入库 / 环境 / 出库',
    'roleDesc.logistics': '揽收 / 干线 / 保税转运',
    'roleDesc.customs': '申报 / 查验 / 放行',
    'roleDesc.buyer': '到货验收 / 结算',
    'roleDesc.regulator': '审计 / 全链监督',

    'trace.h2': '溯源查询与存证校验',
    'trace.p': '输入商品编号，查看全生命周期链上记录，并校验原始单据是否被篡改',
    'trace.searchPh': '输入商品编号，如 FTZ-2026-0001',
    'trace.search': '查询溯源',
    'trace.export': '导出存证报告 (PDF)',
    'trace.exporting': '生成报告…',
    'trace.stat.title': '流程耗时与上链节奏',
    'trace.stat.sub': '共 {n} 步 · 相邻事件的上链时间间隔',
    'trace.stat.total': '全流程耗时',
    'trace.stat.avg': '平均上链间隔',
    'trace.stat.slowest': '最慢环节',
    'trace.stat.range': '事件区块区间',
    'trace.timeline': '全流程溯源时间轴',
    'trace.timelineSub': '按发生顺序',
    'trace.verify': '原始单据存证校验',
    'trace.proofBtn': '存在性证明',
    'trace.verifyBtn': '校验存证',
  },
  en: {
    'app.name': 'Free Trade Port Cross-Border Traceability & Evidence System',

    'nav.group.overview': 'Overview',
    'nav.group.business': 'Business Workspaces',
    'nav.group.chain': 'Traceability & On-Chain Data',
    'nav.dashboard': 'Dashboard',
    'nav.supplier': 'Supplier Workspace',
    'nav.exporter': 'Exporter Workspace',
    'nav.warehouse': 'Warehouse Workspace',
    'nav.logistics': 'Logistics Workspace',
    'nav.customs': 'Customs Workspace',
    'nav.buyer': 'Buyer Workspace',
    'nav.regulator': 'Regulator Center',
    'nav.trace': 'Trace & Evidence Verification',
    'nav.qrcode': 'One-Item-One-Code QR',
    'nav.evidence': 'Off-Chain Sensitive Documents',
    'nav.iot': 'IoT Trusted Collection',
    'nav.settlement': 'Auto Settlement',
    'nav.chain': 'Blockchain Explorer',
    'nav.governance': 'Governance & Multi-Sig Voting',

    'shell.online': 'Chain online · height {h}',
    'shell.offline': 'Chain offline',
    'shell.logout': 'Sign out',
    'shell.foot1': 'Self-built consortium chain · PBFT 3-phase consensus',
    'shell.foot2': '7 business nodes · SM2 / SM3 / SM4 / Merkle proofs',
    'shell.lang': '中文',

    'page.dashboard': 'Dashboard',
    'page.supplier': 'Supplier Workspace',
    'page.exporter': 'Exporter Workspace',
    'page.warehouse': 'Warehouse Workspace',
    'page.logistics': 'Logistics Workspace',
    'page.customs': 'Customs Workspace',
    'page.buyer': 'Buyer Workspace',
    'page.regulator': 'Regulator Center',
    'page.trace': 'Trace & Evidence Verification',
    'page.qrcode': 'One-Item-One-Code QR',
    'page.evidence': 'Off-Chain Sensitive Documents',
    'page.iot': 'IoT Trusted Collection',
    'page.settlement': 'Auto Settlement',
    'page.chain': 'Blockchain Explorer',
    'page.governance': 'Consortium Governance · Multi-Sig Proposals',

    'login.title1': 'Cross-Border Commodity',
    'login.title2': 'Traceability & Evidence System',
    'login.desc': 'Built on a self-developed consortium chain connecting suppliers, logistics, customs and regulators. Every handover, inspection and clearance across the product lifecycle is anchored on-chain as immutable transactions — traceable origin, accountable destination.',
    'login.tag1': '7-node PBFT consensus',
    'login.tag2': 'SM2 / SM3 / SM4',
    'login.tag3': 'Merkle evidence proofs',
    'login.tag4': 'State-machine rules',
    'login.tag5': 'CA multi-sig governance',
    'login.h2': 'Sign in to Workspace',
    'login.hint': 'Pick a business role to sign in quickly — demo password is 123456',
    'login.account': 'Account',
    'login.password': 'Password',
    'login.enter': 'Enter System',
    'login.entering': 'Signing in…',

    'role.supplier': 'Supplier',
    'role.exporter': 'Exporter',
    'role.warehouse': 'Warehouse',
    'role.logistics': 'Logistics',
    'role.customs': 'Customs',
    'role.buyer': 'Buyer',
    'role.regulator': 'Regulator',
    'roleDesc.supplier': 'Registration / QC',
    'roleDesc.exporter': 'Export prep / Manifest',
    'roleDesc.warehouse': 'Inbound / Storage / Outbound',
    'roleDesc.logistics': 'Pickup / Trunk / Bonded transit',
    'roleDesc.customs': 'Declaration / Inspection / Release',
    'roleDesc.buyer': 'Acceptance / Settlement',
    'roleDesc.regulator': 'Audit / Full-chain supervision',

    'trace.h2': 'Trace & Evidence Verification',
    'trace.p': 'Enter a product ID to inspect its full lifecycle on-chain and verify original documents',
    'trace.searchPh': 'Product ID, e.g. FTZ-2026-0001',
    'trace.search': 'Trace',
    'trace.export': 'Export Evidence Report (PDF)',
    'trace.exporting': 'Building report…',
    'trace.stat.title': 'Step Duration & On-Chain Cadence',
    'trace.stat.sub': '{n} steps · interval between consecutive events',
    'trace.stat.total': 'Total duration',
    'trace.stat.avg': 'Avg. interval',
    'trace.stat.slowest': 'Slowest step',
    'trace.stat.range': 'Block range',
    'trace.timeline': 'Full Lifecycle Timeline',
    'trace.timelineSub': 'In chronological order',
    'trace.verify': 'Original Document Verification',
    'trace.proofBtn': 'Existence proof',
    'trace.verifyBtn': 'Verify',
  },
};

export function t(key, params) {
  const table = dict[i18n.locale] || dict.zh;
  let text = table[key] !== undefined ? table[key] : (dict.zh[key] !== undefined ? dict.zh[key] : key);
  if (params) {
    for (const k of Object.keys(params)) text = text.replace(new RegExp('\\{' + k + '\\}', 'g'), params[k]);
  }
  return text;
}

export function setLocale(locale) {
  i18n.locale = locale === 'en' ? 'en' : 'zh';
  try { localStorage.setItem('ftz_locale', i18n.locale); } catch (e) { /* 忽略隐私模式写入失败 */ }
}

export function toggleLocale() {
  setLocale(i18n.locale === 'zh' ? 'en' : 'zh');
}
