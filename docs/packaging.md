# Packaging

Package manifests name the public mirror [`deepseek-ai/dsh-libreoffice-kit`](https://github.com/deepseek-ai/dsh-libreoffice-kit) as `repository` and `homepage`, because npm provenance requires `repository.url` to name the publishing repository and only the mirror's publications carry provenance. The packer copies source manifests unchanged into disposable staging directories; source manifests and executable payload modes remain unchanged.

The engine family distributes `@deepseek-ai/libreoffice-kit-*` tarballs through npm and GitHub Releases. The Node API [`@deepseek-ai/libreoffice-kit`](../packages/entry/README.md) has API version `0.2.5`; `ENGINE_VERSION` reports this API version and `ENGINE_VERSIONS` pins each compatible engine version independently. Its optional macOS/Windows ARM64/x64 and glibc Linux ARM64/x64 engine dependencies use `workspace:*`; pnpm packing records exact engine versions. The WASM engine is not an adapter dependency. Application builders prepare authenticated downloads through the [build and qualification guide](building.md), override these versions with verified local installation tarballs, and bundle the engines. For public npm publication, `release:prepare-npm` derives audited standard npm archives from the same qualified candidate; see [public preparation](building.md). Runtime conversion performs no download or compilation and needs no GitHub credential. All packages require Node.js >=22.19.

Koffi 3.1.1 is optional and supplies the Windows Office worker pipes. Normal installation selects its matching prebuilt binary; SDK-only `--omit=optional` installs neither Koffi nor Office engines. Candidate qualification runs normal lifecycle scripts with only Node and the platform shell available to install scripts, using local archive overrides without promoting optional dependencies.

The 0.2.5 Node API ships the published 0.2.4 engines: macOS and Windows ARM64/x64, both Linux glibc engines, and the portable WASM engine. `retained-engines.json` pins each published archive, so this adapter release rebuilds, reattaches and republishes no engine. Engine versions are pinned independently; an adapter-only change does not establish qualification of any engine bytes.

The preview declares `darwin-arm64`, `darwin-x64`, `linux-arm64-glibc`, `linux-x64-glibc`, `win32-arm64`, and `win32-x64` as adapter optional dependencies, plus the shared WASM engine, which is released but installed only on request. A normal installation therefore downloads at most one engine: the matching native package, or nothing when the host has no declared native target (for example musl Linux, Linux ARM32, FreeBSD, or Windows ia32). A complete release candidate declares all seven engines; one whose engine bytes are unchanged carries them as pinned registry references instead of new archives. Linux ARM64 support is preliminary. The [previous CI build](https://github.com/deepseek-harness/libreoffice-kit/actions/runs/45762201299) compiled successfully but crashed on ordinary documents. The engine must be rebuilt with the UNO instruction-cache fix and qualified for conversion and rendering on ARM64 before release.

Development archives may contain a subset of engine tarballs. Offline verification installs the candidate's staged Node API tarball; a rehearsal without one packs the adapter that `pnpm run build:adapter` already produced and fails when that build is missing. Normal installation preserves optional dependencies and never installs WASM. Native qualification asserts that WASM is absent from the default installation; WASM qualification, and Linux rehearsals that exercise both engines, add the release's exact WASM archive as an explicit consumer dependency. Pack the Node API with `pnpm run build:adapter --pack <candidate>` after packing engines. Publication includes that exact tarball and binds it to every host receipt.

There is exactly one WASM package per version. It declares no npm `os`, `cpu`, or `libc` restriction, so it installs on any host, without `--force`, when a consumer depends on it directly:

```sh
npm install @deepseek-ai/libreoffice-kit-wasm@0.2.4
```

The version must equal `ENGINE_VERSIONS.wasm`. The adapter uses an installed WASM engine only when no native engine is usable: the host has no native target, the native package is not installed, or the host glibc is below the native engine's minimum. Without WASM those hosts report `unavailable` with an error naming this install command. Hosts that install WASM receive identical loader, `.wasm`, and resource-data bytes. The complete preview release contains one shared WASM tarball and six native tarballs. Verification on multiple hosts installs that same candidate without rebuilding it.

The `linux-x64-glibc` and `linux-arm64-glibc` engines are built in architecture-specific manylinux_2_28 containers (AlmaLinux 8, glibc 2.28). Each records `engine.glibcMinimum: "2.28"`. Its C++ runtime is linked statically, so the host needs only glibc 2.28 or newer and zlib. Linux engines are qualified for conversion and rendering only: `discoverRuntime().nativePreview` is false and `openDocument()` rejects. The helper has no Skia Graphite or Ganesh backend and no shared-texture transport; its frame-forwarding entry points report `frame-forwarding-unavailable`.

Public candidates preserve matching source recipes, patches and license notices. The build recipe records the organization vendor and normalized build paths; publication gates scan the final archive contents before any upload. A privacy failure requires a new candidate and fresh qualification when its contents change.

## Download and installation archives

Engine Release assets use `.tar.xz`. Each XZ-compressed outer tar contains exactly one regular file, `package.tar`: the unchanged npm package tar before gzip compression. The release record stores `file`, `bytes`, and `sha256` for the transfer, plus `install: { file, bytes, sha256 }` for that inner tar. The install filename is the transfer filename without `.xz`. The Node API remains a conventional `.tgz`.

Preparation requires system `tar` with XZ support. It verifies the transfer size and SHA-256, rejects any envelope containing additional members, streams `package.tar` into a private file, and verifies its independent size and SHA-256 before installation. npm and pnpm install the prepared plain `.tar`; a frozen lockfile therefore does not depend on the host's gzip encoder. Application distribution may gzip that verified tar during its build and record the resulting archive hash. Runtime conversion has no XZ decoder or archive preparation step. Download bytes, installation tar bytes, and unpacked file bytes are different measurements.

WASM packaging removes named desktop resources from `dsoffice.data`, preserving every retained byte and metadata attribute while rebuilding offsets and total size. The compiled module remains unchanged; the loader references the packaged `dsoffice` asset names. Original compilation hashes and the packaging recipe are both recorded; [the WASM recipe](../engine/wasm-source/README.md) defines when compilation is required.

## Loader manifest, schema version 1

Every engine package exports `./prebuilds.json` and `./package.json`. Resolve `@deepseek-ai/libreoffice-kit-<platform>/prebuilds.json` relative to the adapter package. Its containing directory is the engine package root. All manifest file paths use `/` and are relative to that directory, never the current working directory or a source checkout. The Node API exports built ESM `./lib/index.js`, ships a separate ESM `./lib/worker.js`, and emits declarations under `./lib/types/`.

The native build recipe identifiers are `darwin-arm64`, `darwin-x64`, `linux-x64-glibc`, `linux-arm64-glibc`, `win32-x64`, and `win32-arm64`. Linux packages declare matching npm `libc` metadata. Non-glibc Linux hosts never guess a native ABI. Every host prefers a compatible installed native package and otherwise selects WASM when the consumer installed it; without WASM, a host with no usable native engine reports `unavailable`. A target without a native package, including musl Linux and Linux ARM32, needs the manually installed WASM engine. A Linux native engine below its recorded glibc minimum also selects WASM when it is installed. An installed package with an invalid manifest, missing files, a wrong architecture, or an unusable engine is an error and must not silently fall back.

Native manifest fields:

```json
{
  "schemaVersion": 1,
  "version": "0.2.4",
  "platform": "darwin-arm64",
  "status": "unbuilt",
  "engine": {
    "kind": "native",
    "executable": "bin/dsoffice",
    "programDirectory": "program"
  },
  "files": {},
  "source": null,
  "licenses": []
}
```

Windows uses `bin/dsoffice.exe`; other native targets use `bin/dsoffice`. WASM assets use the `dsoffice` filename prefix. All native recipes link the bundled Core
libraries into the private helper as static archives, with generated UNO component
registration. macOS uses Mach-O dead stripping and exports `_main`; Intel also
exports UNO RTTI data required by its exception bridge's `dlsym` lookups. Hiding
that data causes ordinary caught UNO exceptions to escape document conversion.
ARM64 keeps only `_main`. Windows
removes Core and bundled-library DLL exports and uses `/Gy`, `/Gw`, `/OPT:REF` and
`/OPT:ICF`; Linux uses function/data sections, `--gc-sections` and `--exclude-libs=ALL`.
System libraries and frameworks remain dynamic, including the Windows CRT. Linux is the
exception for the GCC C++ runtime: the helper links `libstdc++` and `libgcc` statically,
so its host requirements are glibc and zlib only, and Linux staging rejects any ELF that
still needs `libstdc++.so.6` or `libgcc_s.so.1`.
`program/` preserves the installed resource layout. `programDirectory` is
`program/program` on Linux/Windows and
`program/LibreOfficeDev.app/Contents/Resources` on macOS. No system `soffice` is invoked.
Staging omits macOS's duplicate `MacOS/urelibs` build-tool alias.

Skia remains enabled on macOS/Windows; Linux retains its headless renderer. PDFium
and OpenSSL remain enabled. NSS and GPGME certificate/signature and OpenPGP services
are disabled. Windows retains its native MSCNG certificate backend. The static Windows helper omits
OS accessibility and OLE server registration services; document embedded-object
processing remains available. Linked archives
and unused standalone UNO, registry, URI and Windows scanner tools are omitted. Staging removes
autocorr, autotext, wordbook, shell assets and `palette/standard.sob`. UI layouts
use the allowlist in `engine/ui-resource-policy.mjs`, including information bars,
their action buttons, and selection menus required during document event dispatch;
adjacent drawing XML and other palettes remain. Static builds omit zxcvbn and password-strength bars,
while preserving password hashing, verification and policy checks. These policies
and all source patches enter the packaged receipts. Helper changes require relinking
Core with `build-native.mjs --resume`; standalone replacement is rejected.

Windows media playback uses a separately reference-counted MFPlay callback. The
UNO player detaches that callback before destruction, so queued media events
cannot access a deleted player. The Core patch is included in native source
receipts; Windows qualification covers media playback followed by document close
and Office renderer handoff.

All released native targets default to `-Oz` and ThinLTO; Windows uses clang-cl
and lld-link with an explicit target triple, including x64-to-ARM64 cross builds.
Build-host tools use the build machine's triple. WebP retains MSVC, and zlib
remains ordinary COFF for external projects that use the MSVC linker. These
exceptions are statically linked but are not LLVM bitcode.
`--optimization default|O2|Os|Oz` and `--lto` / `--no-lto` select comparison builds;
Windows `--msvc` selects the original MSVC policy for comparisons. Linux native
recipes for both architectures retain their existing compiler policy.
WASM uses `-Oz` at compile and link time and full LLVM LTO through Emscripten.
Its filesystem also drops autocorrection, autotext, wordbooks, default bitmap
textures, gallery/templates/wizards and desktop start/about/tip dialogs. It keeps
persistent-editor layouts, document colors, gradients and document filters.
Both engine families omit zxcvbn and password-strength meters; password policy
checks and document cryptography are retained. Skia remains enabled on macOS and
Windows. Use separate build directories for comparison configurations and keep
those options on resume. Recipe coverage is not a successful build; every target
requires matching-host qualification.

The repository owns the complete payload recipe. `engine/native/configure.mjs` disables desktop galleries, templates, icon themes, Base connectivity, scripting, extensions, and Impress remote control, PDF import, help indexing, curl, WebDAV, CMIS, and LDAP. `scripts/slim-native.mjs` removes named desktop resources, developer SDK tools, PDF-import data, Quick Look extensions, Spotlight importers, disabled help/network libraries, residual LDAP libraries, Basic and Python scripting resources, notebookbars, toolbars, menubars, and launchers, strips nonessential symbols while retaining dynamic exports, and restores and verifies macOS ad-hoc signatures. The static Linux recipe verifies the ELF system-library closure and does not acquire NSS, NSPR or SQLite runtime payloads. `sources/payload-shaping.json` records removed paths and byte counts; source and reuse checks reject different recorded component selections, staging scripts, or slimming scripts. Writer, Calc, Impress, their filters, fonts, locale resources, and redistribution notices remain available for conversion. Native and WASM builds retain PDFium for PDF graphics embedded in OOXML, including EMF multi-format comments; the owned configure patch permits that renderer without standalone PDF import filters. The WASM patch includes PDFium's existing portable Linux platform implementation, whose source already supports Emscripten, in the link.

Native staging removes `share/xslt/` together with `share/registry/xsltfilter.xcd` (under `Contents/Resources/` on macOS). These registrations cover Word 2003 XML, SpreadsheetML, UOF, DocBook, and XHTML; binary DOC/XLS/PPT, OOXML, and PDF export remain supported. Staging also removes `CREDITS.fodt` from the installation root or macOS resources. It copies dependency notices into `licenses/LibreOffice-third-party.html` before pruning an installation `LICENSE.html`; only byte-identical copies are removed. Missing or different retained notices leave the installation copy intact. Other license and notice files remain.

Windows staging removes `program/wizards/`, `program/program/wizards/`, `program/program/shlxthdl/`, `program/program/shell/`, intro images, named desktop launchers, MSI custom-action DLLs, ActiveX/SharePoint integrations, and .NET CLI bindings and configuration files. It also removes unused standalone scanner, UNO, registry and URI tools and the unused `libcrypto-3.dll` / `libssl-3.dll` pair. Excluded DLLs must be absent from `services.rdb`; a registered component rejects staging and requires Core reconfiguration. The private helper, required `.ini` files and resources remain. Static archives are omitted after final linkage. Component-selection and linkage changes require a rebuilt engine and fresh conversion qualification.

Linux glibc builds record `engine.glibcMinimum` as a numeric version such as `"2.28"`. Staging derives it from the highest GLIBC version dependency of every ELF in `bin/` and `program/`, after adding bundled libraries; exported version definitions do not contribute. `GLIBC_ABI_DT_RELR` requires glibc 2.36, and unknown GLIBC capability tags reject staging. The entry validates the native identity, required assets, and minimum before comparing Node's reported host glibc. Older manifests without this optional field remain readable but cannot select fallback by version. This check does not establish compatibility with every distribution or other C++ ABIs.

The WASM manifest uses `platform: "wasm"` and this `engine` object:

```json
{
  "kind": "wasm",
  "loader": "assets/dsoffice.cjs",
  "wasm": "assets/dsoffice.wasm",
  "data": "assets/dsoffice.data",
  "metadata": "assets/dsoffice.data.js.metadata",
  "programDirectory": "/instdir/program"
}
```

Only the WASM `programDirectory` is a virtual filesystem path. Its other paths resolve relative to the installed package. The Emscripten loader exports a CommonJS factory consumed from the Node worker.

Resolve either manifest to `{ backend, packageName, packageRoot, manifest, ...paths }`. Native `paths` are `{ executablePath, programDirectory }`; WASM `paths` are `{ loaderPath, wasmPath, dataPath, metadataPath, programDirectory }`. Every `*Path` and the native `programDirectory` is absolute. This is the single artifact descriptor consumed by the entry's native process or WASM worker implementation; packaging scripts do not own runtime selection.

## Engine package resolver for Electron applications

The adapter locates engine packages with ``require.resolve(`<name>/package.json`)`` from its own installation and contains no Electron or ASAR handling. Native helpers must be executed from real files, so an Electron application that archives `node_modules` into `app.asar` must unpack the engine packages and tell the adapter where the unpacked copies are. This follows `@vscode/ripgrep`, which exports only the packaged path and leaves the `node_modules.asar` → `node_modules.asar.unpacked` substitution to VS Code.

1. Unpack every engine package the application ships, native and, when the application depends on it, WASM. With electron-builder:

   ```json
   { "asarUnpack": ["**/node_modules/@deepseek-ai/libreoffice-kit-*/**"] }
   ```

   The pattern matches the engine packages (`libreoffice-kit-<target>`, `libreoffice-kit-wasm`) at any `node_modules` depth, but not the `@deepseek-ai/libreoffice-kit` Node API, which can stay archived. Other packagers have an equivalent unpack setting.

2. Resolve from the Node API's own location, as the default resolver does, and pass the resolver to every entry point that selects an engine:

   ```js
   import { readFile } from 'node:fs/promises'
   import { createRequire } from 'node:module'
   import { createConverter, discoverRuntime } from '@deepseek-ai/libreoffice-kit'
   import { openDocument } from '@deepseek-ai/libreoffice-kit/editor'

   const fromApp = createRequire(import.meta.url)
   const fromKit = createRequire(fromApp.resolve('@deepseek-ai/libreoffice-kit'))
   /** Resolve inside the archive, then read the unpacked copy beside it. */
   const resolveEnginePackage = name =>
     fromKit.resolve(`${name}/package.json`).replace(/\.asar(?=[\\/])/, '.asar.unpacked')
   const options = { resolveEnginePackage }

   const runtime = await discoverRuntime(options)
   const converter = await createConverter(options)
   try {
     await converter.render({ inputPath: '/path/to/input.docx', outputPath: '/path/to/output.pdf' })
   } finally { await converter.dispose() }

   if (runtime.nativePreview) {
     const editor = await openDocument({ format: 'docx', bytes: await readFile('/path/to/input.docx'), options })
     await editor.close()
   }
   ```

   `createConverterFactory(options)` accepts the same options. Paths outside an archive pass through unchanged, so the same resolver also works in development.

Resolver contract: it receives `@deepseek-ai/libreoffice-kit-<target>` for a host with a native target, then `@deepseek-ai/libreoffice-kit-wasm` if WASM is selected, and synchronously returns the absolute path of that package's `package.json`. `require.resolve` already throws an error with code `MODULE_NOT_FOUND` for an absent native package, which selects WASM. The same code for the WASM package reports that WASM is not installed; the adapter then rejects with an error naming the exact `npm install @deepseek-ai/libreoffice-kit-wasm@<version>` command, with the resolver's error as `cause`. A package that is archived but was not unpacked produces a path that does not exist; the adapter rejects and names the package and path instead of switching to WASM. Converters, factories, and `discoverRuntime()` report resolver failures as `unavailable` with the original error as `cause`; `openDocument()` rejects with the original error. The adapter does not probe its own installation for packages a caller resolver reports missing; to report an incomplete package, throw an error whose code is not `MODULE_NOT_FOUND`. Target selection, glibc floors, version pins, and asset validation are unchanged.

## Build receipts and redistribution

`status: "unbuilt"` records a target without a releasable payload. It is never installable or packable. A builder changes it to `"built"` only after staging real files. `files` maps every payload path in `bin/`, `program/`, `assets/`, `sources/`, and `licenses/` to its lowercase SHA-256 digest. Payload symlinks are rejected: staging must copy their content to preserve relocation. No unlisted payload file is allowed.

A built manifest has `source: { repository, revision, version, files }`: `repository` is an HTTPS source URL, `revision` is the full 40-character upstream commit, `version` is the LibreOffice version, and `files` is a nonempty list of packaged `sources/` paths containing the exact build recipe, shim, and patches. Every source path must also be hashed in the top-level `files` inventory. `licenses` is a nonempty list of `{ component, spdx, path }`, where `path` names a hashed text under `licenses/`. Include LibreOffice's MPL-2.0 notice and the license texts for every redistributed dependency and font. The engine builder owns source and license payloads; the entry's own license does not replace these notices.

The workspace resolves the Core URL from `.gitmodules` and the commit from the `engine/core` gitlink. Both engine packages export those values in hashed `sources/core-source.json`; the packaged pin reader uses this receipt when Git metadata is absent. Build scripts, including the WASM recipe under `sources/engine/wasm-source/`, preserve repository-relative paths. Consumers can fetch the exact upstream commit with the packaged checkout scripts without needing the superproject's `.git` directory.

Format/header unit fixtures are never release evidence. Release verification also requires real DOC, DOCX, XLS, XLSX, PPT and PPTX conversion smokes through a relocated offline installation on the corresponding host. No flag promotes fake headers or an `unbuilt` target into a release artifact.

Locally built or cross-compiled engines require installed conversion and editing tests on the matching target architecture. Verify payload hashes and corresponding source recipes before moving an engine to the qualification host; transferring an archive alone does not qualify its runtime behavior. See [building and qualification](building.md).

Windows ICU builds forward the owned C++ flags into their configure command, including `_CRT_USE_BUILTIN_OFFSETOF` for SDK headers used by both the target engine and its build tools.

Windows configure reports active antivirus software without writing EICAR test
files or requiring scanner exclusions. Antivirus protection remains enabled
during compilation.

## Native worker

Before LibreOffice initialization, Windows workers set `SAL_DISABLE_PRINTERLIST=1` and `SAL_DISABLE_DEFAULTPRINTER=1`. Conversion and editing use VCL's display-printer fallback for layout without consulting installed print queues. This process-local policy applies to direct helper calls and the Node adapter; system printer settings are unchanged.

The private `--operation probe-editor` diagnostic uses the input, program, profile, scratch, maximum-output-byte and image-resolution arguments from raster batches. Static desktop builds pump VCL events on the initialization thread and wait up to ten seconds for each `.uno:ReportWhenIdle` callback. The probe checks insertion or slide duplication, undo, redo, original-format export and reopen; Writer also checks stable page geometry at three viewport widths. It writes JSON observations to stdout and diagnostic files only in its caller-owned scratch directory. Exit 0 means the native editing checks completed; page layout must additionally pass the observation checks in `node --import tsx scripts/verify-native-editing.mjs <native-package> <output-parent>`. That script bounds each worker to 120 seconds, retains logs and PNGs, and returns failure for changed page geometry. The companion `--operation probe-slideshow` diagnostic captures a click-triggered fade through a fixed-size virtual-device SpriteCanvas at four points. The verification script checks the white initial state, an intermediate blended color and the blue endpoint, and rejects static endpoint substitution. These diagnostics do not expose a public editing API or qualify the full animation matrix.

Native macOS and non-headless Windows tile devices allocate their backing store at the requested pixel dimensions before rendering and bitmap readback. Both use a 96-DPI reference device with drawing enabled because document tile origins and scales are independent of the system display DPI. External LOK buffer binding remains specific to the headless device. macOS native frames follow the application's headless state, including when Ganesh draws on the GPU; opening a document or requesting a tile must not display a native document window.

Windows build tool provisioning identifies Visual Studio from the initialized MSVC developer environment on both x64 and ARM64 hosts. Visual Studio major versions 17 and 18 select the 2022 and 2026 Core toolchains. Windows ICU builds using Clang enable the Windows SDK builtin `offsetof` in both build-tool and target compilations.

Calc uses 96-DPI client pixels for native document coordinates, independently of the system display scale. Row and column header queries cover the requested document area at the client zoom, including after horizontal or vertical scrolling. With `LIBREOFFICE_RUNTIME_ENTRY` pointing to the built adapter, `node --test test/runtime-editor-headers.test.mjs` verifies viewport coverage and fixed row heights across zoom levels on native desktop platforms.

`pnpm test:fuzz:geometry` runs 32 generated Calc cases against the prepared native engine selected by `LIBREOFFICE_RUNTIME_ENTRY`; it skips without that variable or on non-desktop platforms. The cases vary row heights, column widths, hidden dimensions, zoom, horizontal and vertical offsets, viewport sizes, and render pixel ratios of 1 and 2. Assertions compare OOXML row heights with returned boundaries, require complete viewport coverage, sample known cell fill colors at header positions, and check geometry after a scroll/zoom round trip. Text-free fills keep the pixel checks independent of font antialiasing. Run these checks on macOS and Windows as part of matching-host qualification.

Set `LIBREOFFICE_GEOMETRY_RUNS` for longer runs. Failures shrink automatically and save `minimal.xlsx` plus `replay.json` under a unique `.build/geometry-fuzz/failure-*` directory; `LIBREOFFICE_GEOMETRY_ARTIFACTS` can select another parent. Replay the recorded `seed` and `path` through `LIBREOFFICE_GEOMETRY_SEED` and `LIBREOFFICE_GEOMETRY_PATH`. The report also records the generated dimensions and error. These tests use the host's actual display environment: rendering at DPR 2 does not simulate Windows display scaling, mixed monitors, Electron compositing, or GPU drivers. Run the corpus on those environments separately.

For example, in PowerShell with a built Windows engine:

```powershell
$env:LIBREOFFICE_RUNTIME_ENTRY = (Resolve-Path packages/entry/lib/index.js).Path
$env:LIBREOFFICE_GEOMETRY_RUNS = '100'
$env:LIBREOFFICE_GEOMETRY_SEED = '20260927'
pnpm test:fuzz:geometry
```

The private `--operation edit` stream uses protocol 4 and advertises `frameForwardingProtocol: 2`. Its duplicated output descriptor uses binary mode on Windows, preserving every header and pixel byte without CR/LF translation. Failed document loading retains the last LibreOffice error callback, including classification, kind, code and message. `OFFICE_LOAD_DIAGNOSTICS=1` additionally forwards loading callbacks and the start/completion stages for loading, editor initialization, paste and composition to stderr; it does not change rendering. Editor startup failures write diagnostics to stderr; stdout contains only editor frames so the owner reports the loading error on exit. The adapter requires both exact protocol versions before opening the document. Pixel replies declare `pixelFormat: "rgba-straight"` and contain tightly packed RGBA with non-premultiplied alpha. Native document tiles are normalized in place with Uint8ClampedArray-compatible rounding; slideshow output is already opaque RGBA. The adapter rejects pixel replies without this format. With `LIBREOFFICE_RUNTIME_ENTRY` pointing to the built adapter, `node --test test/runtime-editor-binary.test.mjs` verifies startup-error diagnostics, exact LF-, CR- and EOF-valued color channels, and consecutive reply framing on native desktop platforms. `node --test test/native-editor-pixels.test.mjs` compiles the normalizer on POSIX and compares all byte-channel/alpha combinations in both native channel orders.

The editor can attach an authenticated DSH frame-forwarding receiver and submit document tiles or animated frames through shared IOSurface (macOS) or D3D11 NT handles (Windows). Shared replies contain correlation and dimensions without pixel bytes on stdout; the receiver releases frames only after its display consumer has finished. The single source tree under `packages/frame-forwarding` contains the Electron-independent producer SDK and WebGPU adapter; its source hashes are included in redistributed engine receipts. The build never depends on a neighboring Harness checkout or compiles during installation. `renderBackend` selects the drawing path. `"auto"` and `"ganesh"` request Skia's Ganesh backend through `SAL_SKIA=metal|vulkan`; the Core init patch keeps the platform VCL plugin for those values instead of the headless bitmap plugin, so VCL does not force `RenderRaster`. Ganesh copies the final GPU image into the acquired SDK surface using Metal or Vulkan, without CPU pixel extraction. Windows imports the D3D11 texture on the existing Vulkan device and acquires/releases key 0 around the copy. Shared-image initialization probes a temporary texture before document loading. LibreOffice's own Vulkan driver denylist or a failed shared-image probe disables GPU output; `"auto"` then keeps raster rendering and reports the resolved backend, while `"ganesh"` rejects the open. With `renderBackend: "graphite"`, the editor creates a native Dawn context before document initialization and binds the final output `VirtualDevice` to each borrowed SDK `WGPUTexture`. The Graphite tile entry preserves normal paint bookkeeping while skipping final `GetBitmap` and CPU-buffer extraction. Slideshow output binds its final composition device and repaints each borrowed target completely. Raster mode retains CPU output and upload. Graphite can still upload bitmap assets or read pixels when a document feature explicitly requires a CPU bitmap.

LibreOfficeKit Calc editing preserves vertical alignment while text fits; over-height text starts at the cell top and retains edit-area growth and scrolling. Text, composition and formula commits recompute automatic row heights, including fonts assigned while a cell was empty. Explicit manual row heights remain fixed. The shared calculation applies to initial editing, viewport repositioning and print-twips messages; ordinary desktop LibreOffice and vertical Asian text retain their existing behavior.

### Graphite objects and frame ownership

WebGPU build receipts must cover every file declared by the current SDK source receipt except `LICENSE`, whose bytes are recorded among installed artifacts. This includes transitive `.inc` inputs when the source receipt declares them. Staging rejects missing, additional, or mismatched build-input hashes; a matching subset is insufficient.

The internal Graphite context exposes borrowed native `WGPUInstance`, `WGPUAdapter`, `WGPUDevice`, and `WGPUQueue` objects through `dsh::graphite::detail::DawnObjects` in `src/graphite-interop-internal.hxx`. This C++ header is distributed as build source and is not publicly installed. Each document process creates its own context independently of a display connection; none of these objects crosses a process boundary. Hardware Metal or D3D12 executes the producer's WebGPU work. Platform shared-image handles and the receiver protocol connect that producer to the display consumer. On Windows, the SDK reports its D3D11 device LUID to DSH. Matching adapters share the source texture directly; different known adapters use CPU readback and upload into a shared texture on Electron's adapter. An unknown display adapter uses CPU pixels. This display transport selection does not change the document rendering backend. Applications with an existing D3D11 device can pass it to `dsh_frame_forwarding_connect_with_device`; the SDK retains the device until the connection closes.

The C producer SDK, native WebGPU adapter and Node-API binding share `packages/frame-forwarding`. The Kit main package exports `./frame-forwarding`, `./frame-forwarding/sdk`, `./frame-forwarding/verify`. Separate `./frame-forwarding/browser`, `./frame-forwarding/electron`, and `./frame-forwarding/electron/preload` exports provide generic presentation without importing the Office entry; only the Electron-specific entries import Electron. It carries the complete macOS/Windows x64/ARM64 addon and producer-library set under `frame-forwarding/prebuilds/<platform>/`, plus the declared headers, sources, MIT license and third-party notices. SDK metadata and receipts use the Kit package version; the protocol version remains independent. There is no separate published SDK package or release tag. LibreOffice calls the C ABI directly. Importing the frame-forwarding subpath does not import the Office entry or start LibreOffice; installing the Kit package with `--omit=optional` supports SDK use without an Office engine. Normal Kit installation retains its platform engine selection. `dsh_frame_forwarding_connect_with_options` accepts a positive timeout and optional cancellation callback, including while waiting for receiver binding. `dsh_frame_forwarding_write_bgra_with_timeout` bounds Windows keyed-mutex acquisition before uploading. If an upload fails with completion uncertain, close the client without discarding or reusing that surface.

`dsh::graphite::detail::acquire()` borrows an exclusive BGRA8 premultiplied output texture when display credits permit. Graphite records drawing against that texture and submits its work before releasing renderer wrappers and calling `dsh::graphite::detail::publish()`. Windows imports the SDK texture with a keyed mutex using key 0. Dawn releases keyed access through its D3D12 command-submission path. Both platforms wait for submitted GPU writes before publication. Dawn's keyed-mutex acquisition can still block the CPU during queue submission. Publish or discard consumes texture access, including references retained by the producer; `dsh::graphite::detail::release_frame()` remains required. Failed shared access or device loss quarantines the allocation until its client closes. Callers serialize context operations and keep the client alive until every acquired frame is released. Rebuild the adapter with its matching C SDK: Windows keyed import requires textures allocated with `SHARED_KEYEDMUTEX`; it cannot use an older unkeyed producer library.

Dawn provides GPU resource validation, submission and completion; the SDK provides texture borrowing, cross-process publication, display credits and receiver release. A queue submission does not replace the receiver's notification that its display consumer has finished. Destroying a producer context does not revoke an image still held by the display consumer. Separate document producers retain separate contexts and input sequences while their receiver can enforce one combined display budget.

`graphiteCacheBytes` bounds the combined Graphite context/recorder caches and defaults to 128 MiB. Live or inflight GPU resources and SDK display textures are outside that cache budget. Display credits therefore do not bound all GPU memory used by a document.

Device loss retires the Graphite recorder on the VCL thread and reports the WebGPU device-lost reason and message with every later failure the backend rejects. The first recorded failure is the root cause; later submit, upload or cleanup failures do not replace it. Internal preview surfaces can be recreated as raster so the document remains exportable; public drawing and editing remain failed until the caller explicitly creates a replacement raster editor. Input rejected before mutation carries `reason: "device-lost"` and the last settled `appliedSequence`, without advancing the sequence or failing the control channel. The owner can reject unapplied input, wait for the accepted sequence and export. Other input failures remain terminal because partial application is possible. Keep the original document open if export or replacement initialization fails; snapshots preserve content, not undo history or active slideshow state.

`OFFICE_GRAPHITE_DIAGNOSTICS=1` forwards complete `officeGraphiteFrame` stderr records and numeric counters. Frame records correlate frame ID, request ID, generation and input sequence. Recorded failure causes print as `officeGraphiteFailure` stderr records, which stay native diagnostics and are never forwarded to the owner. `drawSubmitCpuMs` measures producer CPU wall time for drawing and recording/submission, not GPU execution time. `publishWaitMs` includes shared-access handoff, publication and lease release, plus the explicit GPU completion wait on macOS. The counters distinguish final-output snapshots/readbacks from internal bitmap work; zero final-output readbacks does not mean all Skia reads are absent. Diagnostics add no GPU synchronization or pixel readback. Receiver import and frontend composition require separate measurements.

Direct input is queued onto the document thread and acknowledged after LibreOffice applies it. Text commits use LibreOffice extended text input, preserving sequential typing, Unicode and the active cell or text-box edit session. Shared frame metadata includes the applied `inputSequence`. `inputBarrier` orders subsequent Host commands and exports after the requested input sequence; rejection or disconnection fails that barrier. Viewport versions and captured affine pointer transforms prevent resized or scrolled inputs from using another layout. Shared transport can detach without closing the document. A healthy Graphite device can then serve RGBA pixel requests with readback; detaching does not change the rendering backend. Content input during slideshow playback is rejected. A `presentation` control with `action: "stream"` starts or stops proactive shared-frame output keyed by `requestId`; disabling only stops the matching stream. Stream enable requires a `frameRate` integer from 1 through 240; the `LOKPreferredFramesPerSecond` slideshow property changes only that LOK instance, leaving the upstream desktop default intact. Native viewport dimensions drive playback size, surface credits bound production, and the slideshow scheduler suspends completed or paused animations until a control or viewport change. Device loss requires explicit replacement with a raster editor before rendering or input resumes.

After `pnpm run build:adapter`, `node scripts/verify-editor-session.mjs <output-parent> [sample-count=30]` checks the built editor API against the staged host engine: visible document pixels, exact whole-area versus tiled-pixel continuity, read-only navigation and mutation rejection, Calc cell pixels at DPR 1 and 2 and area headers, and a paused fade preserved across resize and resumed to completion. It retains JSON observations and raw RGBA frames. Serial warm measurements cover 512-pixel CSS tiles and 1920×1080 full frames at DPR 1 and 2; timings include native rendering/readback, stdio transfer, framing and pixel validation. Electron transport, GPU compositing, input-to-photon latency and other platforms require separate measurements.

Native editor startup emits a framed `loading` message with stage `document` immediately before import; the adapter reports `fonts` and `engine` from its preparation steps through `onProgress`. Loading messages precede `ready` and carry no pixels.

Native engines receive an exact-length binary source prefix over stdin. For rendering and editing, operation frames follow those document bytes. Output, profile, and program paths remain absolute. The private Core `dsh_native_document_load_bytes` entry supplies an owning, seekable `comphelper::SequenceInputStream` through `private:stream` and the `InputStream` media descriptor. It shares the normal LibreOfficeKit initialization path without creating a loading-only document file. The native prefix is bounded by the caller’s input limit and UNO’s signed 32-bit sequence length; a truncated prefix rejects opening. The normal URL loader remains available to diagnostics and saved-document reopen probes. Standard upstream LibreOfficeKit cannot accept `InputStream`; dynamic development engines also require the patched entry and fail explicitly when it is missing. Save/export outputs, profile/font resources, and Core repair or storage temporaries remain separate from source loading. Conversion uses the existing one-result JSON protocol. Native image batches keep one helper alive, exchange bounded paint commands, and return raw tile files inside the operation scratch directory; Node validates and encodes those pixels as PNG. macOS and desktop Windows allocate a VCL canvas, paint into its backing surface, and copy BGRA pixels into the LOK output buffer. Diagnostics use stderr. An exit before a protocol response reports its status and captured diagnostics. On Windows, executable or program paths at least 260 characters long use a private helper copy and a junction to the installed resources; conversion, image rendering and editing retain these paths until the child closes, including during startup failure. Cleanup then unlinks the junction. Cancellation terminates the helper and waits for exit before deleting files.

On every native platform the owned Core patches initialize VCL and the Sfx application on the process main thread with unipoll; LOKit's `soffice_main` thread is never started. Windows restricts DLL lookup to default system locations and the packaged program directory, and requires the Microsoft Visual C++ v14 Redistributable matching the Node.js architecture, x64 or ARM64 (not bundled). The Node adapter gives its anonymous helper pipes explicit read/write access so Windows restricted tokens can create them; it passes their handles only to the helper. Each conversion explicitly destroys its document and office handles, flushes and closes the result stream, then terminates the worker without running Core's static destructors. Writer's static clipboard teardown can otherwise query the released LOK singleton; process exit releases those remaining globals.

Font registration uses process-local CoreText on macOS, private GDI fonts on Windows, and LOKit `addfont` with a private Fontconfig configuration on Linux. That configuration declares no font directories, so host fonts stay excluded; it holds one rule per missing document family that accepts the selected substitute with the requested family's binding, because on Linux VCL asks Fontconfig's pre-match substitution before its own substitution table. macOS/Windows can also use system fonts; the entry's font byte budgets cover explicitly selected files and do not cap all native font-library memory. The worker checks the completed PDF's size and deletes an oversized file before Node reads it. `maxOutputBytes` limits the returned PDF and its read buffer; native temporary disk files can grow until export completes. PDF image downsampling uses the configured maximum image resolution.

The entry records selected alternatives for missing document families in the conversion's private `user/registrymodifications.xcu` VCL table. Installed original and metric-compatible families are resolved by LibreOffice before that table. Native preloading requests regular faces; weight and italic selection depend on the native engine and discoverable fonts. Font priorities are defined by the entry's `fontFallbacks` option.

The owned Core patch passes `UpdateDocMode::NO_UPDATE` to document loading. The worker uses LOKit's supported `Batch=true,EnableMacrosExecution=false` options and sets an empty matching host allowlist. These controls suppress document updates, macro execution, and LOK network host access; they do not establish an operating-system sandbox around native code.

Local and SSH builds produce one complete candidate from a fixed source commit. After its archives and offline dependencies are uploaded to a GitHub Release, `libreoffice-kit.yml` qualifies those exact bytes on six hosts when dispatched with `candidate_tag`. The four macOS and Windows hosts verify the current SDK without an Office engine, including compiled C/C++ and TypeScript consumers and shared-texture lifecycle tests; the Linux x64 host qualifies WASM and `linux-x64-glibc` separately, and the Linux ARM64 host qualifies `linux-arm64-glibc`. Windows ARM64 qualifies the retained 0.2.4 native engine and SDK; Office preview checks apply only to preview-capable engines. Host receipts are manual review records: `release:prepare-npm` includes every attached engine and the Node API in its standard npm tarballs and publication inventory regardless of qualification. Candidate archive verification remains complete; these are appended to the same release for application download and cache verification. `libreoffice-kit-publish-npm.yml` stages the selected candidate's new packages for maintainer approval and records retained engines as existing dependencies; for `0.2.5` that is the Node API alone, using publication scripts from the internal repository's or public mirror's master; only the mirror's publication carries npm provenance. Candidates may identify master or, for a prerelease, the exact current head of one open same-repository PR, including a draft; a mirror publication requires the commit on the mirror's master. See [the build and qualification sequence](building.md).

Before uploading a new candidate, run `node scripts/release-source-tag.mjs <tag> --require-unpublished`. This checks all eight package manifests at the tagged source. New versions require an explicit npm registry 404; retained engine versions must already exist and their exact archive bytes are verified before publication. Invalid metadata and registry failures stop the preflight.

Retained published engines are registry references in `release.json` and `npm-publication.json`, with pinned compressed and installation hashes. They are not GitHub release attachments or npm publication inputs. Qualification downloads them before the offline install; source pins in `retained-engines.json` determine new candidates.
