/**
 * 从后端路由源码生成 OpenAPI 3.0 描述（wendang/03 的机器可读版本）
 *
 * 运行：node backend/scripts/gen-openapi.js
 * 产物：wendang/openapi.json
 *
 * 数据来源：backend/src/app.js 的 app.use 挂载表 + 各 routes/*.js 的 router.<method>('<path>') 定义，
 * 鉴权中间件直接从同一行提取（requireAuth / requireRole(...角色...)），避免文档与代码漂移。
 * 摘要/说明由下方 META 补充；未覆盖的接口用 method + path 生成默认摘要。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const APP = path.join(ROOT, 'backend', 'src', 'app.js');
const OUT = path.join(ROOT, 'wendang', 'openapi.json');

const META = {
  'POST /api/auth/login': { tag: '认证', summary: '账号登录', description: '用户名 + 口令登录，返回 Bearer 令牌与角色信息' },
  'GET /api/health': { tag: '系统', summary: '后端健康检查', description: '公开只读' },
  'GET /api/nodes': { tag: '链', summary: '7 个联盟节点状态', description: '在线状态、区块高度、mempool 大小；TLS 模式下 URL 显示 https' },
  'GET /api/chain/blocks': { tag: '链', summary: '区块链账本分页', description: 'limit/offset 从最新区块往回分页' },
  'GET /api/products': { tag: '业务', summary: '商品档案列表' },
  'POST /api/products/register': { tag: '业务', summary: '商品批次建档', description: '仅 supplier；编号与名称有格式与长度校验' },
  'POST /api/products/{id}/quality': { tag: '业务', summary: '流转事件上链', description: '按合约状态机校验前置状态' },
  'GET /api/trace/{id}': { tag: '溯源', summary: '商品溯源查询', description: '公开只读，返回完整事件链与区块锚点' },
  'GET /api/qrcode/scan/{productId}': { tag: '扫码风控', summary: '扫码上报', description: '公开入口（等价消费者扫码打点），记录 IP/UA/地域并返回风险判定；地域可用 X-Scan-Region 或 region 参数可信注入' },
  'GET /api/qrcode/risk/overview': { tag: '扫码风控', summary: '风险看板聚合', description: '等级分布、24 小时趋势、规则命中、Top 商品' },
  'GET /api/qrcode/risk/alerts': { tag: '扫码风控', summary: '风险预警列表' },
  'POST /api/qrcode/risk/reset': { tag: '扫码风控', summary: '复位风控演示数据', description: '仅 regulator' },
  'GET /api/iot/devices': { tag: 'IoT', summary: '设备清单', description: '附带每台设备的 CA 证书信任状态' },
  'GET /api/iot/device-certs': { tag: 'IoT', summary: '设备 CA 证书信任台账', description: '签发者、chainId、吊销列表、各设备证书校验结论' },
  'POST /api/iot/collect': { tag: 'IoT', summary: '可信采集上链', description: '设备 CA 证书校验 + SM2 签名 + 链上公钥验签；仅 warehouse/logistics/regulator' },
  'GET /api/governance/policy': { tag: '治理', summary: '当前治理策略', description: 'bft / leader / majority / supermajority 及其批准门槛' },
  'POST /api/governance/policy': { tag: '治理', summary: '切换治理策略', description: '仅 regulator；链端 BFT quorum 固定，策略只作更严格的前置约束' },
  'GET /api/governance/members': { tag: '治理', summary: '成员邀请与当前联盟成员' },
  'POST /api/governance/members/invite': { tag: '治理', summary: '发起成员邀请', description: '仅 regulator；演示级治理台账，不自动改写共识成员集' },
  'POST /api/governance/members/{id}/confirm': { tag: '治理', summary: '确认成员邀请', description: '仅 regulator；达到策略门槛后标记 approved' },
  'GET /api/observability/metrics': { tag: '可观测性', summary: 'Prometheus 文本指标' },
};

const TAG_DESC = {
  认证: '登录与令牌', 系统: '健康检查', 链: '链上账本与节点', 业务: '商品与流转事件',
  溯源: '一物一码与溯源', 扫码风控: '扫码风险预警后台', IoT: 'IoT 可信采集',
  治理: '联盟治理多签与成员管理', 存证: '链下敏感存证', 结算: '条件触发自动结算',
  可观测性: '链浏览器与指标', 扩展: 'CA / 合约生命周期 / 预言机 / 历史状态树',
};

function fileTag(file) {
  if (/auth/.test(file)) return '认证';
  if (/qrcode/.test(file)) return '扫码风控';
  if (/iot/.test(file)) return 'IoT';
  if (/governance/.test(file)) return '治理';
  if (/evidence/.test(file)) return '存证';
  if (/settlement/.test(file)) return '结算';
  if (/observability/.test(file)) return '可观测性';
  if (/query/.test(file)) return '扩展';
  if (/business/.test(file)) return '业务';
  return '系统';
}

const appSrc = fs.readFileSync(APP, 'utf8');
const mounts = [...appSrc.matchAll(/app\.use\('([^']+)',\s*require\('\.\/routes\/([^']+)'\)\)/g)]
  .map(m => ({ prefix: m[1], file: m[2].endsWith('.js') ? m[2] : `${m[2]}.js` }));
if (!mounts.length) throw new Error('未能从 app.js 解析出路由挂载表');

const paths = {};
let opCount = 0, secured = 0;
for (const { prefix, file } of mounts) {
  const src = fs.readFileSync(path.join(ROOT, 'backend', 'src', 'routes', file), 'utf8');
  for (const line of src.split(/\r?\n/)) {
    const m = line.match(/router\.(get|post|put|delete)\(\s*'([^']+)'/);
    if (!m) continue;
    const verb = m[1];
    const raw = prefix.replace(/\/$/, '') + '/' + m[2].replace(/^\//, '');
    const full = raw.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const key = `${verb.toUpperCase()} ${full}`;
    const meta = META[key] || {};
    const tag = meta.tag || fileTag(file);
    const roleMatch = line.match(/requireRole\(([^)]*)\)/);
    const roles = roleMatch ? [...roleMatch[1].matchAll(/'([^']+)'/g)].map(x => x[1]) : [];
    const needsAuth = /requireAuth|requireRole/.test(line);
    if (needsAuth) secured++;

    const parameters = [...full.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(x => ({
      name: x[1], in: 'path', required: true,
      schema: { type: 'string' },
      description: `路径参数 ${x[1]}`,
    }));
    // 常见查询参数（按接口路径精确补充）
    if (/\/chain\/blocks$/.test(full)) {
      parameters.push({ name: 'limit', in: 'query', schema: { type: 'integer', default: 30, minimum: 1, maximum: 500 } });
      parameters.push({ name: 'offset', in: 'query', schema: { type: 'integer', default: 0, minimum: 0 } });
    }
    if (/\/risk\/alerts$/.test(full)) parameters.push({ name: 'limit', in: 'query', schema: { type: 'integer', default: 50 } });
    if (/\/state$/.test(full)) parameters.push({ name: 'height', in: 'query', schema: { type: 'integer' } });
    if (/\/qrcode\/scan\//.test(full)) parameters.push({ name: 'region', in: 'query', schema: { type: 'string' }, description: '可信注入的扫码地域（演示异地规则）' });

    const operation = {
      tags: [tag],
      summary: meta.summary || `${verb.toUpperCase()} ${full}`,
      description: [meta.description, roles.length ? `需要角色：${roles.join(' / ')}` : (needsAuth ? '需登录令牌' : '公开接口')].filter(Boolean).join('；'),
      operationId: (verb + '_' + full.replace(/[^A-Za-z0-9]+/g, '_')).replace(/^_+|_+$/g, ''),
      parameters,
      responses: {
        '200': { description: '成功（JSON）' },
        '400': { description: '入参或业务状态校验失败' },
        ...(needsAuth ? { '401': { description: '未登录或令牌失效' }, '403': { description: '角色越权' } } : {}),
      },
      ...(needsAuth ? { security: [{ bearerAuth: [] }] } : {}),
    };
    if (verb === 'post' || verb === 'put') {
      operation.requestBody = {
        required: true,
        content: { 'application/json': { schema: { type: 'object', additionalProperties: true }, description: '业务入参，详见 wendang/03-接口文档.md' } },
      };
    }
    paths[full] = paths[full] || {};
    paths[full][verb] = operation;
    opCount++;
  }
}

const tags = [...new Set(Object.values(paths).flatMap(p => Object.values(p).flatMap(o => o.tags)))]
  .map(name => ({ name, description: TAG_DESC[name] || '' }));

const doc = {
  openapi: '3.0.3',
  info: {
    title: '自贸港跨境商品溯源与存证系统 API',
    version: '1.0.0',
    description: '由 backend/scripts/gen-openapi.js 从路由源码生成；与 wendang/03-接口文档.md 对应。基址 http://127.0.0.1:3000/api，登录后在请求头携带 Authorization: Bearer <token>。',
  },
  servers: [{ url: 'http://127.0.0.1:3000', description: '本地运行后端' }],
  tags,
  paths,
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http', scheme: 'bearer',
        description: 'POST /api/auth/login 返回的令牌（自研 HMAC-SM3 签名令牌，8 小时有效）；匿名访问受保护接口返回 401，角色不符返回 403',
      },
    },
  },
};

fs.writeFileSync(OUT, JSON.stringify(doc, null, 2), 'utf8');
console.log(`OpenAPI 已生成：${OUT}`);
console.log(`  挂载路由文件 ${mounts.length} 个；路径 ${Object.keys(paths).length} 条；操作 ${opCount} 个；需鉴权 ${secured} 个`);
