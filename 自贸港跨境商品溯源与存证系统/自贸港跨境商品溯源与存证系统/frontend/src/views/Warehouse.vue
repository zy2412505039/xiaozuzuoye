<script setup>
import Workbench from '../components/Workbench.vue';

const actions = [
  {
    key: 'inbound', label: '仓储入库', method: 'warehouseInbound', style: 'primary',
    desc: '商品揽收后进入保税仓，记录库位与数量',
    statuses: ['PICKED_UP'],
    endpoint: id => `/api/products/${id}/warehouse-inbound`,
    fields: [
      { name: 'warehouse', label: '仓库' },
      { name: 'location', label: '库位' },
      { name: 'qty', label: '入库数量' },
      { name: 'receiveTime', label: '入库时间' },
    ],
  },
  {
    key: 'storage', label: '仓储环境记录', method: 'warehouseStorage', style: 'blue',
    desc: '记录在库期间的温控、湿度等环境数据，只存证不改变状态',
    statuses: ['WAREHOUSED', 'OUTBOUND'],
    endpoint: id => `/api/products/${id}/warehouse-storage`,
    fields: [
      { name: 'temperature', label: '库内温度' },
      { name: 'humidity', label: '相对湿度' },
      { name: 'checkTime', label: '巡检时间' },
      { name: 'note', label: '备注', type: 'textarea' },
    ],
  },
  {
    key: 'outbound', label: '仓储出库', method: 'warehouseOutbound', style: 'green',
    desc: '按出库单完成拣货交接，商品转入干线运输',
    statuses: ['WAREHOUSED'],
    endpoint: id => `/api/products/${id}/warehouse-outbound`,
    fields: [
      { name: 'outboundNo', label: '出库单号' },
      { name: 'destination', label: '去向' },
      { name: 'carrier', label: '提货承运方' },
    ],
  },
];
</script>

<template>
  <Workbench title="仓储工作台" desc="保税仓储入库、在库环境记录与出库交接的链上存证，由仓储节点签名" :actions="actions" />
</template>
