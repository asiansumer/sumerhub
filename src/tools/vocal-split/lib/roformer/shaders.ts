// All matrices are row-major. Dense layers and both attention products use
// the same 64 x 64 tiled kernel. The z dispatch dimension indexes heads.
const header = `
struct Args { a: vec4u, b: vec4u };
@group(0) @binding(0) var<uniform> p: Args;
`;

export const multiply = header + `
@group(0) @binding(1) var<storage, read> x: array<vec4f>;
@group(0) @binding(2) var<storage, read> w: array<vec4f>;
@group(0) @binding(3) var<storage, read> bias: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> y: array<vec4f>;
var<workgroup> lhs: array<vec4f, 256>;
var<workgroup> rhs: array<vec4f, 256>;

fn activate(v: vec4f) -> vec4f {
  if (p.a.w == 2u) { return tanh(v); }
  if (p.a.w == 1u) {
    // GELU via the Abramowitz-Stegun approximation to erf.
    let z = abs(v) * 0.70710678118;
    let t = 1.0 / (1.0 + 0.3275911 * z);
    let poly = ((((1.061405429*t - 1.453152027)*t + 1.421413741)*t - 0.284496736)*t + 0.254829592)*t;
    return 0.5*v*(1.0 + sign(v)*(1.0 - poly*exp(-z*z)));
  }
  return v;
}

@compute @workgroup_size(16,16)
fn main(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_id) l: vec3u,
        @builtin(local_invocation_index) id: u32) {
  let m = p.a.x;
  let k = p.a.y;
  let n4 = p.a.z / 4u;
  let i = g.y*64u + id/4u;
  let j = g.x*16u + l.x;
  let baseX = (p.b.x + g.z*m*k)/4u;
  let baseW = g.z*k*n4;
  let baseY = p.b.y/4u + g.z*m*n4;
  var s0 = vec4f(0); var s1 = vec4f(0); var s2 = vec4f(0); var s3 = vec4f(0);
  for (var a = 0u; a < k; a += 16u) {
    let h = a/4u + id%4u;
    lhs[id] = vec4f(0);
    rhs[id] = vec4f(0);
    if (i < m && h < k/4u) { lhs[id] = x[baseX + i*(k/4u) + h]; }
    if (j < n4 && a+l.y < k) { rhs[id] = w[baseW + (a+l.y)*n4 + j]; }
    workgroupBarrier();
    for (var d=0u; d<16u; d++) {
      let b = rhs[d*16u+l.x];
      let off = l.y*4u+d/4u;
      s0 += lhs[off][d%4u]*b;
      s1 += lhs[off+64u][d%4u]*b;
      s2 += lhs[off+128u][d%4u]*b;
      s3 += lhs[off+192u][d%4u]*b;
    }
    workgroupBarrier();
  }
  let r = g.y*64u + l.y;
  if (j >= n4 || r >= m) { return; }
  let c = bias[j];
  let o = baseY + r*n4 + j;
  y[o] = activate(s0 + c);
  if (r+16u < m) { y[o+16u*n4] = activate(s1 + c); }
  if (r+32u < m) { y[o+32u*n4] = activate(s2 + c); }
  if (r+48u < m) { y[o+48u*n4] = activate(s3 + c); }
}
`;

// One workgroup per 384-element vector. Mode 1 keeps the skip connection,
// 2 swaps the time and band axes, 3 additionally applies the final unit norm.
export const norm = header + `
@group(0) @binding(1) var<storage, read> x: array<vec4f>;
@group(0) @binding(2) var<storage, read> add: array<vec4f>;
@group(0) @binding(3) var<storage, read> gamma: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> skip: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> y: array<vec4f>;
var<workgroup> tmp: array<f32,128>;

fn normalize384(v: vec4f, id: u32) -> vec4f {
  tmp[id] = dot(v,v);
  workgroupBarrier();
  for (var d = 64u; d > 0u; d /= 2u) {
    if (id < d) { tmp[id] += tmp[id+d]; }
    workgroupBarrier();
  }
  let scale = sqrt(384.0) / max(sqrt(tmp[0]), 1e-12);
  workgroupBarrier();
  return v * scale;
}
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_index) id: u32) {
  let r = g.x;
  let mode = p.a.x;
  var v = vec4f(0);
  if (id < 96u) {
    v = x[(p.a.y + r)*96u+id];
    if (mode != 0u) { v += add[r*96u+id]; }
    if (mode == 1u) { skip[r*96u+id] = v; }
  }
  v = normalize384(v,id);
  if (id < 96u) { v *= gamma[id]; }
  if (mode == 3u) { v = normalize384(v,id); }
  if (id < 96u) {
    var row = r;
    if (mode >= 2u) { row = (r%p.a.z)*p.a.w + (r/p.a.z) + p.b.x; }
    y[row*96u+id] = v;
  }
}
`;

