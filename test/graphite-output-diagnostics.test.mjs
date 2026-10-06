import assert from 'node:assert/strict';
import test from 'node:test';
import { observeGraphiteOutput, assertDirectGraphiteOutput, verifyGraphiteCase } from '../scripts/graphite-output-diagnostics.mjs';

const clean = { directTargets: 1, outputSnapshots: 0, outputReadbacks: 0 };
test('qualification retains split native output counters and restores stderr forwarding', () => {
  const chunks = [];
  const stream = { write(chunk) { chunks.push(chunk); return true; } };
  const original = stream.write;
  const finish = observeGraphiteOutput(stream);
  stream.write('officeGraphiteFrame {"frameId":1}\nofficeGraphite directTargets=1 outputSnap');
  stream.write(Buffer.from('shots=0 outputReadbacks=0\r\n'));
  const samples = finish();
  assert.equal(stream.write, original);
  assert.equal(chunks.length, 2);
  assert.deepEqual(samples, [clean]);
  assertDirectGraphiteOutput(samples);
});

test('qualification fails without observed external output and on any final snapshot or readback', () => {
  assert.throws(() => assertDirectGraphiteOutput([]), /No Graphite output counters/);
  assert.throws(() => assertDirectGraphiteOutput([{ ...clean, directTargets: 0 }]), /No external Graphite target/);
  assert.throws(() => assertDirectGraphiteOutput([clean, { ...clean, outputSnapshots: 1 }]), /final-target snapshot/);
  assert.throws(() => assertDirectGraphiteOutput([clean, { ...clean, outputReadbacks: 1 }]), /final-target CPU readback/);
});

test('incomplete and malformed diagnostic records cannot qualify shared output', () => {
  for (const line of ['officeGraphite directTargets=1', 'officeGraphite directTargets=1\n', 'officeGraphite directTargets=nan\n']) {
    const stream = { write() { return true; } };
    const original = stream.write;
    const finish = observeGraphiteOutput(stream);
    stream.write(line);
    assert.throws(finish);
    assert.equal(stream.write, original);
  }
});

test('recorded Graphite failure causes stay out of the numeric output counters', () => {
  const chunks = [];
  const stream = { write(chunk) { chunks.push(chunk); return true; } };
  const finish = observeGraphiteOutput(stream);
  stream.write('officeGraphiteFailure: WebGPU device lost (destroyed): device removed\n');
  stream.write('officeGraphite directTargets=1 outputSnapshots=0 outputReadbacks=0\n');
  assert.deepEqual(finish(), [clean]);
  assert.equal(chunks.length, 2);
});

test('failed rendering retains its original error alongside missing output counters', async () => {
  const original = new Error('producer initialization failed');
  await assert.rejects(verifyGraphiteCase(() => { throw original; }, () => assertDirectGraphiteOutput([])), error => {
    assert(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0], original);
    assert.match(error.errors[1].message, /No Graphite output counters/);
    return true;
  });
  await assert.rejects(verifyGraphiteCase(() => { throw original; }, () => assertDirectGraphiteOutput([clean])), error => error === original);
  await assert.rejects(verifyGraphiteCase(() => {}, () => assertDirectGraphiteOutput([])), /No Graphite output counters/);
  await verifyGraphiteCase(() => {}, () => assertDirectGraphiteOutput([clean]));
});
