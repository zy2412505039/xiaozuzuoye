/**
 * 合约运行时：版本化生命周期 + WASM 沙箱
 *
 * 解决的痛点：原合约是 contract.js 里硬编码的 JS 方法，改业务逻辑要改源码并重启全部节点；
 * 没有版本、没有冻结、没有代码完整性校验、没有多方授权的升级流程。
 *
 * 本模块提供：
 *  1. 合约注册表：version / engine(js|wasm) / codeHash / status(REGISTERED|ACTIVE|FROZEN|DEPRECATED)
 *     / activateAt / 注册交易哈希 / 生命周期审计历史；
 *  2. 治理交易 contractRegister / contractActivate / contractFreeze / contractDeprecate，
 *     均需 >= quorum 个持有效 CA 证书的联盟节点多签（ca.verifyMultiSig）；
 *  3. WASM 沙箱：WebAssembly.validate → 拒绝任何 import（无宿主调用/无 IO）→
 *     内存页上限 → 仅允许 run/memory 导出 → 输入参数与长度限制 → 同步执行并记录耗时；
 *  4. 路由：contractCall 交易按当前 ACTIVE 版本选择引擎执行，冻结版本拒绝执行，
 *     因此"换逻辑"= 链上注册 + 激活，不需要重启任何节点。
 *
 * 说明：扩展状态（注册表、沙箱结果）独立于 contract.state 回放，
 * 不改变 stateRoot 计算，已有账本的区块头无需迁移。
 */
const { sm3, canonical } = require('./crypto');

const BUILTIN_CODE_ID = 'FTZ-BUILTIN-TRACEABILITY-V1';
const BUILTIN_VERSION = 'traceability@1.0.0';
const VALID_STATUSES = ['REGISTERED', 'ACTIVE', 'FROZEN', 'DEPRECATED'];
const VALID_ENGINES = ['js', 'wasm'];
const MAX_WASM_BYTES = 64 * 1024;      // 64KB 字节码上限
const MAX_MEMORY_BYTES = 1024 * 1024;  // 1MB 线性内存上限
const MAX_INPUT_ARGS = 8;
const SANDBOX_TIMEOUT_MS = 200;

// ===== Gas 计量 =====
// 关键约束：gas 必须是「确定性」的——只由 WASM 字节码与输入参数推导，
// 绝不依赖墙上时钟或本机 CPU 速度，否则各诚实节点回放出的扩展状态摘要会不一致。
const GAS_SCHEDULE = {
  base: 100,          // 每次调用的基础开销
  perCodeByte: 2,     // code section 中每个函数体字节视作一条潜在指令的开销
  perMemoryPage: 50,  // 每页线性内存（64KB）
  perArg: 10,         // 每个输入参数
  defaultLimit: 20000,
};

function codeHash(code) {
  if (!code) return sm3(BUILTIN_CODE_ID);
  return sm3(String(code));
}

function emptyRegistry() {
  return {
    versions: {
      [BUILTIN_VERSION]: {
        name: 'traceability',
        version: '1.0.0',
        engine: 'js',
        codeHash: sm3(BUILTIN_CODE_ID),
        status: 'ACTIVE',
        registeredAt: 0,
        activateAt: 0,
        frozenAt: null,
        code: null,
        note: '内置溯源存证合约（状态机 + 19 步全流程 + IoT + 自动结算）',
      },
    },
    active: BUILTIN_VERSION,
    sandboxResults: [],
    lifecycle: [{
      op: 'GENESIS', version: BUILTIN_VERSION, at: 0,
      note: '创世内置合约，随链启动激活',
    }],
  };
}

function versionKey(name, version) { return `${name}@${version}`; }

/** 当前生效版本；若被冻结则返回 null（由调用方决定拒绝策略） */
function activeVersion(reg) {
  if (!reg || !reg.active) return null;
  return reg.versions[reg.active] || null;
}

/**
 * 构造一个真实的最小 WASM 模块用于演示/测试：
 *   (module (memory 1) (func (export "run") (param i32 i32) (result i32) i32.add))
 * 语义：输入两个风险因子，返回综合风险分值；可解释为 v2 合约的评分逻辑。
 * 手工编码 LEB128（所有长度均 < 128，单字节即可），零外部依赖。
 */
function buildDemoWasm() {
  const sec = (id, payload) => Buffer.concat([Buffer.from([id, payload.length]), payload]);
  const bytes = Buffer.concat([
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    sec(0x01, Buffer.from([0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f])),          // type: (i32,i32)->i32
    sec(0x03, Buffer.from([0x01, 0x00])),                                          // function: type 0
    sec(0x05, Buffer.from([0x01, 0x00, 0x01])),                                    // memory: min 1 page
    sec(0x07, Buffer.from([                                                         // exports
      0x02,
      0x03, 0x72, 0x75, 0x6e, 0x00, 0x00,
      0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
    ])),
    sec(0x0a, Buffer.from([0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b])), // body: local.get 0,1; i32.add; end
  ]);
  return bytes;
}

