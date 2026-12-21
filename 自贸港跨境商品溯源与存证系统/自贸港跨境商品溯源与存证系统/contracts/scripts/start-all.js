/**
 * 一键启动全部联盟链节点。
 *
 * 进程守护：任一节点进程异常退出后自动重启（1 秒起、10 秒上限的指数退避），
 * 保证演示/长期运行时单节点崩溃不会让联盟链悄悄少一个成员；
 * 收到 Ctrl+C / SIGTERM 时先置 stopping 标记，再统一停止，避免误拉起。
 */
const path = require('path');
const { spawn } = require('child_process');
const runtime = require('./init');

const baseDir = path.resolve(__dirname, '..');
const children = new Set();
const restarts = new Map();
let stopping = false;

function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log('\n正在关闭所有联盟链节点...');
  children.forEach(c => { try { c.kill('SIGTERM'); } catch (e) {} });
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => { stopping = true; });

function spawnNode(v) {
  // 不使用 stdio:'inherit'：守护进程脱离终端会话后，其继承的控制台句柄可能失效，
  // 重启出的子进程会因句柄不可用立即以 code=5（ERROR_ACCESS_DENIED）退出且无任何输出。
  // 改为 pipe 后转发到守护自身 stdout/stderr，子进程只依赖守护进程自己的（文件）句柄。
  let child;
  try {
    child = spawn(process.execPath, [path.join(baseDir, 'src', 'node.js'), v.id], {
      cwd: baseDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (e) {
    console.error(`[${v.id}] 启动失败：${e.message}，1 秒后重试`);
    setTimeout(() => { if (!stopping) spawnNode(v); }, 1000);
    return null;
  }
  children.add(child);
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  const startedAt = Date.now();
  let scheduled = false;
  const onStop = (code, err) => {
    if (scheduled) return; // spawn 失败时 error 与 exit 可能都触发，只调度一次重启
    scheduled = true;
    children.delete(child);
    if (stopping) return;
    if (err) console.error(`[${v.id}] 进程启动失败：${err.message}`);
    // 连续快速失败时指数退避（上限 10 秒），避免端口冲突等持续性错误刷屏；
    // 稳定运行超过 30 秒后重生，重启计数归零。
    const ranMs = Date.now() - startedAt;
    const n = ranMs > 30000 ? 1 : (restarts.get(v.id) || 0) + 1;
    restarts.set(v.id, n);
    const delay = Math.min(1000 * n, 10000);
    console.log(`[${v.id}] 节点退出（code=${code === null ? 'error' : code}），${delay / 1000} 秒后自动重启（第 ${n} 次）`);
    setTimeout(() => {
      if (stopping) return;
      console.log(`[${v.id}] 正在重新拉起节点...`);
      spawnNode(v);
    }, delay);
  };
  child.on('error', e => onStop(null, e));
  child.on('exit', code => onStop(code, null));
  return child;
}

runtime.validators.forEach((v, index) => {
  // 轻微错峰启动，避免首个区块生产竞争
  setTimeout(() => {
    if (stopping) return;
    spawnNode(v);
  }, index * 400);
});

console.log('联盟链节点启动中，访问各节点 /health 检查状态。按 Ctrl+C 停止全部节点。');
