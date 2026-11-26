/**
 * macOS listener input larger than its receive buffer. The kernel destroys a Mach message that does not fit, and the
 * listener skips it like any message of another shape: the channel keeps serving its connected producer and refuses a
 * later candidate as busy, without a `failed` event.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openChannel, scratch, signalPrefix, signalled, startProducer } from './backlog-harness.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sender = join(scratch, 'listener-oversize');
if (process.platform === 'darwin') {
  const build = spawnSync('clang++', ['-arch', process.arch === 'x64' ? 'x86_64' : 'arm64', '-std=c++17',
    join(root, 'test/listener-oversize.cc'), '-o', sender], { cwd: scratch, encoding: 'utf8', timeout: 120000 });
  assert.equal(build.error, undefined, String(build.error));
  assert.equal(build.status, 0, build.stdout + build.stderr);
}

test('an oversized Mach message to the listener leaves the channel and its producer working', {
  skip: process.platform !== 'darwin' && 'the listener receives Mach messages only on macOS',
}, async t => {
  const channel = openChannel(t);
  const holding = signalPrefix();
  startProducer(t, channel.receiver.tx, 'produce', { after: 'hold', 'hold-ms': 30000, signal: holding });
  await channel.waitFor('the first connection', events => events.some(event => event.type === 'connected'), 20000);

  const sent = spawnSync(sender, [channel.receiver.tx], { encoding: 'utf8', timeout: 20000 });
  assert.equal(sent.status, 0, sent.stderr);

  // The listener reads its port in order, so refusing this later candidate as busy shows that it read the oversized
  // message and kept serving the channel.
  startProducer(t, channel.receiver.tx, 'produce', { 'timeout-ms': 5000 });
  await channel.waitFor('a busy refusal', events => events.some(event => event.type === 'rejected'), 20000);
  assert.ok(channel.events.some(event => event.type === 'rejected' && event.text === 'channel-busy'), JSON.stringify(channel.events));
  assert.deepEqual(channel.events.filter(event => event.type === 'failed' || event.type === 'disconnected'), []);
  assert.equal(signalled(holding, 'closed'), false);
});
