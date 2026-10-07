/** Collect forwarded native counters in standalone qualification processes. */
import assert from 'node:assert/strict';

/** Observe complete counter lines without changing diagnostic forwarding. */
export function observeGraphiteOutput(stream = process.stderr, backend = 'graphite') {
  assert(['graphite', 'ganesh'].includes(backend), 'Unknown GPU backend');
  const prefix = backend === 'ganesh' ? 'officeGanesh' : 'officeGraphite';
  const write = stream.write;
  const lines = [];
  let pending = '';
  stream.write = function (chunk, ...arguments_) {
    pending += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const complete = pending.split('\n');
    pending = complete.pop();
    for (const line of complete) if (line.startsWith(`${prefix} `)) lines.push(line.replace(/\r$/, ''));
    return write.call(this, chunk, ...arguments_);
  };
  return () => {
    stream.write = write;
    assert.equal(pending, '', 'Native diagnostic output must end in a complete line');
    return lines.map(line => {
      assert.match(line, new RegExp(`^${prefix} (?:[A-Za-z]+=\\d+ ?)+$`), 'Malformed Graphite output counters');
      const counters = Object.fromEntries([...line.matchAll(/([A-Za-z]+)=(\d+)/g)].map(([, key, value]) => [key, Number(value)]));
      for (const key of (backend === 'ganesh' ? ['gpuCopies', 'outputReadbacks', 'outputBitmapExtractions'] : ['directTargets', 'outputSnapshots', 'outputReadbacks']))
        assert(Number.isSafeInteger(counters[key]), `Missing or invalid Graphite counter: ${key}`);
      return counters;
    });
  };
}

/** Every sampled final target must avoid snapshot copying and CPU readback. */
export function assertDirectGraphiteOutput(samples) {
  assert(samples.length > 0, 'No Graphite output counters were reported');
  assert(samples.some(sample => sample.directTargets > 0), 'No external Graphite target was observed');
  for (const sample of samples) {
    assert.equal(sample.outputSnapshots, 0, 'Shared output performed a final-target snapshot');
    assert.equal(sample.outputReadbacks, 0, 'Shared output performed a final-target CPU readback');
  }
}

/** Preserve the rendering failure when cleanup or output-counter validation also fails. */
export async function verifyGraphiteCase(render, finish) {
  const failures = [];
  try { await render(); }
  catch (error) { failures.push(error); }
  try { await finish(); }
  catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Graphite rendering and final verification failed');
}

/** Ganesh may copy GPU snapshots, but never reads its final output surface on the CPU. */
export function assertGaneshOutput(samples) {
  assert(samples.length > 0, 'No Ganesh output counters were reported');
  assert(samples.some(sample => sample.gpuCopies > 0), 'No Ganesh shared-image GPU copy was observed');
  for (const sample of samples) {
    assert.equal(sample.outputReadbacks, 0, 'Shared Ganesh output performed a final-target CPU readback');
    assert.equal(sample.outputBitmapExtractions, 0, 'Shared Ganesh output extracted a final-target bitmap');
  }
}

/** Compare shared output with the same backend's CPU tile response.
 * Ganesh uses the VCL Mitchell sampler on GPU; its CPU Retina reference can round
 * RGB by one byte value. Alpha and Graphite output remain byte-exact.
 */
export function compareSharedPixels(shared, reference, backend) {
  assert(['ganesh', 'graphite'].includes(backend), 'Unknown GPU backend');
  assert.equal(shared.length, reference.length, 'Shared and reference byte lengths differ');
  assert(shared.length > 0 && shared.length % 4 === 0, 'Expected complete BGRA pixels');
  let differentPixels = 0, absoluteDifference = 0, maxChannelDifference = 0;
  for (let offset = 0; offset < shared.length; offset += 4) {
    let changed = false;
    for (let channel = 0; channel < 4; ++channel) {
      const difference = Math.abs(shared[offset + channel] - reference[offset + channel]);
      const limit = backend === 'ganesh' && channel !== 3 ? 1 : 0;
      assert(difference <= limit, `${backend} shared/CPU difference ${difference} exceeds ${limit} at byte ${offset + channel}`);
      absoluteDifference += difference;
      maxChannelDifference = Math.max(maxChannelDifference, difference);
      changed ||= difference !== 0;
    }
    differentPixels += Number(changed);
  }
  return { byteExact: differentPixels === 0, differentPixels, maxChannelDifference,
    meanAbsoluteChannelDifference: absoluteDifference / shared.length };
}

/** Native Ganesh and Raster can round Calc's document extent within one 96-DPI pixel. */
export function compareReferenceGeometry(shared, reference, backend) {
  assert(['ganesh', 'graphite'].includes(backend), 'Unknown GPU backend');
  const limitTwips = backend === 'ganesh' ? 15 : 0;
  const delta = { width: reference.width - shared.width, height: reference.height - shared.height };
  assert(Math.abs(delta.width) <= limitTwips && Math.abs(delta.height) <= limitTwips,
    `Independent Raster geometry differs by more than ${limitTwips} twips`);
  return { shared: { width: shared.width, height: shared.height },
    reference: { width: reference.width, height: reference.height }, delta, limitTwips };
}
