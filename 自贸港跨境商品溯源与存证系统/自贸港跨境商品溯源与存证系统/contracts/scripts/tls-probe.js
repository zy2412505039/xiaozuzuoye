/**
 * TLS 双向认证健康探测（零外部依赖，供 start-all.sh 健康检查调用）
 *
 * Windows Git Bash 自带 curl 基于 Schannel，无法导入 PEM 客户端证书（--cert/--key），
 * 因此改用 Node 内置 https + 与链节点相同的 tls-transport 模块完成双向认证探测。
 *
 * 用法：node scripts/tls-probe.js <url> [timeoutSec]
 * 输出：HTTP 状态码（失败时无输出，由调用方视为未就绪）
 */
const path = require('path');
const tlsTransport = require('../src/tls-transport');

const url = process.argv[2];
const timeoutSec = Math.max(1, Number(process.argv[3] || 1));
if (!url) process.exit(0);

const tlsDir = path.resolve(__dirname, '..', 'data', 'tls');
const creds = tlsTransport.loadCredentials(tlsDir, 'backend');
if (!creds.enabled) process.exit(0);

const { fetch: netFetch } = tlsTransport.createFetch(creds);
netFetch(url, { signal: AbortSignal.timeout(timeoutSec * 1000) })
  .then(r => { process.stdout.write(String(r.status)); })
  .catch(() => {});
