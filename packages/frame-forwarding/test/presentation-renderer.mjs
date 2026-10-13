/** Actual browser presentation and lease ownership through the sandboxed bridge. */
import { FrameForwardingFrameDisplay } from '@deepseek-ai/libreoffice-kit/frame-forwarding/browser';
void (async () => {
  const display = await FrameForwardingFrameDisplay.create('canvas2d', canvas => document.body.replaceChildren(canvas));
  display.setGeneration(1);
  let held;
  window.fixture.onFrame(lease => {
    if (lease.metadata.frameId === 3) {
      held = lease;
      window.fixture.revoke();
      window.fixture.report({ held: 3 });
      return;
    }
    void (async () => {
      if (!await display.present(lease)) throw new Error('Current frame was not presented');
      const capture = await display.capture({ version: 1, width: 32, height: 32, deviceScaleFactor: 1, visible: true });
      window.fixture.report({ frameId: capture.metadata.frameId, png: [...new Uint8Array(await capture.image.arrayBuffer())] });
    })().catch(error => window.fixture.report({ error: error.stack }));
  });
  window.finishPresentation = async () => {
    held?.release(); held?.release();
    await display.dispose();
  };
  window.fixture.report({ ready: true });
})().catch(error => window.fixture.report({ error: error.stack }));
