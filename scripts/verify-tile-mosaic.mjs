/** Compare a four-tile viewport with one render of the same document rectangle. */
import assert from 'node:assert/strict';

/** Reject repeated or displaced regions while retaining raster edge-rounding metrics. */
export function compareTileMosaic(mosaic, whole) {
  assert.equal(mosaic.length, whole.length, 'Mosaic and full viewport dimensions differ');
  assert(whole.length > 0 && whole.length % 4 === 0, 'Expected complete viewport pixels');
  let absoluteDifference = 0, differentChannels = 0, largeDifferences = 0;
  for (let index = 0; index < whole.length; ++index) {
    const difference = Math.abs(mosaic[index] - whole[index]);
    absoluteDifference += difference;
    differentChannels += Number(difference > 1);
    largeDifferences += Number(difference > 16);
  }
  const meanAbsoluteChannelDifference = absoluteDifference / whole.length;
  const largeDifferenceFraction = largeDifferences / whole.length;
  assert(meanAbsoluteChannelDifference <= 0.1 && largeDifferenceFraction <= 0.001,
    `Tile mosaic differs from the full viewport: mean=${meanAbsoluteChannelDifference}, largeFraction=${largeDifferenceFraction}`);
  return { differentChannels, meanAbsoluteChannelDifference, largeDifferenceFraction };
}

/** Paint a 2×2 viewport at one scale and retain both images for visual inspection. */
export async function renderTileMosaic(paint, edge, twips) {
  const whole = await paint({ x: 0, y: 0, width: twips * 2, height: twips * 2, pixelWidth: edge * 2, pixelHeight: edge * 2 });
  assert.equal(whole.length, edge * edge * 16);
  const mosaic = Buffer.alloc(whole.length);
  for (let row = 0; row < 2; ++row) for (let column = 0; column < 2; ++column) {
    const tile = await paint({ x: column * twips, y: row * twips, width: twips, height: twips, pixelWidth: edge, pixelHeight: edge });
    assert.equal(tile.length, edge * edge * 4);
    for (let y = 0; y < edge; ++y)
      mosaic.set(tile.subarray(y * edge * 4, (y + 1) * edge * 4), ((row * edge + y) * edge * 2 + column * edge) * 4);
  }
  return { whole, mosaic };
}
