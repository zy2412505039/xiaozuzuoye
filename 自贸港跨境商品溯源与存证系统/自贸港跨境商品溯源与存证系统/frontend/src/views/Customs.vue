<script setup>
import Workbench from '../components/Workbench.vue';

const actions = [
  {
    key: 'declare', label: '海关申报', method: 'customsDeclare', style: 'primary',
    desc: '商品到港后录入报关单号、HS 编码与申报货值',
    statuses: ['ARRIVED_PORT', 'DECLARED'],
    endpoint: id => `/api/products/${id}/declare`,
    fields: [
      { name: 'declareNo', label: '报关单号' },
      { name: 'hsCode', label: 'HS 编码' },
      { name: 'value', label: '申报货值' },
      { name: 'remark', label: '备注', type: 'textarea' },
    ],
  },
  {
    key: 'inspect', label: '海关查验', method: 'customsInspect', style: 'blue',
    desc: '记录查验方式、查验结果与查验人员',
    statuses: ['DECLARED', 'CUSTOMS_INSPECTED'],
    endpoint: id => `/api/products/${id}/inspect`,
    fields: [
      { name: 'result', label: '查验结果', options: ['查验无误', '发现异常'] },
      { name: 'inspector', label: '查验人员' },
      { name: 'method', label: '查验方式', options: ['X光机检', '人工开箱', '抽样送检'] },
    ],
  },
  {
    key: 'release', label: '海关放行', method: 'customsRelease', style: 'green',
    desc: '查验通过后签发放行指令，进入可签收状态',
    statuses: ['CUSTOMS_INSPECTED', 'DECLARED'],
    endpoint: id => `/api/products/${id}/release`,
    fields: [
      { name: 'releaseNo', label: '放行单号' },
      { name: 'result', label: '放行结论', options: ['准予放行', '不予放行'] },
      { name: 'remark', label: '备注', type: 'textarea' },
    ],
  },
];
</script>

<template>
  <Workbench title="海关工作台" desc="申报、查验、放行环节的监管存证，由海关节点签名" :actions="actions" />
</template>
