/** 商品状态对应的徽标配色，集中维护以保证各页面一致 */
export function statusBadge(status) {
  if (status === 'ACCEPTANCE_EXCEPTION') return 'red';
  if (status === 'RETURNED') return 'gray';
  if (['DELIVERED', 'RELEASED', 'ACCEPTED', 'SETTLED'].includes(status)) return 'green';
  if (['DECLARED', 'CUSTOMS_INSPECTED', 'ARRIVED_PORT', 'EXPORT_READY', 'BONDED_TRANSIT'].includes(status)) return 'blue';
  if (['IN_TRANSIT', 'WAREHOUSED', 'OUTBOUND'].includes(status)) return 'amber';
  return 'teal';
}

export function roleBadge(role) {
  const map = {
    supplier: 'teal',
    exporter: 'purple',
    warehouse: 'amber',
    logistics: 'blue',
    customs: 'purple',
    regulator: 'amber',
    buyer: 'green',
  };
  return map[role] || 'gray';
}
