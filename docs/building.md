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

### Native printer policy

The native-only `0069-native-virtual-printers.patch` keeps VCL's printer queue
list empty, returns no system default printer, and ignores printer-list refreshes.
`Printer` constructors retain their existing virtual-device fallback, including
font and page metrics. The patch removes these discovery calls from Core rather
than depending on `SAL_DISABLE_PRINTERLIST` or `SAL_DISABLE_DEFAULTPRINTER`.
It does not change the upstream submodule or the separate WASM patch set.

`node --test test/native-printer-policy.test.mjs` applies the shipped patch to
pinned Core excerpts and compiles the resulting functions against a SAL backend
that rejects system-printer access. The unpatched functions are negative controls,
including a refresh with both environment workarounds enabled. This test requires
`c++` on macOS/Linux or an MSVC developer environment on Windows; source CI supplies
the compiler on all three platforms. It does not replace full Core compilation or
document-layout qualification of rebuilt engines.

Rebuild and qualify native packages with both printer environment variables absent
before relying on this behavior in a release. Cover default and saved printer
settings, fresh process starts, PDF export, and Writer/Calc/Impress image rendering.
Keep adapter-level workarounds while compatible older engines still need them.

## Native Graphite dependencies

Desktop native builds compile Graphite into the pinned Core Skia library. `scripts/build-native.mjs` builds Dawn from `engine/native/render-sdk/webgpu-dependencies.json`, installs headers and static libraries under the selected build directory's `dsh-webgpu`, and passes them to gbuild. The SDK source snapshot is included in this repository; building does not require a neighboring application checkout. Windows needs CMake and Ninja in addition to its native Core toolchain, Python and Cygwin. Dependency compilation occurs during the engine build, never during installation or document opening.

Staging verifies SDK source hashes and Dawn artifact hashes, then includes `sources/webgpu-build.json`, corresponding source recipes and dependency licenses in the native package. Windows gbuild receives native drive paths with forward slashes for Dawn headers and libraries. Core links Dawn's `onecore_apiset` dependency for shared-fence handle comparisons, and Dawn uses the system FXC compiler without requesting optional shader-f16 or subgroup features. Build and consume these static archives with a compatible MSVC toolset, linker and runtime; retain compiler and SDK versions with build evidence.

macOS x64 can be cross-built on ARM64 with `--cross`; Windows ARM64 cross-builds require the corresponding MSVC developer environment. A successful cross build establishes artifact generation and binary architecture, not runtime behavior on the target. Qualify the transferred package on the matching architecture. Linux native development builds remain raster-only and reject Graphite initialization.

## Validate and package

Run `pnpm verify:metadata`, `pnpm test`, and `pnpm test:packaging` for source checks.
Build the adapter with `pnpm build:adapter`. Engine-backed tests additionally need
`LIBREOFFICE_RUNTIME_ENTRY` pointing to the built adapter and an installed matching
engine. A metadata declaration alone does not qualify an engine.

The installed CLI corpus covers every conversion output, recalculation with stale
formula caches, RTL and hidden worksheets, direct Office/PDF rendering, malformed
files, literal paths, resource limits, and recovery after rejected selections.
RTL pixel checks verify column placement and readable asymmetric glyphs at three
DPIs, including crops starting beyond column A.
Run `node --test test/runtime-cli-fuzz.test.mjs` with `LIBREOFFICE_RUNTIME_ENTRY`
and `LIBREOFFICE_RUNTIME_EXPECT_BACKEND` set; `LIBREOFFICE_FUZZ_SEEDS` selects
the number of deterministic seeds (two by default). Every offline release-host
qualification runs the same corpus, including RTL input, against the exact
installed adapter and engine. Source CI also runs the corpus and checks visible
DOCX, XLSX, and PPTX pixels through the installed Node API and CLI when the matching
engine is published. It uploads the render inputs, images, and manifests. An
unpublished engine must pass uploaded-candidate qualification before publication.
Product-host checks can reuse `runCliFuzz` with the shipped shell
provider as the command executor.

Windows qualification includes Office image content at a display scale above 100%.
The headless worker initializes VCL in a DPI-unaware thread context so fixed-size
LOK tiles retain 96-DPI coordinates independently of desktop scaling. Check both
colored fixture regions and their positions with `test/runtime-engine.test.mjs`;
nonempty PNG output alone does not detect enlarged, clipped content. The worker's
restricted token, process protocol, and requested output DPI remain unchanged.

