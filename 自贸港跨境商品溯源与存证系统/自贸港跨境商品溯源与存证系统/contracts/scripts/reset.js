/**
 * 清空本地账本数据（保留密钥），用于重新演示完整业务流程。
 */
const fs = require('fs');
const path = require('path');
const baseDir = path.resolve(__dirname, '..');
const ledgerDir = path.join(baseDir, 'data', 'ledger');
if (fs.existsSync(ledgerDir)) {
  fs.readdirSync(ledgerDir).filter(f => f.endsWith('.json')).forEach(f => {
    fs.unlinkSync(path.join(ledgerDir, f));
  });
}
console.log('账本数据已清空，重启节点将从创世块开始。');
