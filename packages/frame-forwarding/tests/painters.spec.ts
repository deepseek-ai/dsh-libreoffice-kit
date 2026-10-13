// @vitest-environment jsdom
/** Backend initialization and texture reuse without driver-dependent timing. */
import { afterEach, expect, test, vi } from 'vitest'
import { createFrameForwardingFramePainter } from '../browser/painters.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
function glCanvas(overrides: Partial<WebGL2RenderingContext> = {}) {
  const gl: Partial<WebGL2RenderingContext> = {
    VERTEX_SHADER: 0x8B31,
    FRAGMENT_SHADER: 0x8B30,
    COMPILE_STATUS: 0x8B81,
    LINK_STATUS: 0x8B82,
    TEXTURE_2D: 0x0DE1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    LINEAR: 0x2601,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    CLAMP_TO_EDGE: 0x812F,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    TRIANGLES: 4,
    NO_ERROR: 0,
    createShader: () => ({}),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: () => true,
    createProgram: () => ({}),
    createTexture: () => ({}),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: () => true,
    bindTexture: vi.fn(),
    texParameteri: vi.fn(),
    isContextLost: () => false,
    viewport: vi.fn(),
    useProgram: vi.fn(),
    texImage2D: vi.fn(),
    texSubImage2D: vi.fn(),
    drawArrays: vi.fn(),
    getError: () => 0,
    deleteShader: vi.fn(), deleteProgram: vi.fn(), deleteTexture: vi.fn(),
    ...overrides,
  }
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getContext').mockReturnValue(gl as WebGL2RenderingContext)
  return { gl, canvas }
}
function gpuCanvas() {
  const loss = Promise.withResolvers<GPUDeviceLostInfo>()
  const pass = { setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() }
  const encoder = { beginRenderPass: vi.fn(() => pass), finish: vi.fn(() => ({})) }
  const pipeline = { getBindGroupLayout: vi.fn(() => ({})) }
  const canvas = document.createElement('canvas')
  const context = Object.assign({} as GPUCanvasContext, {
    canvas,
    configure: vi.fn(), unconfigure: vi.fn(),
    getConfiguration: vi.fn(() => null),
    getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})) })),
  })
  const device = Object.assign({} as GPUDevice, {
    lost: loss.promise,
    createShaderModule: vi.fn(() => ({})),
    createRenderPipelineAsync: vi.fn(async () => pipeline),
    createSampler: vi.fn(() => ({})),
    pushErrorScope: vi.fn(),
    importExternalTexture: vi.fn(() => ({})),
    createBindGroup: vi.fn(() => ({})),
    createCommandEncoder: vi.fn(() => encoder),
    queue: { submit: vi.fn(), onSubmittedWorkDone: vi.fn(async () => {}) },
    popErrorScope: vi.fn<GPUDevice['popErrorScope']>(async () => null),
    destroy: vi.fn(),
  })
  const adapter = Object.assign({} as GPUAdapter, { requestDevice: vi.fn<GPUAdapter['requestDevice']>(async () => device) })
  const gpu = Object.assign({} as GPU, { requestAdapter: vi.fn<GPU['requestAdapter']>(async () => adapter), getPreferredCanvasFormat: vi.fn(() => 'bgra8unorm') })
  vi.stubGlobal('navigator', { gpu })
  vi.spyOn(canvas, 'getContext').mockReturnValue(context)
  return { canvas, context, device, gpu, adapter, loss, pass, encoder, pipeline }
}
test('WebGL allocates texture storage only on resize', async () => {
  const f = glCanvas(); const painter = await createFrameForwardingFramePainter('webgl2', () => f.canvas)
  await painter.paint({ displayWidth: 512, displayHeight: 512 } as VideoFrame)
  await painter.paint({ displayWidth: 512, displayHeight: 512 } as VideoFrame)
  expect(f.gl.texImage2D).toHaveBeenCalledOnce(); expect(f.gl.texSubImage2D).toHaveBeenCalledTimes(2)
  await painter.paint({ displayWidth: 1024, displayHeight: 1024 } as VideoFrame)
  expect(f.gl.texImage2D).toHaveBeenCalledTimes(2)
  painter.dispose(); expect(f.gl.deleteTexture).toHaveBeenCalledOnce()
})
test('automatic presentation uses Canvas2D without requesting a separate GPU', async () => {
  vi.stubGlobal('navigator', { gpu: { requestAdapter: async () => null } })
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getContext').mockReturnValue({ drawImage: vi.fn() } as Partial<CanvasRenderingContext2D> as CanvasRenderingContext2D)
  const make = vi.fn(() => canvas)
  const painter = await createFrameForwardingFramePainter('auto', make)
  expect(painter.backend).toBe('canvas2d'); expect(painter.canvas).toBe(canvas); expect(make).toHaveBeenCalledOnce()
  painter.dispose()
})
test('Canvas2D reads the borrowed frame without ImageData allocation', async () => {
  const context: Partial<CanvasRenderingContext2D> = { clearRect: vi.fn(), drawImage: vi.fn() }
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getContext').mockReturnValue(context as CanvasRenderingContext2D)
  const painter = await createFrameForwardingFramePainter('canvas2d', () => canvas)
  const frame = { displayWidth: 128, displayHeight: 256 } as VideoFrame
  await painter.paint(frame); expect(context.drawImage).toHaveBeenCalledWith(frame, 0, 0)
  expect(canvas.width).toBe(128); expect(canvas.height).toBe(256)
  painter.dispose(); await expect(painter.paint(frame)).rejects.toThrow('disposed')
})
test('Canvas2D reports an unavailable context and allocates a default canvas', async () => {
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getContext').mockReturnValue(null)
  await expect(createFrameForwardingFramePainter('canvas2d', () => canvas)).rejects.toThrow('Canvas2D is unavailable')
  const context: Partial<CanvasRenderingContext2D> = { clearRect: vi.fn(), drawImage: vi.fn() }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as CanvasRenderingContext2D)
  const painter = await createFrameForwardingFramePainter('canvas2d')
  expect(painter.canvas).toBeInstanceOf(HTMLCanvasElement)
  painter.dispose()
})
test('WebGPU paints ordered external textures and configures only when resized', async () => {
  const f = gpuCanvas()
  const painter = await createFrameForwardingFramePainter('webgpu', () => f.canvas)
  const frame = { displayWidth: 80, displayHeight: 60 } as VideoFrame
  await painter.paint(frame); await painter.paint(frame)
  expect(f.context.configure).toHaveBeenCalledOnce()
  expect(f.device.importExternalTexture).toHaveBeenCalledWith({ source: frame, colorSpace: 'srgb' })
  expect(f.pass.draw).toHaveBeenCalledTimes(2)
  expect(f.device.queue.submit).toHaveBeenCalledTimes(2)
  await painter.paint({ displayWidth: 100, displayHeight: 60 } as VideoFrame)
  expect(f.context.configure).toHaveBeenCalledTimes(2)
  painter.dispose()
  expect(f.context.unconfigure).toHaveBeenCalledOnce()
  expect(f.device.destroy).toHaveBeenCalledOnce()
  await expect(painter.paint(frame)).rejects.toThrow('device lost')
})
test('WebGPU reports initialization and scoped frame failures', async () => {
  await expect(createFrameForwardingFramePainter('webgpu', () => document.createElement('canvas'))).rejects.toThrow('WebGPU is unavailable')
  const noAdapter = gpuCanvas(); noAdapter.gpu.requestAdapter.mockResolvedValueOnce(null)
  await expect(createFrameForwardingFramePainter('webgpu', () => noAdapter.canvas)).rejects.toThrow('adapter is unavailable')
  const noCanvas = gpuCanvas(); vi.spyOn(noCanvas.canvas, 'getContext').mockReturnValue(null)
  await expect(createFrameForwardingFramePainter('webgpu', () => noCanvas.canvas)).rejects.toThrow('canvas is unavailable')
  expect(noCanvas.device.destroy).toHaveBeenCalledOnce()
  const pipeline = gpuCanvas(); pipeline.device.createRenderPipelineAsync.mockRejectedValueOnce(new Error('pipeline failed'))
  await expect(createFrameForwardingFramePainter('webgpu', () => pipeline.canvas)).rejects.toThrow('pipeline failed')
  expect(pipeline.device.destroy).toHaveBeenCalledOnce()
  const scope = gpuCanvas(); scope.device.popErrorScope.mockResolvedValueOnce({ message: 'invalid texture' })
  const painter = await createFrameForwardingFramePainter('webgpu', () => scope.canvas)
  await expect(painter.paint({ displayWidth: 2, displayHeight: 2 } as VideoFrame)).rejects.toThrow('invalid texture')
  painter.dispose()
})
test('WebGPU detects a device lost while a frame is submitted', async () => {
  const f = gpuCanvas()
  const submitted = Promise.withResolvers<undefined>()
  f.device.queue.onSubmittedWorkDone.mockReturnValueOnce(submitted.promise)
  const painter = await createFrameForwardingFramePainter('webgpu', () => f.canvas)
  const pending = expect(painter.paint({ displayWidth: 2, displayHeight: 2 } as VideoFrame)).rejects.toThrow('device lost')
  f.loss.resolve({ reason: 'destroyed', message: 'lost' })
  submitted.resolve(undefined)
  await pending
  painter.dispose()
})
test('WebGL rejects allocation and shader failures with cleanup', async () => {
  const absent = document.createElement('canvas'); vi.spyOn(absent, 'getContext').mockReturnValue(null)
  await expect(createFrameForwardingFramePainter('webgl2', () => absent)).rejects.toThrow('WebGL2 is unavailable')
  const noShader = glCanvas({ createShader: () => null })
  await expect(createFrameForwardingFramePainter('webgl2', () => noShader.canvas)).rejects.toThrow('shader allocation failed')
  const badShader = glCanvas({ getShaderParameter: () => false, getShaderInfoLog: () => null })
  await expect(createFrameForwardingFramePainter('webgl2', () => badShader.canvas)).rejects.toThrow('shader compilation failed')
  expect(badShader.gl.deleteShader).toHaveBeenCalledOnce()
  const shaderLog = glCanvas({ getShaderParameter: () => false, getShaderInfoLog: () => 'compile error' })
  await expect(createFrameForwardingFramePainter('webgl2', () => shaderLog.canvas)).rejects.toThrow('compile error')
  const noProgram = glCanvas({ createProgram: vi.fn().mockReturnValue(null) })
  await expect(createFrameForwardingFramePainter('webgl2', () => noProgram.canvas)).rejects.toThrow('WebGL allocation failed')
  const noTexture = glCanvas({ createTexture: vi.fn().mockReturnValue(null) })
  await expect(createFrameForwardingFramePainter('webgl2', () => noTexture.canvas)).rejects.toThrow('WebGL allocation failed')
  const link = glCanvas({ getProgramParameter: () => false })
  await expect(createFrameForwardingFramePainter('webgl2', () => link.canvas)).rejects.toThrow('program link failed')
  expect(link.gl.deleteProgram).toHaveBeenCalledOnce()
})
test('WebGL rejects lost contexts and failed uploads after drawing', async () => {
  const lost = glCanvas({ isContextLost: () => true })
  const lostPainter = await createFrameForwardingFramePainter('webgl2', () => lost.canvas)
  await expect(lostPainter.paint({ displayWidth: 2, displayHeight: 2 } as VideoFrame)).rejects.toThrow('context unavailable')
  lostPainter.dispose()
  const uploaded = glCanvas({ getError: () => 1 })
  const uploadPainter = await createFrameForwardingFramePainter('webgl2', () => uploaded.canvas)
  await expect(uploadPainter.paint({ displayWidth: 2, displayHeight: 2 } as VideoFrame)).rejects.toThrow('frame upload failed')
  uploadPainter.dispose()
  await expect(uploadPainter.paint({ displayWidth: 2, displayHeight: 2 } as VideoFrame)).rejects.toThrow('context unavailable')
})
test('an explicit GPU backend preserves its initialization failure', async () => {
  const f = gpuCanvas()
  f.gpu.requestAdapter.mockRejectedValueOnce('adapter exploded')
  await expect(createFrameForwardingFramePainter('webgpu', () => f.canvas)).rejects.toBe('adapter exploded')
})
