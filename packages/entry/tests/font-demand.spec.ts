import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as fontkit from 'fontkit'
import type { Font, FontCollection } from 'fontkit'
import { fontFileIdentity } from '../src/font-file-identity.ts'
import { SystemFontCatalog, type FontFace } from '../src/fonts.ts'

vi.mock('fontkit', async original => ({ ...await original<typeof import('fontkit')>() }))
const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('a collection is read and decoded once while fallback checks its different faces', () => {
  const root = mkdtempSync(join(tmpdir(), 'kit-font-collection-'))
  roots.push(root)
  const path = join(root, 'font.ttc')
  writeFileSync(path, 'fixture')
  const latin = { postscriptName: 'Latin', hasGlyphForCodePoint: (point: number) => point === 65 } as Font
  const cjk = { postscriptName: 'CJK', hasGlyphForCodePoint: (point: number) => point === 0x4e2d } as Font
  const decode = vi.fn(() => [latin, cjk])
  const parse = vi.spyOn(fontkit, 'create').mockReturnValue({ get fonts() { return decode() } } as FontCollection)
  const faces: FontFace[] = ['Latin', 'CJK'].map((family, faceIndex) => ({ path,
    ...fontFileIdentity(statSync(path, { bigint: true })), faceIndex, family, style: 'Regular',
    aliases: [family.toLowerCase()], weight: 400, width: 5, italic: false, fixed: false, postscriptName: family }))
  const catalog = new SystemFontCatalog({ faces, fallbackFamilies: [] })
  const request = { family: 'Latin', style: '', weight: 5, italic: 0, width: 5, pitch: 0,
    language: '', codePoints: [65, 0x4e2d, 0x10ffff] }
  const result = catalog.match(request, new AbortController().signal)
  expect(result.fonts.map(face => face.path)).toEqual([path])
  expect(result.unresolvedCodePoints).toEqual([0x10ffff])
  expect(parse).toHaveBeenCalledTimes(1)
  expect(decode).toHaveBeenCalledTimes(1)
})

it('font matching queries document scalars without enumerating an entire font', () => {
  const root = mkdtempSync(join(tmpdir(), 'kit-font-demand-'))
  roots.push(root)
  const path = join(root, 'font.ttf')
  writeFileSync(path, 'fixture')
  const glyph = vi.fn((point: number) => point === 65 || point === 0x4e2d)
  const allCharacters = vi.fn(() => [65, 66, 67, 0x4e2d])
  const parsed = { postscriptName: 'Fixture', hasGlyphForCodePoint: glyph,
    get characterSet() { return allCharacters() } } as Font
  const parse = vi.spyOn(fontkit, 'create').mockReturnValue(parsed)
  const face: FontFace = { path, ...fontFileIdentity(statSync(path, { bigint: true })), faceIndex: 0,
    family: 'Fixture', style: 'Regular', aliases: ['fixture'], weight: 400, width: 5, italic: false,
    fixed: false, postscriptName: 'Fixture' }
  const catalog = new SystemFontCatalog({ faces: [face], fallbackFamilies: [] })
  const request = { family: 'Fixture', style: '', weight: 5, italic: 0, width: 5, pitch: 0, language: '' }
  const signal = new AbortController().signal
  expect(catalog.match({ ...request, codePoints: [65, 0x10ffff] }, signal)).toMatchObject({
    fonts: [{ family: 'Fixture' }], unresolvedCodePoints: [0x10ffff],
  })
  expect(allCharacters).not.toHaveBeenCalled()
  expect(glyph.mock.calls.flat()).toEqual([65, 0x10ffff])
  catalog.match({ ...request, codePoints: [65, 0x10ffff] }, signal)
  expect(parse).toHaveBeenCalledTimes(1)
  expect(catalog.match({ ...request, codePoints: [0x4e2d] }, signal).fonts).toHaveLength(1)
  expect(glyph.mock.calls.flat()).toEqual([65, 0x10ffff, 0x4e2d])
  glyph.mockImplementationOnce(() => { throw new Error('damaged cmap') })
  expect(catalog.match({ ...request, codePoints: [67] }, signal)).toMatchObject({ fonts: [], unresolvedCodePoints: [67] })
})
