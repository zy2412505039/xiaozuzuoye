/**
 * 纯前端 SM3 实现（GB/T 32905-2016），输入 UTF-8 字符串，输出 64 位 hex。
 * 用途：让浏览器在本地仅凭 leaf + proof[] 重算 Merkle 根，
 * 无需信任后端返回的 verified 字段，实现"能证明"而非"能查"。
 * 与链端 Node crypto.createHash('sm3').update(str,'utf8') 语义完全一致。
 */
const IV = [
  0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600,
  0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e,
];

function rotl(x, n) {
  const r = n % 32;
  if (r === 0) return x >>> 0;
  return ((x << r) | (x >>> (32 - r))) >>> 0;
}
const T = (j) => (j < 16 ? 0x79cc4519 : 0x7a879d8a);
const FF = (j, x, y, z) => (j < 16 ? (x ^ y ^ z) : ((x & y) | (x & z) | (y & z))) >>> 0;
const GG = (j, x, y, z) => (j < 16 ? (x ^ y ^ z) : ((x & y) | (~x & z))) >>> 0;
const P0 = (x) => (x ^ rotl(x, 9) ^ rotl(x, 17)) >>> 0;
const P1 = (x) => (x ^ rotl(x, 15) ^ rotl(x, 23)) >>> 0;

function compress(V, block) {
  const W = new Uint32Array(68);
  for (let i = 0; i < 16; i++) {
    W[i] = ((block[i * 4] << 24) | (block[i * 4 + 1] << 16) |
      (block[i * 4 + 2] << 8) | block[i * 4 + 3]) >>> 0;
  }
  for (let j = 16; j < 68; j++) {
    W[j] = (P1(W[j - 16] ^ W[j - 9] ^ rotl(W[j - 3], 15)) ^ rotl(W[j - 13], 7) ^ W[j - 6]) >>> 0;
  }
  const W1 = new Uint32Array(64);
  for (let j = 0; j < 64; j++) W1[j] = (W[j] ^ W[j + 4]) >>> 0;

  let [a, b, c, d, e, f, g, h] = V;
  for (let j = 0; j < 64; j++) {
    const ss1 = rotl((rotl(a, 12) + e + rotl(T(j), j)) >>> 0, 7);
    const ss2 = (ss1 ^ rotl(a, 12)) >>> 0;
    const tt1 = (FF(j, a, b, c) + d + ss2 + W1[j]) >>> 0;
    const tt2 = (GG(j, e, f, g) + h + ss1 + W[j]) >>> 0;
    d = c; c = rotl(b, 9); b = a; a = tt1;
    h = g; g = rotl(f, 19); f = e; e = P0(tt2);
  }
  return [V[0] ^ a, V[1] ^ b, V[2] ^ c, V[3] ^ d, V[4] ^ e, V[5] ^ f, V[6] ^ g, V[7] ^ h]
    .map(x => x >>> 0);
}

export function sm3(message) {
  const bytes = new TextEncoder().encode(String(message));
  const len = bytes.length;
  const bitLen = len * 8;
  let total = len + 1;
  while (total % 64 !== 56) total++;
  const padded = new Uint8Array(total + 8);
  padded.set(bytes);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(total, Math.floor(bitLen / 0x100000000));
  dv.setUint32(total + 4, bitLen >>> 0);
  let V = IV.slice();
  for (let i = 0; i < padded.length; i += 64) V = compress(V, padded.subarray(i, i + 64));
  return V.map(x => x.toString(16).padStart(8, '0')).join('');
}

/** 用 leaf + proof[] 本地重算 Merkle 根并与区块头中的根比对 */
export function verifyMerkleProof(leaf, proof, root) {
  if (!leaf || !Array.isArray(proof) || !root) return false;
  let h = leaf;
  for (const step of proof) {
    h = step.position === 'left' ? sm3(step.hash + h) : sm3(h + step.hash);
  }
  return h === root;
}
