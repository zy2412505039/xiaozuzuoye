<script setup>
import Workbench from '../components/Workbench.vue';

const actions = [
  {
    key: 'pickup', label: '物流揽收', method: 'logisticsPickup', style: 'primary',
    desc: '在产地仓库揽收商品，记录承运商与运单号',
    statuses: ['REGISTERED', 'QUALITY_CHECKED', 'EXPORT_READY'],
    endpoint: id => `/api/products/${id}/pickup`,
    fields: [
      { name: 'carrier', label: '承运商' },
      { name: 'pickupLocation', label: '揽收地点' },
      { name: 'trackingNo', label: '运单号' },
      { name: 'temp', label: '冷链温度', placeholder: '-18℃' },
    ],
  },
  {
    key: 'lineHaul', label: '干线运输', method: 'lineHaulTransit', style: 'blue',
    desc: '仓储出库后进入干线运输，记录航班/船次与路线',
    statuses: ['OUTBOUND', 'IN_TRANSIT'],
    endpoint: id => `/api/products/${id}/line-haul`,
    fields: [
      { name: 'carrier', label: '干线承运人' },
      { name: 'flightNo', label: '航班/船次' },
      { name: 'route', label: '运输路线' },
      { name: 'temp', label: '冷链温度' },
    ],
  },
  {
    key: 'transit', label: '运输中转', method: 'logisticsTransit', style: 'blue',
    desc: '记录运输途中中转分拨节点、温控数据与备注',
    statuses: ['IN_TRANSIT'],
    endpoint: id => `/api/products/${id}/transit`,
    fields: [
      { name: 'location', label: '中转节点' },
      { name: 'temp', label: '冷链温度', placeholder: '-19℃' },
      { name: 'note', label: '备注', type: 'textarea' },
    ],
  },
  {
    key: 'bonded', label: '保税转运', method: 'bondedTransfer', style: 'primary',
    desc: '保税仓至口岸监管区的转运交接存证',
    statuses: ['IN_TRANSIT', 'BONDED_TRANSIT'],
    endpoint: id => `/api/products/${id}/bonded-transfer`,
    fields: [
      { name: 'bondNo', label: '保税转单号' },
      { name: 'from', label: '转出地' },
      { name: 'to', label: '转入地' },
    ],
  },
  {
    key: 'arrival', label: '货物到港', method: 'logisticsArrival', style: 'primary',
    desc: '商品抵达自贸港口岸，生成到港存证',
    statuses: ['BONDED_TRANSIT', 'IN_TRANSIT', 'OUTBOUND'],
    endpoint: id => `/api/products/${id}/arrival`,
    fields: [
      { name: 'port', label: '到港口岸' },
      { name: 'arrivalTime', label: '到港时间' },
      { name: 'temp', label: '到港温度' },
    ],
  },
  {
    key: 'deliver', label: '签收送达', method: 'logisticsDeliver', style: 'green',
    desc: '海关放行后送达收货方并完成签收',
    statuses: ['RELEASED'],
    endpoint: id => `/api/products/${id}/deliver`,
    fields: [
      { name: 'receiver', label: '收货方' },
      { name: 'signedAt', label: '签收时间' },
      { name: 'remark', label: '备注', type: 'textarea' },
    ],
  },
];
</script>

<template>
  <Workbench title="物流工作台" desc="揽收、干线运输、中转、保税转运、到港与签收环节的链上存证，由物流节点签名" :actions="actions" />
</template>