/** 解析无符号 LEB128，返回 { value, size } */
function readULEB128(buf, offset) {
  let value = 0, shift = 0, size = 0;
  while (offset + size < buf.length) {
    const b = buf[offset + size];
    size++;
    value += (b & 0x7f) * Math.pow(2, shift);
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (size > 5) break;
  }
  return { value, size };
}

/**
 * 静态解析 WASM 二进制的 code/memory section，得到确定性的资源画像。
 * 不做真实插桩（手写沙箱无宿主调用），而是把函数体字节数作为指令数量的上界近似，
 * 配合内存页数与参数个数构成可复算的 gas 模型。
 */
function wasmResourceProfile(bytes) {
  let off = 8; // magic(4) + version(4)
  let instructionBytes = 0, functionCount = 0, memoryPages = 0;
  while (off < bytes.length) {
    const id = bytes[off]; off += 1;
    const len = readULEB128(bytes, off);
    off += len.size;
    const start = off, end = Math.min(start + len.value, bytes.length);
    if (id === 0x0a) { // code section
      const count = readULEB128(bytes, start);
      let p = start + count.size;
      functionCount = count.value;
      for (let i = 0; i < count.value && p < end; i++) {
        const bodyLen = readULEB128(bytes, p);
        p += bodyLen.size;
        instructionBytes += Math.min(bodyLen.value, Math.max(0, end - p));
        p += bodyLen.value;
      }
    } else if (id === 0x05) { // memory section
      const count = readULEB128(bytes, start);
      let p = start + count.size;
      for (let i = 0; i < count.value && p < end; i++) {
        const flags = readULEB128(bytes, p); p += flags.size;
        const min = readULEB128(bytes, p); p += min.size;
        memoryPages += min.value;
        if (flags.value & 1) { const max = readULEB128(bytes, p); p += max.size; }
      }
    }
    off = end;
  }
  return { instructionBytes, functionCount, memoryPages };
}

/**
 * 确定性 gas 估算：同一字节码 + 同一参数在任何节点上得到完全相同的值。
 * gas = base + 函数体字节 × perCodeByte + 内存页 × perMemoryPage + 参数 × perArg
 */
function estimateGas(bytes, args, gasLimit) {
  const p = wasmResourceProfile(bytes);
  const gasUsed = GAS_SCHEDULE.base
    + p.instructionBytes * GAS_SCHEDULE.perCodeByte
    + p.memoryPages * GAS_SCHEDULE.perMemoryPage
    + (Array.isArray(args) ? args.length : 0) * GAS_SCHEDULE.perArg;
  const limit = Number(gasLimit) > 0 ? Number(gasLimit) : GAS_SCHEDULE.defaultLimit;
  return { gasUsed, gasLimit: limit, over: gasUsed > limit, profile: p, schedule: { ...GAS_SCHEDULE } };
}

/**
 * WASM 沙箱执行。返回 { ok, result, engine, elapsedMs, gas, limits } 或 { ok:false, error }。
 * 沙箱约束：字节码大小 / 无 import / 导出白名单 / 线性内存上限 / 参数个数与类型 / 执行耗时 / Gas 配额。
 */
