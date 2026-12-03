import assert from 'node:assert/strict';

export function close(a:number,b:number, epsilon=1e-10) {
  assert.ok(Math.abs(a-b)<=epsilon*Math.max(1,Math.abs(a),Math.abs(b)),
    `实际 ${a}，期望 ${b}`);
}
