<script setup>
import Workbench from '../components/Workbench.vue';

const actions = [
  {
    key: 'accept', label: '到货验收', method: 'buyerAccept', style: 'primary',
    desc: '收货后核验品质与温控记录：验收通过进入待结算；验收异常进入「待监管处置」，解除前不可结算',
    statuses: ['DELIVERED'],
    endpoint: id => `/api/products/${id}/accept`,
    fields: [
      { name: 'result', label: '验收结论', options: ['验收通过', '验收异常'] },
      { name: 'inspector', label: '验收人' },
      { name: 'note', label: '验收说明', type: 'textarea' },
    ],
  },
  {
    key: 'settle', label: '货款结算', method: 'buyerSettle', style: 'green',
    desc: '验收通过后确认付款方式与金额（如 85000 USD），完成交易闭环',
    statuses: ['ACCEPTED'],
    endpoint: id => `/api/products/${id}/settle`,
    fields: [
      { name: 'amount', label: '结算金额（必填，大于 0，最多两位小数，如 85000 USD）' },
      { name: 'method', label: '结算方式', options: ['T/T', 'L/C', '其他'] },
      { name: 'settledAt', label: '结算时间' },
    ],
  },
];
</script>

<template>
  <Workbench title="买家工作台" desc="到货验收与货款结算存证，由买家节点签名，完成交易闭环" :actions="actions" />
</template>
