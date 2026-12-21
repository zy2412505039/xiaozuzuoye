const express = require('express');
const cors = require('cors');
const config = require('./config');
const { createLimiter } = require('./middleware/rateLimit');

const app = express();
app.disable('x-powered-by');
app.use(cors());
app.use(express.json({ limit: '2mb' }));

// 基础安全响应头（本地演示够用，避免引入额外依赖）
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// 接口限流：单 IP 每分钟 600 次；健康检查与指标采集不计数，避免监控/探活被误伤
const apiLimiter = createLimiter({
  windowMs: config.security.apiWindowMs,
  max: config.security.apiMaxRequests,
  message: '请求过于频繁，请稍后再试',
});
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path === '/observability/metrics') return next();
  return apiLimiter.middleware(req, res, next);
});

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'ftz-trace-backend' }));
app.use('/api/auth', require('./routes/auth.routes'));
app.use('/api/governance', require('./routes/governance.routes'));
app.use('/api', require('./routes/business.routes'));
app.use('/api', require('./routes/query.routes'));
app.use('/api', require('./routes/qrcode.routes'));
app.use('/api', require('./routes/evidence.routes'));
app.use('/api', require('./routes/iot.routes'));
app.use('/api', require('./routes/settlement.routes'));
app.use('/api', require('./routes/observability.routes'));

app.use((req, res) => res.status(404).json({ error: '接口不存在', path: req.path }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.message || '服务器内部错误' });
});

app.listen(config.port, () => {
  console.log(`溯源系统后端已启动: http://127.0.0.1:${config.port}`);
  console.log(`已接入 ${config.chainNodes.length} 个联盟链节点`);
});
