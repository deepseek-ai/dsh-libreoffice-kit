import assert from 'node:assert/strict';
import test from 'node:test';
import { observeGraphiteOutput, assertDirectGraphiteOutput, assertGaneshOutput, compareSharedPixels, compareReferenceGeometry, verifyGraphiteCase } from '../scripts/graphite-output-diagnostics.mjs';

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

test('Ganesh qualification requires GPU copies and rejects final CPU readback', () => {
  const stream = { write() { return true; } };
  const finish = observeGraphiteOutput(stream, 'ganesh');
  stream.write('officeGraphite directTargets=1 outputSnapshots=0 outputReadbacks=0\n');
  stream.write('officeGanesh gpuCopies=2 outputReadbacks=0 outputBitmapExtractions=0\n');
  const samples = finish();
  assert.deepEqual(samples, [{ gpuCopies: 2, outputReadbacks: 0, outputBitmapExtractions: 0 }]);
  assertGaneshOutput(samples);
  assert.throws(() => assertGaneshOutput([]), /No Ganesh output counters/);
  assert.throws(() => assertGaneshOutput([{ gpuCopies: 0, outputReadbacks: 0, outputBitmapExtractions: 0 }]), /No Ganesh shared-image GPU copy/);
  assert.throws(() => assertGaneshOutput([{ gpuCopies: 1, outputReadbacks: 1, outputBitmapExtractions: 0 }]), /final-target CPU readback/);
  assert.throws(() => assertGaneshOutput([{ gpuCopies: 1, outputReadbacks: 0, outputBitmapExtractions: 1 }]), /final-target bitmap/);
});

test('shared pixel comparison bounds Ganesh and Graphite RGB rounding and preserves alpha', () => {
  const reference = Buffer.from([10, 20, 30, 255, 0, 0, 0, 255]);
  assert(compareSharedPixels(reference, reference, 'ganesh').byteExact);
  assert(compareSharedPixels(reference, reference, 'graphite').byteExact);
  assert.deepEqual(compareSharedPixels(Buffer.from([11, 19, 30, 255, 0, 0, 0, 255]), reference, 'ganesh'),
    { byteExact: false, differentPixels: 1, maxChannelDifference: 1, meanAbsoluteChannelDifference: 0.25 });
  assert.throws(() => compareSharedPixels(Buffer.from([12, 20, 30, 255, 0, 0, 0, 255]), reference, 'ganesh'), /difference 2 exceeds 1/);
  assert.throws(() => compareSharedPixels(Buffer.from([10, 20, 30, 254, 0, 0, 0, 255]), reference, 'ganesh'), /difference 1 exceeds 0/);
  assert.deepEqual(compareSharedPixels(Buffer.from([10, 19, 30, 255, 0, 0, 0, 255]), reference, 'graphite'),
    { byteExact: false, differentPixels: 1, maxChannelDifference: 1, meanAbsoluteChannelDifference: 0.125 });
  assert.throws(() => compareSharedPixels(Buffer.from([12, 20, 30, 255, 0, 0, 0, 255]), reference, 'graphite'), /difference 2 exceeds 1/);
  assert.throws(() => compareSharedPixels(Buffer.from([10, 20, 30, 254, 0, 0, 0, 255]), reference, 'graphite'), /difference 1 exceeds 0/);
  assert.throws(() => compareSharedPixels(reference.subarray(1), reference, 'ganesh'), /byte lengths differ/);
});

test('independent Raster geometry allows only subpixel native rounding for Ganesh', () => {
  const native = { width: 41848, height: 15015 };
  assert.equal(compareReferenceGeometry(native, { ...native, width: 41851 }, 'ganesh').delta.width, 3);
  assert.equal(compareReferenceGeometry(native, native, 'graphite').delta.width, 0);
  assert.throws(() => compareReferenceGeometry(native, { ...native, width: native.width + 16 }, 'ganesh'), /more than 15 twips/);
  assert.throws(() => compareReferenceGeometry(native, { ...native, height: native.height + 16 }, 'ganesh'), /more than 15 twips/);
  assert.throws(() => compareReferenceGeometry(native, { ...native, width: native.width + 1 }, 'graphite'), /more than 0 twips/);
});
