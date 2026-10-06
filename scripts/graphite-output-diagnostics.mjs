/** Collect forwarded native counters in standalone qualification processes. */
import assert from 'node:assert/strict';

/** Observe complete counter lines without changing diagnostic forwarding. */
export function observeGraphiteOutput(stream = process.stderr) {
  const write = stream.write;
  const lines = [];
  let pending = '';
  stream.write = function (chunk, ...arguments_) {
    pending += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const complete = pending.split('\n');
    pending = complete.pop();
    for (const line of complete) if (line.startsWith('officeGraphite ')) lines.push(line.replace(/\r$/, ''));
    return write.call(this, chunk, ...arguments_);
  };
  return () => {
    stream.write = write;
    assert.equal(pending, '', 'Native diagnostic output must end in a complete line');
    return lines.map(line => {
      assert.match(line, /^officeGraphite (?:[A-Za-z]+=\d+ ?)+$/, 'Malformed Graphite output counters');
      const counters = Object.fromEntries([...line.matchAll(/([A-Za-z]+)=(\d+)/g)].map(([, key, value]) => [key, Number(value)]));
      for (const key of ['directTargets', 'outputSnapshots', 'outputReadbacks'])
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
