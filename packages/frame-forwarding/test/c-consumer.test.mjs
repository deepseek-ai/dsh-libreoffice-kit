/** A separately compiled C client links the distributed C++ archive and exchanges control messages. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBudget, createReceiver, packageRoot } from './sdk-fixture.mjs';

test('a C consumer links the static SDK and closes after a bidirectional exchange', { timeout: 30000 }, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'kit-render-c-consumer-'));
  let receiver, child, done;
  t.after(async () => {
    try {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      if (done) await done;
    } finally {
      try { if (receiver) await receiver.close(); }
      finally { await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    }
  });
  const source = join(temporary, 'consumer.c'), object = join(temporary, 'consumer.obj');
  const executable = join(temporary, process.platform === 'win32' ? 'consumer.exe' : 'consumer');
  await writeFile(source, `#include "dsh_frame_forwarding.h"
#include "dsh_frame_forwarding_engine.h"
#include <string.h>
int main(int argc, char** argv) {
  char error[256] = {0};
  dsh_frame_forwarding_connect_options options = {0}; options.timeout_ms = 10000;
  if (argc != 2 || sizeof(dsh_frame_forwarding_engine_v2) <= sizeof(dsh_frame_forwarding_engine_v1)) return 2;
  dsh_frame_forwarding_client* client = dsh_frame_forwarding_connect_with_options(argv[1], &options, error, sizeof(error));
  if (!client) return 3;
  int result = 4;
  if (dsh_frame_forwarding_send(client, "from-c")) {
    dsh_frame_forwarding_event event = {0};
    int polled = 0;
    /* A poll may return 0 before its timeout; keep polling until the reply or a failure. */
    for (int attempt = 0; attempt < 100 && polled == 0; ++attempt) polled = dsh_frame_forwarding_poll(client, 100, &event);
    if (polled == 1 && strcmp(event.text, "from-node") == 0) result = 0;
  }
  dsh_frame_forwarding_close(client); return result;
}
`);
  const windows = process.platform === 'win32';
  const include = join(packageRoot, 'include');
  const library = join(packageRoot, 'prebuilds', `${process.platform}-${process.arch}`, windows ? 'dsh_frame_forwarding_sdk.lib' : 'libdsh_frame_forwarding_sdk.a');
  const commands = windows
    ? [['cl', ['/nologo', '/TC', '/std:c11', '/MD', '/c', '/I' + include, source, '/Fo' + object]],
      ['cl', ['/nologo', '/MD', object, library, '/Fe' + executable, '/link', 'd3d11.lib', 'dxgi.lib', 'advapi32.lib']]]
    : [['clang', ['-arch', process.arch === 'x64' ? 'x86_64' : 'arm64', '-std=c11', '-I' + include, '-c', source, '-o', object]],
      ['clang++', ['-arch', process.arch === 'x64' ? 'x86_64' : 'arm64', object, library, '-framework', 'IOSurface', '-framework', 'CoreFoundation', '-lbsm', '-o', executable]]];
  for (const [command, args] of commands) {
    const build = spawnSync(command, args, { cwd: temporary, encoding: 'utf8', timeout: 10000, windowsHide: true });
    assert.ifError(build.error); assert.equal(build.signal, null); assert.equal(build.status, 0, build.stdout + build.stderr);
  }
  let resolveMessage;
  const received = new Promise(resolve => { resolveMessage = resolve; });
  receiver = createReceiver({ maxFrames: 1, maxBytes: 65536, budget: createBudget(65536),
    displayAdapter: windows ? '0:1' : null, readbackTimeoutMs: 10000 }, event => {
    if (event.type === 'message') { resolveMessage(event.text); receiver.send(event.connectionId, 'from-node'); }
  });
  child = spawn(executable, [receiver.tx], { stdio: 'pipe', windowsHide: true });
  done = once(child, 'exit'); void done.catch(() => {});
  assert.equal(await received, 'from-c');
  assert.deepEqual(await done, [0, null]);
});