function runWasmSandbox(codeInput, args, opts = {}) {
  let bytes;
  try {
    bytes = Buffer.isBuffer(codeInput) ? codeInput : Buffer.from(String(codeInput), 'base64');
  } catch (e) { return { ok: false, error: 'WASM 字节码编码非法' }; }
  if (bytes.length === 0 || bytes.length > (opts.maxBytes || MAX_WASM_BYTES)) {
    return { ok: false, error: `WASM 字节码长度 ${bytes.length} 超出上限` };
  }
  if (!WebAssembly.validate(bytes)) return { ok: false, error: 'WebAssembly.validate 失败：模块非法' };
  let mod;
  try { mod = new WebAssembly.Module(bytes); } catch (e) { return { ok: false, error: `模块编译失败: ${e.message}` }; }
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length > 0) {
    return { ok: false, error: `沙箱拒绝：合约声明了 ${imports.length} 个 import（禁止宿主调用与 IO）` };
  }
  const exportsDef = WebAssembly.Module.exports(mod);
  const allowed = new Set(['run', 'memory']);
  const illegal = exportsDef.filter(e => !allowed.has(e.name));
  if (illegal.length) return { ok: false, error: `沙箱拒绝：存在非白名单导出 ${illegal.map(e => e.name).join(',')}` };
  let inst;
  try { inst = new WebAssembly.Instance(mod, {}); } catch (e) { return { ok: false, error: `实例化失败: ${e.message}` }; }
  if (inst.exports.memory && inst.exports.memory.buffer.byteLength > (opts.maxMemory || MAX_MEMORY_BYTES)) {
    return { ok: false, error: 'WASM 线性内存超出沙箱上限' };
  }
  if (typeof inst.exports.run !== 'function') return { ok: false, error: '合约缺少 run 导出函数' };
  const a = Array.isArray(args) ? args : [];
  if (a.length > (opts.maxArgs || MAX_INPUT_ARGS)) return { ok: false, error: '输入参数个数超出沙箱上限' };
  if (a.some(v => !Number.isInteger(v))) return { ok: false, error: '沙箱仅接受 i32 整数参数' };
  // Gas 配额在执行前静态判定（确定性，不依赖运行时耗时）
  const gas = estimateGas(bytes, a, opts.gasLimit);
  if (gas.over) return { ok: false, error: `Gas 超限：需要 ${gas.gasUsed}，配额 ${gas.gasLimit}` };
  const t0 = Date.now();
  let result;
  try { result = inst.exports.run(...a); } catch (e) { return { ok: false, error: `沙箱执行异常: ${e.message}` }; }
  const elapsedMs = Date.now() - t0;
  if (elapsedMs > (opts.timeoutMs || SANDBOX_TIMEOUT_MS)) {
    return { ok: false, error: `沙箱执行超时 ${elapsedMs}ms` };
  }
  return {
    ok: true, result, engine: 'wasm', elapsedMs,
    gas: { gasUsed: gas.gasUsed, gasLimit: gas.gasLimit, ...gas.profile },
    limits: {
      maxBytes: opts.maxBytes || MAX_WASM_BYTES, maxMemory: opts.maxMemory || MAX_MEMORY_BYTES,
      imports: 0, gasLimit: gas.gasLimit,
    },
  };
}

/** 校验一次生命周期治理操作的参数合法性（不含多签，多签由调用方验） */
function validateGovernance(op, params, reg, blockIndex) {
  if (op === 'contractRegister') {
    const { name, version, engine, code } = params;
    if (!name || !version || !/^[0-9A-Za-z.\-_]+$/.test(String(version))) {
      return { ok: false, error: '缺少或非法的合约名/版本号' };
    }
    if (!VALID_ENGINES.includes(engine)) return { ok: false, error: `engine 必须是 ${VALID_ENGINES.join('/')}` };
    const key = versionKey(name, version);
    if (reg.versions[key]) return { ok: false, error: `版本 ${key} 已存在，不可重复注册` };
    if (engine === 'wasm') {
      if (!code) return { ok: false, error: 'WASM 合约必须提供 code（base64 字节码）' };
      const probe = runWasmSandbox(code, [0, 0]);
      if (!probe.ok) return { ok: false, error: `WASM 沙箱预检失败：${probe.error}` };
    }
    const declared = params.codeHash;
    const computed = engine === 'wasm' ? codeHash(code) : codeHash(params.codeId || BUILTIN_CODE_ID);
    if (declared && declared !== computed) return { ok: false, error: 'codeHash 与代码实际摘要不符' };
    return { ok: true, key, codeHash: computed };
  }
  const key = params.versionKey || versionKey(params.name, params.version);
  const v = reg.versions[key];
  if (!v) return { ok: false, error: `合约版本 ${key} 不存在` };
  if (op === 'contractActivate') {
    if (v.status === 'FROZEN') return { ok: false, error: `版本 ${key} 已冻结，不可直接激活，需先解冻或注册新版本` };
    if (v.status === 'DEPRECATED') return { ok: false, error: `版本 ${key} 已废弃` };
  }
  if (op === 'contractFreeze' && v.status === 'FROZEN') return { ok: false, error: `版本 ${key} 已处于冻结状态` };
  return { ok: true, key, current: v };
}

