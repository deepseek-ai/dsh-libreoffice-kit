import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTileMosaic, renderTileMosaic } from '../scripts/verify-tile-mosaic.mjs';

test('viewport comparison rejects repeated tile origins at normal and Retina scales', async () => {
  for (const edge of [32, 64]) {
    const paint = async ({ x, y, pixelWidth, pixelHeight }) => {
      const pixels = Buffer.alloc(pixelWidth * pixelHeight * 4);
      for (let row = 0; row < pixelHeight; ++row) for (let column = 0; column < pixelWidth; ++column) {
        const offset = (row * pixelWidth + column) * 4;
        pixels[offset] = (x + column) % 256;
        pixels[offset + 1] = (y + row) % 256;
        pixels[offset + 3] = 255;
      }
      return pixels;
    };
    const good = await renderTileMosaic(paint, edge, edge);
    assert.equal(compareTileMosaic(good.mosaic, good.whole).differentChannels, 0);
    const repeated = await renderTileMosaic(geometry => paint({ ...geometry, x: geometry.x * 0.75, y: geometry.y * 0.75 }), edge, edge);
    assert.throws(() => compareTileMosaic(repeated.mosaic, repeated.whole), /Tile mosaic differs/);
  }
});
