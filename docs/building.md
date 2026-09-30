# Building and qualifying engines

Use the source pin and recipes from the checkout being built. Keep the upstream
`engine/core` submodule pristine: checkout helpers prepare disposable copies in
`.build/`. Retain the matching source recipes, reviewed patches, build instructions,
and license notices in every distributed engine package. See [packaging.md](packaging.md).

## Build Core

Install the Node.js and pnpm versions required by the workspace manifests, then run
`pnpm install --frozen-lockfile`. Build one platform at a time and pass an explicit
`--jobs` value chosen for the host's available CPU and memory. Use separate build
directories for different architectures. Installation and conversion never build
or download an engine.

- Windows: use PowerShell, a matching Visual Studio C++ developer environment,
  the Windows SDK, native Windows Python, and Cygwin build tools. Pass the Cygwin
  directory to `engine/native/bootstrap-windows.ps1`; its environment output can
  be loaded into the current build process. Override `LIBREOFFICE_KIT_CYGWIN`,
  `LIBREOFFICE_KIT_MAKE`, and `LIBREOFFICE_KIT_VISUAL_STUDIO` when required.
- macOS: select a full Xcode installation and install GNU Make, pkg-config,
  autoconf, automake, libtool, gperf, bison, flex, gettext, CMake, Ninja, nasm and Python.
  Match the host architecture to the target, or use the recipe's explicit,
  supported cross-compilation option. Confirm tool versions against the pinned Core.
- WASM: `scripts/checkout-wasm.mjs` prepares the pinned Core and Emscripten SDK.
  `engine/wasm-source/build.mjs --help` lists its build stages and path options.
  Supply an explicit job count and retain the source/toolchain pins.

For native targets, `node scripts/checkout-core.mjs` prepares the source and
`node scripts/build-native.mjs --platform <target> --jobs <count>` builds it.
Use `--source`, `--build`, and `--tarballs` for caller-selected directories.
Windows ARM64 cross-builds also require the matching MSVC environment and `--cross`.
Consult each recipe before selecting a development target that is not released.

Automated Core compilation requires more than four vCPUs on every platform and
at least sixteen on Windows. `scripts/verify-core-build-resources.mjs` checks
capacity; choose a suitable runner without relying on a particular vendor or host.

## Native Graphite dependencies

Desktop native builds compile Graphite into the pinned Core Skia library. `scripts/build-native.mjs` builds Dawn from `engine/native/render-sdk/webgpu-dependencies.json`, installs headers and static libraries under the selected build directory's `dsh-webgpu`, and passes them to gbuild. The SDK source snapshot is included in this repository; building does not require a neighboring application checkout. Windows needs CMake and Ninja in addition to its native Core toolchain, Python and Cygwin. Dependency compilation occurs during the engine build, never during installation or document opening.

Staging verifies SDK source hashes and Dawn artifact hashes, then includes `sources/webgpu-build.json`, corresponding source recipes and dependency licenses in the native package. Windows gbuild receives native drive paths with forward slashes for Dawn headers and libraries. Core links Dawn's `onecore_apiset` dependency for shared-fence handle comparisons, and Dawn uses the system FXC compiler without requesting optional shader-f16 or subgroup features. Build and consume these static archives with a compatible MSVC toolset, linker and runtime; retain compiler and SDK versions with build evidence.

macOS x64 can be cross-built on ARM64 with `--cross`; Windows ARM64 cross-builds require the corresponding MSVC developer environment. A successful cross build establishes artifact generation and binary architecture, not runtime behavior on the target. Qualify the transferred package on the matching architecture. Linux native development builds remain raster-only and reject Graphite initialization.

## Validate and package

Run `pnpm verify:metadata`, `pnpm test`, and `pnpm test:packaging` for source checks.
Build the adapter with `pnpm build:adapter`. Engine-backed tests additionally need
`LIBREOFFICE_RUNTIME_ENTRY` pointing to the built adapter and an installed matching
engine. A metadata declaration alone does not qualify an engine.

Graphite qualification additionally needs a matching macOS or Windows hardware GPU. Check shared Writer, Calc and Impress output against independent raster reference images, including selection, edits, save/reopen, nonzero tile origins, different pixel ratios, translucent assets and animated playback. Record final-target snapshot/readback counters separately from internal bitmap operations. Compilation, metadata checks and CPU conversion tests do not establish GPU interoperability or absence of readback.

Exercise simultaneous producers, retained-frame backpressure, independent credit release, producer exit with a displayed frame and continued peer rendering. Device-loss recovery must verify the explicit raster replacement and preservation of accepted edits; terminating a document process does not exercise that path. Keep the exact source, engine, SDK and toolchain identities with observations. Frontend import, composition and display timing require their own measurements, and evidence from another helper or source revision cannot qualify these bytes.

Use the workspace's `release:pack`, `release:verify-packed-install`, and
`release:audit` commands on prepared candidate directories. Check each declared
engine on a matching host, using the exact bytes that will be distributed. Preserve
source/version/hash, architecture, conversion, cancellation, and rendering evidence.
Repeat qualification when engine or package bytes change; do not reuse stale receipts.

Publication requires the matching source tag, complete qualified artifacts, and
credentials supplied by the release operator. Keep credentials, personal paths,
private documents, and machine-specific measurement results outside the source tree
and release payloads. The repository does not include deployment-specific runner
provisioning or account-specific dispatch rules.
