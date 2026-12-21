/**
 * 生成联盟链 TLS 双向认证凭据（CA + 各节点证书 + 后端客户端证书）
 *
 * 运行：node scripts/gen-tls.js
 * 产物：contracts/data/tls/{ca.crt,ca.key,<nodeId>.crt,<nodeId>.key,backend.crt,backend.key,tls-manifest.json}
 *
 * 说明：仅用于本地演示的自签 CA；证书 SAN 绑定 127.0.0.1 / localhost，
 * 同时具备 serverAuth 与 clientAuth 用途。启用方式：TLS_ENABLED=1 bash start-all.sh
 * 未启用时全部服务仍走原有 HTTP，行为不变。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const baseDir = path.resolve(__dirname, '..');
const OUT = path.join(baseDir, 'data', 'tls');
const cfg = JSON.parse(fs.readFileSync(path.join(baseDir, 'nodes', 'validators.runtime.json'), 'utf8'));
const ids = [...cfg.validators.map(v => v.id), 'backend'];

fs.mkdirSync(OUT, { recursive: true });

function run(args) {
  return execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
}
function f(name) { return path.join(OUT, name); }

// 幂等：CA 已存在则复用（避免每次执行都换根证书导致已签发证书失效）
if (!fs.existsSync(f('ca.crt')) || !fs.existsSync(f('ca.key'))) {
  run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-sha256', '-days', '3650', '-keyout', f('ca.key'), '-out', f('ca.crt'),
    '-subj', '/CN=FTZ-TRACE-TLS-CA']);
  console.log('  根 CA 已生成');
}

for (const id of ids) {
  const crt = f(`${id}.crt`), key = f(`${id}.key`);
  if (fs.existsSync(crt) && fs.existsSync(key)) continue;
  const csr = f(`${id}.csr`), ext = f(`${id}.ext`);
  run(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-sha256', '-keyout', key, '-out', csr, '-subj', `/CN=${id}`]);
  fs.writeFileSync(ext,
    'subjectAltName=IP:127.0.0.1,DNS:localhost\n' +
    'extendedKeyUsage=serverAuth,clientAuth\n' +
    'keyUsage=digitalSignature,keyAgreement\n', 'utf8');
  run(['x509', '-req', '-in', csr, '-CA', f('ca.crt'), '-CAkey', f('ca.key'),
    '-CAcreateserial', '-out', crt, '-days', '3650', '-sha256', '-extfile', ext]);
  fs.rmSync(csr, { force: true });
  fs.rmSync(ext, { force: true });
  console.log(`  已签发 ${id}`);
}
fs.rmSync(f('ca.srl'), { force: true });

const digest = require('crypto').createHash('sha256').update(fs.readFileSync(f('ca.crt'))).digest('hex');
const manifest = {
  issuer: 'FTZ-TRACE-TLS-CA',
  algorithm: 'ECDSA-P256 / SHA-256（TLS 通道），SM2-SM3（链上身份与多签）',
  generatedAt: new Date().toISOString(),
  caCertSha256: digest,
  subjects: ids,
  note: '本地演示自签 CA；启用 TLS_ENABLED=1 时节点启用 requestCert + rejectUnauthorized 双向认证。',
};
fs.writeFileSync(f('tls-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
console.log(`TLS 凭据就绪：${OUT}`);
console.log(`  根证书指纹 SHA-256: ${digest}`);
console.log(`  证书数: ${ids.length}（${cfg.validators.length} 节点 + 后端客户端）`);
console.log('启用：TLS_ENABLED=1 bash start-all.sh');
