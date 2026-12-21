/**
 * 结算金额校验与归一化（前端副本，规则与 contracts/src/amount.js 完全一致，修改时两边同步）
 * 合法：大于 0 的整数或最多两位小数 + 可选 2~5 位字母币种；拒绝负号、科学计数、字母混写、前导零
 * 返回归一化字符串；不合法返回 null。
 */
export function normalizeAmount(input) {
  const raw = typeof input === 'number'
    ? (Number.isFinite(input) ? String(input) : '')
    : String(input === undefined || input === null ? '' : input).trim();
  if (!raw) return null;
  const m = raw.match(/^(0|[1-9]\d{0,11})(?:\.(\d{1,2}))?(?:\s+([A-Za-z]{2,5}))?$/);
  if (!m) return null;
  const num = Number(m[1] + (m[2] ? '.' + m[2] : ''));
  if (!Number.isFinite(num) || num <= 0) return null;
  return `${m[1]}${m[2] ? '.' + m[2] : ''}${m[3] ? ' ' + m[3].toUpperCase() : ''}`;
}
