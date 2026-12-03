/** 不等距的正交格点及它们的面积口径。 */
export class InputError extends Error {}

export function need(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InputError(message);
}

export function number(raw: unknown, label: string, low = -1e8, high = 1e8) {
  need(typeof raw === 'number' && Number.isFinite(raw) && low <= raw && raw <= high,
    label + ' 超出有限数值范围');
  return raw;
}

export function integer(raw: unknown, label: string, low: number, high: number) {
  const value = number(raw, label, low, high);
  need(Number.isSafeInteger(value), label + ' 须为整数');
  return value;
}

export function object(raw: unknown, required: readonly string[], optional: readonly string[] = []) {
  need(typeof raw === 'object' && raw !== null && !Array.isArray(raw), '应提供对象');
  const out = raw as Record<string, unknown>;
  need(required.every(key => Object.hasOwn(out, key)), '缺少字段 ' + required.filter(k => !Object.hasOwn(out, k)));
  need(Object.keys(out).every(key => required.includes(key) || optional.includes(key)), '存在未声明字段');
  return out;
}

export function list<T>(raw: unknown, label: string, low: number, high: number,
  convert: (value: unknown, index: number) => T) {
  need(Array.isArray(raw) && low <= raw.length && raw.length <= high, label + ' 长度无效');
  return Array.from(raw, convert);
}

export function text(raw: unknown, label: string) {
  need(typeof raw === 'string' && /^[\p{L}\p{N}_-]{1,60}$/u.test(raw), label + ' 编号无效');
  return raw;
}

export function flag(raw: unknown, label: string) {
  need(typeof raw === 'boolean', label + ' 须为布尔值');
  return raw;
}

export function vector(raw: unknown, label: string, size: number, low: number, high: number) {
  return Float64Array.from(list(raw, label, size, size, val => number(val, label, low, high)));
}

function borders(raw: unknown, name: string) {
  const values = list(raw, name, 2, 1001, v => number(v, name));
  for (let i = 1; i < values.length; i++) {
    need(values[i] - values[i - 1] >= 1e-5, name + ' 必须严格递增且网格宽度不得小于 0.00001');
  }
  return Object.freeze(values);
}

export interface Rect { x0: number; y0: number; x1: number; y1: number }
export function rect(raw: unknown): Rect {
  const values = list(raw, '矩形', 4, 4, value => number(value, '矩形坐标'));
  const [x0,y0,x1,y1] = values;
  need(x1 > x0 && y1 > y0, '矩形面积须大于零');
  return {x0,y0,x1,y1};
}

export function area(r: Rect) {
  return (r.x1-r.x0) * (r.y1-r.y0);
}

export function shared(a: Rect, b: Rect) {
  return Math.max(0, Math.min(a.x1,b.x1)-Math.max(a.x0,b.x0)) *
    Math.max(0, Math.min(a.y1,b.y1)-Math.max(a.y0,b.y0));
}

export function total(values: ArrayLike<number>) {
  let sum = 0;
  let correction = 0;
  for (let i = 0; i < values.length; i++) {
    const y = values[i] - correction;
    const t = sum + y;
    correction = (t - sum) - y;
    sum = t;
  }
  return sum;
}

function bound(axis: readonly number[], point: number, includeEqual: boolean) {
  let lo = 0;
  let hi = axis.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (axis[mid] < point || (includeEqual && axis[mid] === point)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class Mesh {
  readonly x: readonly number[];
  readonly y: readonly number[];
  readonly width: number;
  readonly height: number;
  readonly size: number;

  constructor(x: unknown, y: unknown) {
    this.x = borders(x, '横轴边界');
    this.y = borders(y, '纵轴边界');
    this.width = this.x.length - 1;
    this.height = this.y.length - 1;
    this.size = this.width * this.height;
    need(this.size <= 40_000, '网格至多含 40000 格');
  }

  id(i: number, j: number) {
    return j * this.width + i;
  }

  at(k: number): Rect {
    need(Number.isInteger(k) && 0 <= k && k < this.size, '网格索引超界');
    const i = k % this.width;
    const j = Math.floor(k / this.width);
    return {x0:this.x[i], x1:this.x[i+1], y0:this.y[j], y1:this.y[j+1]};
  }

  *overlap(box: Rect) {
    const y0 = Math.max(0, bound(this.y,box.y0,true)-1);
    const y1 = Math.min(this.height,bound(this.y,box.y1,false));
    const x0 = Math.max(0, bound(this.x,box.x0,true)-1);
    const x1 = Math.min(this.width,bound(this.x,box.x1,false));
    for (let j=y0;j<y1;j++) {
      for (let i=x0;i<x1;i++) {
        const n = this.id(i,j);
        const intersection = shared(box,this.at(n));
        if (intersection > 0) yield {n, intersection};
      }
    }
  }

  document() {
    return {x:this.x,y:this.y};
  }
}

export function translate(box: Rect, dx: number, dy: number): Rect {
  return {x0:box.x0+dx,x1:box.x1+dx,y0:box.y0+dy,y1:box.y1+dy};
}
