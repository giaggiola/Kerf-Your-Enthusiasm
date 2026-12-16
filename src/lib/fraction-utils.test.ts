import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateBoardFeet, calculateFraction, calculateShelfSpacing,
  calculateTaperAngle, solveTriangle, toFraction,
} from './fraction-utils';

test('board feet convert the length from feet, including the default price example', () => {
  assert.equal(calculateBoardFeet(1, 12, 1), 1);
  assert.equal(calculateBoardFeet(1, 6, 8), 4);
  assert.equal(calculateBoardFeet(1, 6, 8) * 8, 32);
  assert.equal(calculateBoardFeet(1.5, 8, 10), 10);
});

test('nearest thirty-second carries, reduces and never yields negative zero', () => {
  for (const [n, expected] of [[0.999, '1'], [2.999, '3'], [-2.999, '-3'], [-0.001, '0'],
    [0.125, '1/8'], [-0.75, '-3/4'], [2.47, '2 15/32'], [NaN, '—']] as const)
    assert.equal(toFraction(n), expected);
});

test('mixed numbers and invalid fraction operations', () => {
  const state = { w1: -1, n1: 1, d1: 2, op: '+' as const, w2: 0, n2: 1, d2: 4 };
  assert.equal(calculateFraction(state), -1.25);
  assert.equal(calculateFraction({ ...state, op: '-' }), -1.75);
  assert.equal(calculateFraction({ ...state, op: '×' }), -0.375);
  assert.equal(calculateFraction({ ...state, op: '÷' }), -6);
  assert.ok(Number.isNaN(calculateFraction({ ...state, op: '÷', n2: 0 })));
  assert.ok(Number.isNaN(calculateFraction({ ...state, d1: 0 })));
  assert.ok(Number.isNaN(calculateFraction({ ...state, n1: 0.5 })));
});

test('all four triangle modes agree and degenerate dimensions are rejected', () => {
  const triangle = solveTriangle('rise-run', 3, 4, 0, 0)!;
  assert.equal(triangle.hyp, 5);
  for (const mode of ['angle-run', 'angle-rise', 'angle-hyp'] as const) {
    const result = solveTriangle(mode, 3, 4, triangle.angle, 5)!;
    assert.ok(Math.abs(result.hyp - 5) < 1e-10);
    assert.ok(Math.abs(result.rise - 3) < 1e-10);
    assert.ok(Math.abs(result.run - 4) < 1e-10);
  }
  assert.equal(solveTriangle('angle-rise', 1, 0, 0, 0), null);
  assert.equal(solveTriangle('angle-run', 0, 1, 90, 0), null);
  assert.equal(solveTriangle('rise-run', 0, 0, 0, 0), null);
  assert.ok(Number.isNaN(calculateTaperAngle(1, 2, 0)));
});

test('shelf spacing leaves one more opening than shelves', () => {
  assert.equal(calculateShelfSpacing(32, 2, 1), 10);
  for (const count of [-1, 1.5, 32]) assert.ok(Number.isNaN(calculateShelfSpacing(32, count, 1)));
});
