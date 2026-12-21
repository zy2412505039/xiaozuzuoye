/**
 * 结算金额校验与归一化（链端 / 后端 / 前端共用同一套规则，前端副本见 frontend/src/utils/amount.js）
 *
 * 合法格式：非负整数或最多两位小数（数值必须大于 0）+ 可选 2~5 位字母币种代码
 *   合法示例：85000 / 128000 / 0.5 / 85000 USD / 128000.50 usd
 *   归一化后：85000 / 128000 / 0.5 / 85000 USD / 128000.50 USD
 * 明确拒绝：负数或正负号（-500、+800）、科学计数法（1e5）、字母数字混写（abc123、85000abc）、
 *           超过两位小数（800.999）、前导零（0085000）、空值、0、纯字母
 *
 * 返回归一化字符串；不合法返回 null。
 */
function normalizeAmount(input) {
  const raw = typeof input === 'number'
    ? (Number.isFinite(input) ? String(input) : '')
    : String(input === undefined || input === null ? '' : input).trim();
  if (!raw) return null;
  const m = raw.match(/^(0|[1-9]\d{0,11})(?:\.(\d{1,2}))?(?:\s+([A-Za-z]{2,5}))?$/);
  if (!m) return null;
  const num = Number(m[1] + (m[2] ? '.' + m[2] : ''));
  if (!Number.isFinite(num) || num <= 0) return null;
  const intPart = m[1];
  const decPart = m[2] ? '.' + m[2] : '';
  const currency = m[3] ? ' ' + m[3].toUpperCase() : '';
  return `${intPart}${decPart}${currency}`;
}

module.exports = { normalizeAmount };