Graphite qualification additionally needs a matching macOS or Windows hardware GPU. Check shared Writer, Calc and Impress output against independent raster reference images, including selection, edits, save/reopen, nonzero tile origins, different pixel ratios, translucent assets and animated playback. Record final-target snapshot/readback counters separately from internal bitmap operations. Compilation, metadata checks and CPU conversion tests do not establish GPU interoperability or absence of readback.

`node --import tsx/esm scripts/verify-graphite-shared.mjs <sdk-root> <native-package> <output-parent> <node-include> [case]` exercises these shared targets and checks presentation streams before input, while paused, and after the final animation frame. Omit the optional case name for complete qualification. Each static interval lasts ten seconds and must publish zero frames; the same run checks stream restart, retained-frame backpressure and unconditional explicit frame requests. Sprite cases use the native stream to advance the animation independently of observer readback and retain ordered samples plus final idle checks. On Windows, set `DSH_RENDER_DISPLAY_ADAPTER` to the observed receiver GPU LUID; the test builds the SDK's mutex-aware `test/texture-inspector.cc`. macOS builds the repository's read-only IOSurface observer with matching Node headers. Both readers require the receiver frame to remain retained until the synchronous read finishes. Their blocking readback measures functionality, and Node request-to-receiver timings include observer overhead. Desktop pixels, display latency, receiver CPU and PCIe traffic require separate hardware observation.

Exercise simultaneous producers, retained-frame backpressure, independent credit release, producer exit with a displayed frame and continued peer rendering. Release retained receiver frames by `deliveryId`; `frameId` identifies the producer's frame sequence. Device-loss recovery must verify the explicit raster replacement and preservation of accepted edits; terminating a document process does not exercise that path. Keep the exact source, engine, SDK and toolchain identities with observations. Frontend import, composition and display timing require their own measurements, and evidence from another helper or source revision cannot qualify these bytes.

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

## Upload manually built candidates and stage npm packages

Build Windows x64 and ARM64 on a Windows x64 host, and macOS ARM64 and x64 on an
Apple Silicon host. Pass `--cross` for each non-host architecture and keep their
build directories separate. Build WASM on a Linux host with the pinned Emscripten
SDK. Cross-compilation still requires runtime qualification on the target
architecture; compilation alone is not a conversion or rendering result.

Collect the staged engines with `scripts/archive-engine.mjs` and
`scripts/restore-artifacts.mjs`, then pack one complete candidate with
`pnpm release:pack <candidate-directory>`. Pack the built Node adapter into the
same candidate directory. Run `scripts/verify-release-host.mjs` on each matching
host (with `--wasm-only` for Linux), using the candidate's source commit as
`GITHUB_SHA`. `scripts/collect-release-evidence.mjs` joins the receipts only when
every host tested the same candidate and adapter bytes.

The workspace installs optional dependencies for Windows, macOS and Linux on
x64 and ARM64. Pack this complete dependency closure once; each offline host
installs only the binaries matching its OS and Node architecture. After changing
`supportedArchitectures` in an existing checkout, use
`pnpm install --ignore-scripts --frozen-lockfile --optimistic-repeat-install=false`
to refresh its installed optional packages before packing.

For qualification on hosted target machines, attach the candidate engines, adapter,
`release.json`, and a `dependencies.tar.gz` containing the `dependencies/` directory
to a candidate GitHub Release on its source commit. Dispatch **LibreOffice Kit
checks** on `master` with `candidate_tag`. The five runtime jobs verify GitHub's
asset digests and run the offline installation checks; their Actions artifacts
contain the receipts and rendered images. These jobs consume prebuilt engines.

Create the matching `libreoffice-kit-v<version>` source tag on a commit in
`master`. With `GITHUB_REF` naming that tag and `GITHUB_SHA` naming its commit,
run `pnpm release:publish <candidate-directory> --validate-only` before uploading,
then `pnpm release:publish <candidate-directory> --publish` to attach the
archives, checksums and qualification records to GitHub Releases. Publication
audits the packages for credentials and private machine paths.

Dispatch **LibreOffice Kit stage npm** on `master` with that `release_tag` and
the desired `dist_tag`. The workflow checks the tag's ancestry and each GitHub
asset digest, revalidates the complete family's runtime receipts, derives npm
archives from the uploaded installation bytes, and stages them through npm OIDC.
It uploads the staging receipts as an Actions artifact. A maintainer must approve
the staged packages on npm before the versions become available to consumers.
