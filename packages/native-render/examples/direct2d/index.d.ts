import type { NativeRenderEngine } from '../../index.js';
/** Create an opaque Direct2D factory; device creation occurs on the producer worker.
 * @param preference - high, low, or a hexadecimal high:low adapter LUID.
 * @param scene - Animated vectors or a projected cube; defaults to vectors.
 * @returns Factory retained by createProducer until native teardown completes.
 */
export function createEngine(preference: string, scene?: 'vectors' | 'cube'): NativeRenderEngine;
