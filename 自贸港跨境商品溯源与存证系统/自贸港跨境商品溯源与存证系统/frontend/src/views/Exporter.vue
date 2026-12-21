<script setup>
import Workbench from '../components/Workbench.vue';

const actions = [
  {
    key: 'exportReady', label: '出口备货确认', method: 'exportReady', style: 'primary',
    desc: '确认出口合同与贸易条款，商品进入待揽收状态',
    statuses: ['REGISTERED', 'QUALITY_CHECKED'],
    endpoint: id => `/api/products/${id}/export-ready`,
    fields: [
      { name: 'contractNo', label: '出口合同号' },
      { name: 'buyer', label: '境外买方' },
      { name: 'tradeTerms', label: '贸易条款', options: ['FOB', 'CIF', 'DDP'] },
      { name: 'remark', label: '备注', type: 'textarea' },
    ],
  },
  {
    key: 'exportManifest', label: '出口清单存证', method: 'exportManifest', style: 'blue',
    desc: '上传装箱单/出口清单摘要，不改变商品状态',
    statuses: ['EXPORT_READY', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED_PORT'],
    endpoint: id => `/api/products/${id}/export-manifest`,
    fields: [
      { name: 'manifestNo', label: '清单编号' },
      { name: 'packages', label: '件数 / 包装' },
      { name: 'grossWeight', label: '毛重' },
      { name: 'remark', label: '备注', type: 'textarea' },
    ],
  },
];
</script>

<template>
  <Workbench title="出口商工作台" desc="出口备货确认与出口清单存证，由出口商节点签名" :actions="actions" />
</template>
