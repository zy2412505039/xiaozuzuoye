/**
 * 联盟链 TLS 双向认证传输层（零外部依赖）
 *
 * 背景：节点已有 SM2 CA 证书用于身份与多签，但节点间通信此前是明文 HTTP。
 * 本模块提供与全局 fetch 兼容的 HTTPS 客户端（基于 Node 内置 https），
 * 开启 TLS_ENABLED 时携带本节点证书作为客户端凭据，并校验服务端证书链。
 *
 * 用法：
 *   const transport = require('./tls-transport');
 *   const netFetch = transport.createFetch({ enabled, caCert, cert, key });
 *   const r = await netFetch(url, { method, headers, body, signal });
 * 未开启时直接返回全局 fetch，行为与原来完全一致。
 */
const https = require('https');

/**
 * 与 fetch 兼容的最小实现：支持 method / headers / body / signal，
 * 返回 { ok, status, json(), text() }，足够覆盖链节点与链网关的全部调用。
 */
function secureFetch(agent) {
  return function netFetch(url, options = {}) {
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(url); } catch (e) { return reject(e); }
      const headers = { ...(options.headers || {}) };
      const body = options.body === undefined || options.body === null ? null : String(options.body);
      if (body !== null && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
        headers['Content-Length'] = Buffer.byteLength(body);
      }
      const req = https.request({
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: options.method || 'GET',
        headers,
        agent,
        timeout: 12000,
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: async () => text,
            json: async () => JSON.parse(text),
          });
        });
      });
      req.on('timeout', () => req.destroy(new Error('TLS 请求超时')));
      req.on('error', reject);
      if (options.signal) {
        if (options.signal.aborted) return req.destroy(new Error('请求已取消'));
        options.signal.addEventListener('abort', () => req.destroy(new Error('请求已取消')), { once: true });
      }
      if (body !== null) req.write(body);
      req.end();
    });
  };
}

/** 读取 TLS 凭据；缺失时返回 enabled=false 并给出原因，不阻断默认 HTTP 启动 */
function loadCredentials(tlsDir, nodeId) {
  const fs = require('fs');
  const path = require('path');
  const files = {
    caCert: path.join(tlsDir, 'ca.crt'),
    cert: path.join(tlsDir, `${nodeId}.crt`),
    key: path.join(tlsDir, `${nodeId}.key`),
  };
  for (const [k, f] of Object.entries(files)) if (!fs.existsSync(f)) return { enabled: false, reason: `缺少 ${k}：${f}` };
  return {
    enabled: true,
    caCert: fs.readFileSync(files.caCert),
    cert: fs.readFileSync(files.cert),
    key: fs.readFileSync(files.key),
    files,
  };
}

/**
 * 创建网络客户端：
 *  - enabled=false → 全局 fetch（原有行为）
 *  - enabled=true  → 带双向认证的 HTTPS Agent
 * role: 'server-client' 用于节点/后端主动外联；backend 无本节点证书时用 ca 校验服务端 + 可选客户端证书
 */
function createFetch({ enabled, caCert, cert, key } = {}) {
  if (!enabled) return { fetch: globalThis.fetch, serverOptions: null, mode: 'http' };
  const agent = new https.Agent({
    ca: caCert,
    cert: cert || undefined,
    key: key || undefined,
    rejectUnauthorized: true,
    keepAlive: true,
    maxSockets: 32,
  });
  return {
    fetch: secureFetch(agent),
    serverOptions: cert && key ? { key, cert, ca: caCert, requestCert: true, rejectUnauthorized: true } : null,
    mode: 'https-mtls',
  };
}

/** 把运行时配置里的 http:// 节点地址映射为 https://（仅 TLS 模式使用） */
function secureUrl(url, enabled) {
  return enabled ? String(url).replace(/^http:\/\//, 'https://') : url;
}

module.exports = { createFetch, loadCredentials, secureUrl, secureFetch };