/** 把治理操作确定性应用到注册表（调用方已先验过多签与参数） */
function applyGovernance(reg, op, params, checked, ctx) {
  const at = ctx.blockIndex;
  if (op === 'contractRegister') {
    const p = params;
    reg.versions[checked.key] = {
      name: p.name, version: p.version, engine: p.engine,
      codeHash: checked.codeHash,
      status: 'REGISTERED',
      registeredAt: at, activateAt: null, frozenAt: null,
      code: p.engine === 'wasm' ? p.code : null,
      note: p.note || '',
      registeredBy: ctx.txHash,
    };
  } else if (op === 'contractActivate') {
    const v = reg.versions[checked.key];
    Object.values(reg.versions).forEach(x => { if (x.status === 'ACTIVE') x.status = 'DEPRECATED'; });
    v.status = 'ACTIVE';
    v.activateAt = at;
    reg.active = checked.key;
  } else if (op === 'contractFreeze') {
    const v = reg.versions[checked.key];
    v.status = 'FROZEN';
    v.frozenAt = at;
    if (reg.active === checked.key) reg.active = null;
  } else if (op === 'contractDeprecate') {
    const v = reg.versions[checked.key];
    v.status = 'DEPRECATED';
    if (reg.active === checked.key) reg.active = null;
  }
  reg.lifecycle.push({
    op, version: checked.key, at, txHash: ctx.txHash,
    signers: ctx.signers || [], note: params.note || '',
  });
  return reg;
}

/** 处理 contractCall：按当前 ACTIVE 版本路由到 WASM 沙箱或内置 JS 引擎 */
function applyContractCall(reg, params, ctx) {
  const v = activeVersion(reg);
  if (!v) return { ok: false, error: '当前无 ACTIVE 合约版本（可能已被冻结），合约调用被拒绝' };
  if (v.status === 'FROZEN') return { ok: false, error: `合约版本 ${reg.active} 已冻结` };
  const args = params.args || [];
  const out = v.engine === 'wasm'
    ? runWasmSandbox(v.code, args, { gasLimit: ctx.gasLimit })
    : { ok: true, result: null, engine: 'js', note: '内置 JS 引擎由 contract.execute 处理业务方法' };
  if (!out.ok) return out;
  const record = {
    seq: reg.sandboxResults.length + 1,
    version: reg.active,
    engine: out.engine,
    args,
    result: out.result,
    elapsedMs: out.elapsedMs || 0,
    gasUsed: out.gas ? out.gas.gasUsed : 0,
    gasLimit: out.gas ? out.gas.gasLimit : null,
    instructionBytes: out.gas ? out.gas.instructionBytes : 0,
    memoryPages: out.gas ? out.gas.memoryPages : 0,
    blockIndex: ctx.blockIndex,
    txHash: ctx.txHash,
  };
  reg.sandboxResults.push(record);
  return { ok: true, ...record };
}

/** Gas 使用汇总：全部字段由账本确定性派生，可进 registryDigest */
function gasSummary(reg) {
  const calls = reg.sandboxResults.filter(r => r.engine === 'wasm');
  return {
    schedule: { ...GAS_SCHEDULE },
    calls: calls.length,
    totalUsed: calls.reduce((a, r) => a + (r.gasUsed || 0), 0),
    maxUsed: calls.length ? Math.max(...calls.map(r => r.gasUsed || 0)) : 0,
    lastUsed: calls.length ? (calls[calls.length - 1].gasUsed || 0) : 0,
    limit: calls.length ? calls[calls.length - 1].gasLimit : GAS_SCHEDULE.defaultLimit,
  };
}

/** 注册表摘要：供节点间比对扩展状态是否一致 */
function registryDigest(reg) {
  return sm3(canonical({
    active: reg.active,
    versions: Object.keys(reg.versions).sort().map(k => ({
      key: k, engine: reg.versions[k].engine, codeHash: reg.versions[k].codeHash,
      status: reg.versions[k].status, activateAt: reg.versions[k].activateAt,
    })),
    results: reg.sandboxResults.length,
    gasTotal: gasSummary(reg).totalUsed,
    lifecycle: reg.lifecycle.length,
  }));
}

function registryView(reg) {
  return {
    active: reg.active,
    gas: gasSummary(reg),
    versions: Object.keys(reg.versions).map(k => {
      const v = reg.versions[k];
      return {
        key: k, name: v.name, version: v.version, engine: v.engine, codeHash: v.codeHash,
        status: v.status, registeredAt: v.registeredAt, activateAt: v.activateAt,
        frozenAt: v.frozenAt, note: v.note, hasCode: !!v.code,
      };
    }),
    lifecycle: reg.lifecycle,
    sandboxResults: reg.sandboxResults,
    digest: registryDigest(reg),
  };
}

module.exports = {
  BUILTIN_VERSION, BUILTIN_CODE_ID, VALID_STATUSES, VALID_ENGINES,
  MAX_WASM_BYTES, MAX_MEMORY_BYTES, GAS_SCHEDULE,
  codeHash, versionKey, emptyRegistry, activeVersion,
  buildDemoWasm, runWasmSandbox, estimateGas, wasmResourceProfile, gasSummary,
  validateGovernance, applyGovernance, applyContractCall,
  registryDigest, registryView,
};