// Split the QKV projection into eight 64-channel heads, rotate adjacent
// pairs in Q and K, and zero pad the sequence to a multiple of four.
export const rotary = header + `
@group(0) @binding(1) var<storage, read> x: array<vec2f>;
@group(0) @binding(2) var<storage, read> angles: array<vec2f>;
@group(0) @binding(3) var<storage, read_write> q: array<vec2f>;
@group(0) @binding(4) var<storage, read_write> kt: array<f32>;
@group(0) @binding(5) var<storage, read_write> v: array<vec2f>;

fn rotate(z: vec2f, cs: vec2f) -> vec2f {
  return z*cs.x + vec2f(-z.y,z.x)*cs.y;
}
@compute @workgroup_size(32,8)
fn main(@builtin(global_invocation_id) g: vec3u) {
  let i = g.x; let t = g.y; let h = g.z;
  let padded = p.a.y;
  if (t >= padded) { return; }
  let dest = (h*padded+t)*32u+i;
  let keyDest = (h*64u+i*2u)*padded+t;
  var key = vec2f(0);
  if (t < p.a.x) {
    let src = ((h/8u)*p.a.x+t)*768u+(h%8u)*32u+i;
    let cs = angles[t*32u+i];
    q[dest] = rotate(x[src],cs);
    key = rotate(x[src+256u],cs);
    v[dest] = x[src+512u];
  } else {
    q[dest] = vec2f(0);
    v[dest] = vec2f(0);
  }
  kt[keyDest] = key.x;
  kt[keyDest+padded] = key.y;
}
`;

export const softmax = header + `
@group(0) @binding(1) var<storage, read_write> scores: array<f32>;
var<workgroup> tmp: array<f32,128>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_index) id: u32) {
  let row = (g.y*p.a.y + g.x)*p.a.y;
  var peak = -3.4e38;
  for (var i = id; i < p.a.x; i += 128u) { peak = max(peak, scores[row+i]); }
  tmp[id] = peak;
  workgroupBarrier();
  for (var d=64u; d>0u; d/=2u) {
    if (id < d) { tmp[id] = max(tmp[id],tmp[id+d]); }
    workgroupBarrier();
  }
  peak = tmp[0];
  workgroupBarrier();
  var sum = 0.0;
  for (var i = id; i < p.a.y; i += 128u) {
    let e = select(0.0, exp((scores[row+i]-peak)*0.125), i < p.a.x);
    scores[row+i] = e;
    sum += e;
  }
  tmp[id] = sum;
  workgroupBarrier();
  for (var d=64u; d>0u; d/=2u) {
    if (id < d) { tmp[id] += tmp[id+d]; }
    workgroupBarrier();
  }
  for (var i = id; i < p.a.x; i += 128u) { scores[row+i] /= tmp[0]; }
}
`;

export const merge = header + `
@group(0) @binding(1) var<storage, read> x: array<vec4f>;
@group(0) @binding(2) var<storage, read> gate: array<f32>;
@group(0) @binding(3) var<storage, read_write> y: array<vec4f>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_index) id: u32) {
  let h = id/16u;
  let src = ((g.x/p.a.x*8u+h)*p.a.y+g.x%p.a.x)*16u+id%16u;
  y[g.x*128u+id] = x[src] / (1.0 + exp(-gate[g.x*8u+h]));
}
`;
