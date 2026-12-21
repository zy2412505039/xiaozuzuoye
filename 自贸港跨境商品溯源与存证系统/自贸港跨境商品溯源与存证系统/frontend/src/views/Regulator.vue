<script setup>
import Workbench from '../components/Workbench.vue';

const actions = [
  {
    key: 'resolve', label: '验收异常处置', method: 'resolveException', style: 'green',
    desc: '对「验收异常待处置」商品给出处置结论：复验通过则买家可继续结算；退运出境 / 销毁处置进入终态，不可结算',
    statuses: ['ACCEPTANCE_EXCEPTION'],
    endpoint: id => `/api/products/${id}/resolve-exception`,
    fields: [
      { name: 'conclusion', label: '处置结论', options: ['复验通过', '退运出境', '销毁处置'] },
      { name: 'resolver', label: '处置人员' },
      { name: 'remark', label: '处置说明', type: 'textarea' },
    ],
  },
  {
    key: 'audit', label: '监管审计', method: 'regulatorAudit', style: 'primary',
    desc: '对任意阶段的商品添加监管批注，不改变业务状态',
    statuses: null,
    endpoint: id => `/api/products/${id}/audit`,
    fields: [
      { name: 'result', label: '审计结论', options: ['全链条合规', '需关注', '要求整改'] },
      { name: 'auditor', label: '审计人员' },
      { name: 'remark', label: '审计说明', type: 'textarea' },
    ],
  },
];
</script>

<template>
  <Workbench title="监管中心" desc="监管机构对所有商品的审计与全程监督，由监管节点签名" :actions="actions" />
</template>
