/**
 * 统一入参校验（零依赖，与项目「解压即运行」的约束一致）
 *
 * 设计目标：
 * - 所有写接口使用同一套 schema 描述与同一个错误结构，避免各路由手写 if 分散、遗漏；
 * - 只校验声明的字段，未声明的业务字段原样透传（如各环节的 data 自定义字段）；
 * - 校验通过后把 trim 后的值写回 req.body，业务层拿到的就是规范化输入。
 *
 * 错误响应：400 { ok:false, code:'VALIDATION_ERROR', error:'参数校验失败：...', field:'xxx' }
 */

function fail(res, field, message) {
  return res.status(400).json({
    ok: false,
    code: 'VALIDATION_ERROR',
    error: `参数校验失败：${message}`,
    field,
  });
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 业务载荷的默认规模上限：字段数、字段名长度、字符串长度、数组长度、嵌套深度 */
const PAYLOAD_LIMITS = {
  maxKeys: 40,
  maxKeyLength: 64,
  maxString: 4000,
  maxArray: 200,
  maxDepth: 4,
};

/**
 * 递归检查业务数据规模，防止超长字段 / 深层嵌套 / 巨量字段进入业务层与链上账本。
 * 返回 { ok:true } 或 { ok:false, error }。
 */
function inspectPayload(value, opts, depth) {
  const o = { ...PAYLOAD_LIMITS, ...opts };
  if (depth > o.maxDepth) return { ok: false, error: `业务数据嵌套深度不能超过 ${o.maxDepth} 层` };
  if (typeof value === 'string') {
    return value.length <= o.maxString
      ? { ok: true }
      : { ok: false, error: `业务数据单个文本长度不能超过 ${o.maxString} 个字符` };
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { ok: true } : { ok: false, error: '业务数据包含非有限数值' };
  }
  if (Array.isArray(value)) {
    if (value.length > o.maxArray) return { ok: false, error: `业务数据单个数组最多 ${o.maxArray} 项` };
    for (const item of value) {
      const r = inspectPayload(item, o, depth + 1);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > o.maxKeys) return { ok: false, error: `业务数据字段数不能超过 ${o.maxKeys}` };
    for (const k of keys) {
      if (k.length > o.maxKeyLength) return { ok: false, error: `字段名长度不能超过 ${o.maxKeyLength} 个字符` };
      const r = inspectPayload(value[k], o, depth + 1);
      if (!r.ok) return r;
    }
  }
  return { ok: true };
}

/** 校验单个字段，返回 { ok, value } 或 { ok:false, error } */
function checkField(field, desc, raw, body) {
  const label = desc.label || field;
  const value = raw === undefined ? body[field] : raw;
  const empty = value === undefined || value === null || value === '';
  if (empty) {
    if (desc.required) return { ok: false, error: `${label}不能为空` };
    return { ok: true, value: undefined, present: false };
  }
  switch (desc.type) {
    case 'string': {
      if (typeof value !== 'string') return { ok: false, error: `${label}必须为字符串` };
      const v = desc.trim === false ? value : value.trim();
      if (empty || (desc.required && !v)) return { ok: false, error: `${label}不能为空` };
      if (desc.min !== undefined && v.length < desc.min) return { ok: false, error: `${label}长度不能少于 ${desc.min} 个字符` };
      if (desc.max !== undefined && v.length > desc.max) return { ok: false, error: `${label}长度不能超过 ${desc.max} 个字符` };
      if (desc.pattern && !desc.pattern.test(v)) return { ok: false, error: desc.patternHint || `${label}格式不合法` };
      if (desc.enum && !desc.enum.includes(v)) return { ok: false, error: `${label}必须是 ${desc.enum.join(' / ')} 之一` };
      return { ok: true, value: v, present: true };
    }
    case 'number': {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(n)) return { ok: false, error: `${label}必须为数字` };
      if (desc.integer && !Number.isInteger(n)) return { ok: false, error: `${label}必须为整数` };
      if (desc.min !== undefined && n < desc.min) return { ok: false, error: `${label}不能小于 ${desc.min}` };
      if (desc.max !== undefined && n > desc.max) return { ok: false, error: `${label}不能大于 ${desc.max}` };
      return { ok: true, value: n, present: true };
    }
    case 'object': {
      if (!isPlainObject(value)) return { ok: false, error: `${label}必须为对象` };
      if (desc.maxKeys !== undefined && Object.keys(value).length > desc.maxKeys) {
        return { ok: false, error: `${label}字段数不能超过 ${desc.maxKeys}` };
      }
      const p = inspectPayload(value, desc, 0);
      if (!p.ok) return { ok: false, error: `${label}${p.error}` };
      return { ok: true, value, present: true };
    }
    case 'array': {
      if (!Array.isArray(value)) return { ok: false, error: `${label}必须为数组` };
      if (desc.max !== undefined && value.length > desc.max) return { ok: false, error: `${label}最多 ${desc.max} 项` };
      if (desc.of === 'string' && value.some(x => typeof x !== 'string')) return { ok: false, error: `${label}只能包含字符串` };
      return { ok: true, value, present: true };
    }
    case 'boolean': {
      if (typeof value !== 'boolean') return { ok: false, error: `${label}必须为布尔值` };
      return { ok: true, value, present: true };
    }
    case 'any':
    default:
      return { ok: true, value, present: true };
  }
}

/** 生成 Express 中间件：按 schema 校验 req.body 并规范化 */
function body(schema) {
  return (req, res, next) => {
    const input = isPlainObject(req.body) ? req.body : {};
    const out = { ...input };
    for (const [field, desc] of Object.entries(schema)) {
      const r = checkField(field, desc, input[field], input);
      if (!r.ok) return fail(res, field, r.error);
      if (r.present) out[field] = r.value;
    }
    req.body = out;
    next();
  };
}

/** 生成 Express 中间件：按 schema 校验 req.params 并规范化（如商品编号 :id） */
function params(schema) {
  return (req, res, next) => {
    const input = req.params || {};
    const out = { ...input };
    for (const [field, desc] of Object.entries(schema)) {
      const r = checkField(field, desc, input[field], input);
      if (!r.ok) return fail(res, field, r.error);
      if (r.present) out[field] = r.value;
    }
    req.params = out;
    next();
  };
}

/**
 * 生成 Express 中间件：对业务写操作的载荷做规模校验。
 * 兼容两种调用形态：{ data: {...} } 与字段直接放在 body 顶层。
 * 未声明的业务字段不做语义校验，只约束规模与嵌套，避免畸形/超长字段进入业务层。
 */
function payload(opts = {}) {
  return (req, res, next) => {
    const input = isPlainObject(req.body) ? req.body : {};
    const value = isPlainObject(input.data) ? input.data : input;
    const r = inspectPayload(value, opts, 0);
    if (!r.ok) return fail(res, 'data', r.error);
    next();
  };
}

/** 可选登录：带令牌则解析身份（用于公开查询做字段级解密/脱敏），无令牌也放行 */
function optionalAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token) {
    try {
      const { verify } = require('../services/auth.service');
      const user = verify(token);
      if (user) req.user = user;
    } catch (e) { /* 忽略非法令牌，按匿名处理 */ }
  }
  next();
}

const PRODUCT_ID = { type: 'string', required: true, min: 1, max: 64, pattern: /^[A-Za-z0-9][A-Za-z0-9._-]*$/, patternHint: '商品编号只能包含字母、数字、点、下划线和横线，且以字母或数字开头', label: '商品编号' };

module.exports = { body, params, payload, optionalAuth, PRODUCT_ID, PAYLOAD_LIMITS };
