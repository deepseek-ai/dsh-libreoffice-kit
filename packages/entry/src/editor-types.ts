/** Native editor operations use document twips (1/1440 inch) and physical output pixels. */
export type OfficeFormat = 'docx' | 'xlsx' | 'pptx'

/** Direct commands never open LibreOffice dialogs. Values use the documented UNO argument names. */
export type EditorCommand = 'Undo' | 'Redo' | 'Bold' | 'Italic' | 'Underline' | 'CharFontName' | 'FontHeight'
  | 'LeftPara' | 'CenterPara' | 'RightPara' | 'JustifyPara' | 'DefaultBullet' | 'DefaultNumbering'
  | 'ULSpacing' | 'SelectAll' | 'GoToStartOfDoc' | 'GoToEndOfDoc' | 'GoToCell'
  | 'DuplicatePage' | 'InsertPage' | 'DeletePage' | 'Cut' | 'Copy' | 'Delete'
  | 'InsertRowsBefore' | 'InsertColumnsBefore' | 'DeleteRows' | 'DeleteColumns'

/** Typed UNO scalar arguments for commands that require a value. */
export type EditorArguments = Readonly<Record<string, { readonly type: 'string' | 'boolean' | 'long' | 'short' | 'float'; readonly value: string | number | boolean }>>

/** Input is ordered with edits and snapshots; key codes follow LibreOfficeKit's VCL key constants. */
export type EditorInput =
  | { readonly op: 'mouse'; readonly type: 0 | 1 | 2; readonly x: number; readonly y: number; readonly count: number; readonly buttons: number; readonly modifiers: number }
  | { readonly op: 'key'; readonly type: 0 | 1; readonly character: number; readonly key: number }
  | { readonly op: 'composition'; readonly type: 0 | 2; readonly text: string }
  | { readonly op: 'paste'; readonly mime: 'text/plain;charset=utf-8' | 'text/html'; readonly text: string }

/** Document region in twips. */
export interface EditorRectangle { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** A tile may target a slide without changing the active view or its selection. */
export interface EditorPaintRectangle extends EditorRectangle {
  /** Zero-based presentation part; omitted for the active view or Writer page coordinates. */
  readonly part?: number
}

/** Pixel/twip scale and actual visible document area. */
export interface EditorViewport extends EditorRectangle {
  readonly pixelSize: number
  readonly twipSize: number
}

/** A fresh document geometry query, including sheets or slides. */
export interface EditorInfo {
  readonly documentType: 'text' | 'spreadsheet' | 'presentation'
  readonly width: number
  readonly height: number
  readonly part: number
  readonly rectangles: string
  readonly parts: readonly { readonly index: number; readonly name: string }[]
  /** Backend the native engine is actually drawing with; `raster` is the explicit fallback. */
  readonly renderBackend: 'raster' | 'ganesh' | 'graphite'
}

/** Tightly packed, non-premultiplied RGBA pixels. Each result owns a buffer that later renders never reuse. */
export interface EditorPixels {
  readonly pixels: Uint8Array
  readonly width: number
  readonly height: number
  readonly revision: number
  readonly part?: number
  readonly ended?: boolean
}

/** Native callbacks remain transient and are never document contents or durable session events. */
export type EditorEvent =
  | { readonly kind: 'callback'; readonly type: number; readonly payload: string }
  | { readonly kind: 'revision'; readonly revision: number }
  | { readonly kind: 'presentation'; readonly part: number; readonly ended: boolean }
  | { readonly kind: 'failure'; readonly error: Error }

/** Playback controls apply to the current in-memory document, while content input is suspended. */
export type PresentationControl =
  | { readonly action: 'start'; readonly pixelWidth: number; readonly pixelHeight: number; readonly part: number }
  | { readonly action: 'resize'; readonly pixelWidth: number; readonly pixelHeight: number }
  | { readonly action: 'next' | 'previous' | 'stop' }
  | { readonly action: 'pause'; readonly paused: boolean }
  | { readonly action: 'goto'; readonly part: number }
  | { readonly action: 'stream'; readonly enabled: true; readonly requestId: string; readonly generation: number; readonly frameRate: number }
  | { readonly action: 'stream'; readonly enabled: false; readonly requestId: string; readonly generation: number }
