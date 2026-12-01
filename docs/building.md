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
  the Windows SDK, native Windows Python, and Cygwin build tools. Enable [Developer Mode](https://learn.microsoft.com/en-us/windows/apps/get-started/developer-mode-features-and-debugging) and [Win32 long paths](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation) before extracting the pinned dependencies; the source archives contain symbolic links and deep directory trees. Pass the Cygwin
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
`node scripts/build-native.mjs --platform <target> --jobs <count>` builds it. Build checkouts use LF line endings independently of the host Git configuration so Cygwin executes the pinned configure scripts. Existing CRLF build checkouts require a fresh source and build directory.
Use `--source`, `--build`, and `--tarballs` for caller-selected directories.
Native Windows ARM64 builds record `aarch64-pc-cygwin` as both build and host, independently of the architecture Cygwin runs under. Windows x64 to ARM64 cross-builds record an x64 build host, require the matching MSVC environment, and select `--cross`.
Windows Core subprocesses read Git settings from the checkout; counted `GIT_CONFIG_*` overrides and `GIT_CONFIG_PARAMETERS` are removed together so credential filtering cannot leave malformed overrides.
Consult each recipe before selecting a development target that is not released.

Automated Core compilation requires more than four vCPUs on every platform and
at least sixteen on Windows. `scripts/verify-core-build-resources.mjs` checks
capacity; choose a suitable runner without relying on a particular vendor or host.

### Hosted engine builds

`libreoffice-kit-build-native.yml` compiles every declared engine on Blacksmith runners
and archives the staged payloads. It never qualifies or publishes a payload: runtime
qualification stays on matching target hardware. Dispatch it from the exact commit that
will be tagged. One job builds one target, so the declared target list, the
cross-compilation arguments and the MSVC environment come from the checked-out scripts:

| Target | Runner | Compilation |
| --- | --- | --- |
| `darwin-arm64` | `blacksmith-12vcpu-macos-15` | host |
| `darwin-x64` | `blacksmith-12vcpu-macos-15` | `--cross` |
| `linux-x64-glibc` | `blacksmith-32vcpu-ubuntu-2404` | host, in `container: quay.io/pypa/manylinux_2_28_x86_64` |
| `linux-arm64-glibc` | `blacksmith-32vcpu-ubuntu-2404-arm` | host, in `container: quay.io/pypa/manylinux_2_28_aarch64`; preliminary support |
| `win32-x64` | `blacksmith-32vcpu-windows-2025` | host |
| `win32-arm64` | `blacksmith-32vcpu-windows-2025` | `--cross` |
| `wasm` | `blacksmith-16vcpu-ubuntu-2404` | host |

The runner labels are the only host-specific input; they are the `hosts` mapping in the
plan job of that workflow. macOS runners are ARM64-only and Windows runners are x64-only,
so both architectures on those systems are cross-built, which
`engine/native/build-platform.mjs` already permits. The Windows jobs install Cygwin, and
the ARM64 job installs the MSVC ARM64 build tools when the image does not provide them.
Linux targets build on a host of their own architecture inside a pinned manylinux_2_28 image
(AlmaLinux 8), which fixes the glibc floor at 2.28, the floor of DSH's Linux runtime wheels;
Blacksmith's own Ubuntu 22.04 images are deprecated. The image's gcc-toolset supplies the
GCC 13+ that Core requires. The job adds the Core generators, `fontconfig-devel` for the
BUILD-side tools, the Perl modules configure checks, and meson/ninja in the image's CPython
3.12, which it places first on `PATH` because configure runs meson through the `python3` it
selects. Container jobs run as root, so the job sets `container`, which Core's Makefile
requires before it accepts a root build. zlib is the only system library of the Linux
configuration; the helper links the GCC C++ runtime statically, so staging rejects any ELF
that still needs `libstdc++.so.6` or `libgcc_s.so.1`. Before archiving, each Linux job runs the staged helper with DejaVu Sans to convert `test/fixtures/color-blocks.docx` into a PDF. This one-minute smoke test does not replace installed-candidate qualification.
An empty `platforms` input builds all seven engines, including both Linux targets.
Use `platforms=linux-x64-glibc,linux-arm64-glibc` for a Linux-only build; this is not a complete candidate.
On static Linux ARM64, [patch 0102](../engine/native/patches/0102-linux-arm64-static-clear-cache.patch) makes the UNO bridge flush its generated code with `__builtin___clear_cache`. The helper statically links libgcc and hides its symbols, so looking up `__clear_cache` at runtime returned a null function pointer. Qualify the rebuilt engine on ARM64 with glibc 2.28 as well as on a newer distribution before release.
Each macOS and Windows job also builds its frame-forwarding SDK prebuild with `--arch`, so one
dispatch produces the complete engine family plus the four SDK targets the adapter pack
requires. The run uploads a `core-payload-<platform>` artifact for every target and a
`sdk-prebuild-<platform>` artifact for the SDK platforms listed in
`packages/frame-forwarding/scripts/metadata.mjs`; Linux has no SDK prebuild.
`scripts/import-qualified-native.mjs` accepts native payloads from a successful run of
this workflow.

`libreoffice-kit-candidate.yml` imports those artifacts from one successful build run,
verifies every payload against the tagged source, packs the engine family and the Node
adapter, and creates the GitHub Release. Dispatch it from `master`, or from the exact
candidate pull request head, with the tag it should record:

```sh
gh workflow run libreoffice-kit-candidate.yml --repo deepseek-harness/libreoffice-kit \
  --ref master -f release_tag=libreoffice-kit-v0.2.2-alpha1
```

A tag that does not exist yet is created at the commit of the selected build run; an
existing tag is never moved. Create the tag first when its commit must be recorded before
the candidate is assembled:

```sh
git fetch origin
git tag -a libreoffice-kit-v0.2.2-alpha1 -m "LibreOffice Kit 0.2.2-alpha1" <commit>
git push origin libreoffice-kit-v0.2.2-alpha1
```

That commit must belong to `master`, or be the exact head of one open same-repository pull
request for a prerelease. The workflow selects the newest successful build run for the
recorded commit, or the run named by its `build_run` input, and requires the tag, that run
and every payload to record the same commit. It rejects a tag whose release already exists
and never replaces existing assets; rebuild a candidate under a new version or a new
`+candidate.<n>` revision tag. Build artifacts expire, so assemble the candidate while the
run's artifacts are still available.

Qualification is unchanged: dispatch **LibreOffice Kit checks** with `candidate_tag` on
the matching hosts. `libreoffice-kit-publish-release.yml` then joins those host receipts
into `verification.json`, runs `pnpm release:publish` to attach the verified release index
(`artifact-manifest.json`, `SHA256SUMS`, `verification.json`), and derives and uploads the
public npm packages with `pnpm release:prepare-npm`:

```sh
gh workflow run libreoffice-kit-publish-release.yml --repo deepseek-harness/libreoffice-kit \
  --ref master -f release_tag=libreoffice-kit-v0.2.2-alpha1 -f qualification_run=<run-id>
```

Dispatch it from `master` with the run ID of the qualification dispatch
(`gh run list --repo deepseek-harness/libreoffice-kit --workflow libreoffice-kit.yml --event workflow_dispatch`).
It runs publication tools from the dispatch checkout and reads the candidate manifests and
archives as data. Its `require_all_platforms` input defaults to true and fails instead of
publishing a subset when a declared platform has no receipt. Because loaded bytes are
never replaced, collect every host receipt before dispatching it: a later receipt changes
`verification.json`, which requires a new candidate revision rather than another upload.

### Publishing to npm

`libreoffice-kit-publish-npm.yml` stages packages from this repository or from the public mirror
[`deepseek-ai/dsh-libreoffice-kit`](https://github.com/deepseek-ai/dsh-libreoffice-kit).
npm records provenance only for a public repository built on a GitHub-hosted runner, and
only when `repository.url` names that repository; every package manifest names the mirror.
A mirror publication therefore carries provenance, and a publication from this internal
repository runs with `--provenance=false`. Each Kit package needs a trusted publisher
for the dispatching repository, naming workflow `libreoffice-kit-publish-npm.yml` and
environment `npm-publish`. Only `npm stage publish` permission is required; direct publication and dist-tag management permissions are not required. A newly added trusted
publisher expires unless its first publication succeeds within two days.

To publish from this repository, dispatch the workflow on `master` with the candidate's
tag and the npm candidate SHA-256; no asset copying is needed:

```sh
gh workflow run libreoffice-kit-publish-npm.yml --repo deepseek-harness/libreoffice-kit \
  --ref master -f release_tag=libreoffice-kit-v0.2.2 -f npm_candidate_sha256=<sha256>
```

The rest of this section publishes from the mirror. The mirror's `master` fast-forwards
from this repository's `public` branch, so a released commit has the same SHA in both
repositories.

npm staging depends only on the candidate that `libreoffice-kit-candidate.yml`
uploads. Host qualification (**LibreOffice Kit checks** and
`libreoffice-kit-publish-release.yml`) is a separate manual review: its receipts neither
select nor block a package, and every attached engine plus the Node API is staged. A maintainer reviews and approves the stages before they become public.

After the candidate exists, move the `public` branch to the candidate commit. The push is
rejected unless it fast-forwards:

```sh
git push origin <commit>:refs/heads/public
```

A mirror maintainer then fast-forwards the mirror's `master` and pushes the same tag:

```sh
git fetch https://github.com/deepseek-harness/libreoffice-kit public tag libreoffice-kit-v0.2.2
git push https://github.com/deepseek-ai/dsh-libreoffice-kit FETCH_HEAD:refs/heads/master libreoffice-kit-v0.2.2
```

Copy the candidate assets the workflow reads (`release.json`, the engine `.tar.xz`
archives and the Node API `.tgz`) to a mirror release with the same tag. A prerelease
version requires `--prerelease`; the release must not remain a draft, and it must carry
no other asset:

```sh
gh release download libreoffice-kit-v0.2.2 --repo deepseek-harness/libreoffice-kit --dir mirror \
  --pattern 'deepseek-ai-libreoffice-kit*.tar.xz' --pattern 'deepseek-ai-libreoffice-kit*.tgz' --pattern release.json
gh release create libreoffice-kit-v0.2.2 --repo deepseek-ai/dsh-libreoffice-kit --verify-tag \
  --title 'LibreOffice Kit 0.2.2' --notes 'LibreOffice Kit 0.2.2 engines and Node API.' mirror/*
```

Dispatch the publication in the mirror with the npm candidate SHA-256 that the candidate
workflow prints in its summary and release notes:

```sh
gh workflow run libreoffice-kit-publish-npm.yml --repo deepseek-ai/dsh-libreoffice-kit \
  --ref master -f release_tag=libreoffice-kit-v0.2.2 -f npm_candidate_sha256=<sha256>
```

The digest covers the `<sha256>  <file>` lines of `release.json`, every attached engine
archive and the Node API archive, in that order. In either repository the workflow
verifies the tag there (in the mirror it must identify a commit on `master`), checks
every downloaded asset against that release's digests, requires exactly those assets and the dispatched digest, then
audits and derives the npm archives, verifies that each package can obtain an npm OIDC
token, and runs `npm stage publish` in engine-first order with an explicit `--provenance` value. Before the first upload
it checks every version against the public registry, so a conflict uploads nothing;
an already-published version with matching bytes is skipped. Pending stages require
reviewing the saved receipts before retrying.

The npm workflow records each successful stage ID immediately in its job summary and `npm-stage.json`, and uploads partial receipts even when a later stage fails. Inspect these receipts before retrying a partially completed run. Review each staged package with `npm stage view <stage-id>` and approve engines before the Node API with `npm stage approve <stage-id>`. Approval requires a maintainer's authentication; the workflow never approves stages or falls back to direct publishing. After approval, verify the eight registry versions and the requested dist-tag.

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

Native memory loading is implemented by `0089-native-memory-document-load.patch`. It reuses LibreOfficeKit initialization with an owning, seekable UNO sequence stream; the helper reads the bounded binary stdin prefix before accepting editor or raster commands. Public adapter ownership tests reject loading-only document copies, and shared-output qualification opens its document from bytes before comparing tile mosaics and slideshow frames. Save/export files and Core repair/storage temporaries are outside this loading guarantee.

Native views set `LOK_FEATURE_NO_TILED_ANNOTATIONS` before loading documents. Writer and Impress use the Core view setting; `0090-native-hidden-calc-annotations.patch` also suppresses Calc cell comment indicators, visible note layers and hover/keyboard overlays. `0091-native-hidden-impress-annotations.patch` applies the same feature flag to existing and new presentation annotation objects. This changes presentation only and never removes comments from the document model.

## Native Graphite dependencies

Desktop native builds compile Graphite into the pinned Core Skia library. `scripts/build-native.mjs` builds Dawn from `packages/frame-forwarding/webgpu-dependencies.json`, installs headers and static libraries under the selected build directory's `dsh-webgpu`, and passes them to gbuild. The shared SDK sources are maintained in `packages/frame-forwarding`; building does not require a neighboring application checkout. Windows needs CMake and Ninja in addition to its native Core toolchain, Python and Cygwin. Dependency compilation occurs during the engine build, never during installation or document opening.

Staging verifies SDK source hashes and Dawn artifact hashes, then includes `sources/webgpu-build.json`, corresponding source recipes and dependency licenses in the native package. Windows gbuild receives native drive paths with forward slashes for Dawn headers and libraries. Core links Dawn's `onecore_apiset` dependency for shared-fence handle comparisons, and Dawn uses the system FXC compiler without requesting optional shader-f16 or subgroup features. Build and consume these static archives with a compatible MSVC toolset, linker and runtime; retain compiler and SDK versions with build evidence.

macOS x64 can be cross-built on ARM64 with `--cross`; Windows ARM64 cross-builds require the corresponding MSVC developer environment. A successful cross build establishes artifact generation and binary architecture, not runtime behavior on the target. Qualify the transferred package on the matching architecture. Linux native builds are raster-only, reject Graphite initialization, and are qualified for conversion and rendering only.

## Validate and package

Run `pnpm verify:metadata`, `pnpm test`, and `pnpm test:packaging` for source checks.
Default installations on every host omit WASM. Consumers without a usable native engine must run `npm install @deepseek-ai/libreoffice-kit-wasm@0.2.4`. In candidate qualification the Linux x64 host verifies WASM separately from the native package.
Preview-capable native installed-package qualification on macOS and Windows runs `test/runtime-mixed-entries.test.mjs` in both initialization orders, covering conversion and native preview within one process. It also runs `test/runtime-editor-background.test.mjs` and `test/runtime-editor-comments.test.mjs`. The latter compares annotated and unannotated Word/Excel/PowerPoint pixels, sends seeded mouse gestures through former annotation regions, restarts presentation playback, and saves/reopens original-format snapshots while verifying preserved comment data. Its receipt requires `hiddenAnnotations: true`. `LIBREOFFICE_COMMENT_RUNS` and `LIBREOFFICE_COMMENT_SEED` select local input corpus size and seed. Its receipt requires `backgroundPreview: true`: painting other presentation parts must preserve the active part, selected objects, content revision and active-page pixels; subsequent page navigation, viewport updates and selection must complete on the primary view. Linux engines offer no native preview (`discoverRuntime().nativePreview` is false and `openDocument()` rejects), so these editor tests skip there, Linux native receipts carry no `backgroundPreview`, `mixedEntryPoints` or `hiddenAnnotations` fields, and publication requires them only from macOS and Windows engines (`supportsNativePreview` in `scripts/platform-matrix.mjs`).
Run `pnpm test:presentation:coverage` for the browser/Electron implementation tests. Build the adapter with `pnpm build:adapter`. Engine-backed tests additionally need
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

Ganesh and Graphite qualification additionally need a matching macOS or Windows hardware GPU. Check shared Writer, Calc and Impress output against independent raster reference images, including selection, edits, save/reopen, nonzero tile origins, different pixel ratios, translucent assets and animated playback. Record final-target snapshot/readback counters separately from internal bitmap operations. Compilation, metadata checks and CPU conversion tests do not establish GPU interoperability or absence of readback.

Shared-output qualification compares four adjacent tiles with one render of the same rectangle at DPR 1, DPR 2 and 125% zoom. It retains both images and rejects displaced or repeated regions; edge rounding is limited to a mean absolute channel difference of 0.1 and at most 0.1% of channels differing by more than 16. The macOS observer also samples visible windows owned by the engine every 25 milliseconds throughout document loading, editing and slideshow playback; any observed native window fails qualification.

Set `LIBREOFFICE_SHARED_BACKEND=ganesh` to qualify Ganesh GPU copies, final-surface readbacks and bitmap-extraction counters; the default qualifies Graphite direct targets. Ganesh and Graphite shared/CPU comparisons permit at most one RGB byte value of sampling or coverage rounding and require identical alpha; reports retain the exact differing-pixel count and maximum difference. Independent Raster document extents may differ from Ganesh by at most 15 twips (one 96-DPI pixel); each report records both extents. Graphite requires identical document extents. `node --import tsx/esm scripts/verify-graphite-shared.mjs <sdk-root> <native-package> <output-parent> <node-include> [case]` exercises these shared targets and checks presentation streams before input, while paused, and after the final animation frame. Omit the optional case name for complete qualification. Each static interval lasts ten seconds and must publish zero frames; the same run checks stream restart, retained-frame backpressure and unconditional explicit frame requests. Sprite cases use the native stream to advance the animation independently of observer readback and retain ordered samples plus final idle checks. On Windows, set `DSH_FRAME_FORWARDING_DISPLAY_ADAPTER` to the observed receiver GPU LUID and `DSH_NODE_LIB` to the matching Node import library. The test builds the SDK's mutex-aware `test/texture-inspector.cc` as an in-process Node addon. macOS builds the repository's read-only IOSurface observer. Both addons require matching Node headers and sample without starting a process for each frame. Both readers require the receiver frame to remain retained until the synchronous read finishes. Their blocking readback measures functionality, and Node request-to-receiver timings include observer overhead. Desktop pixels, display latency, receiver CPU and PCIe traffic require separate hardware observation.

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

## Upload manually built candidates and publish npm packages

[Hosted engine builds](#hosted-engine-builds) run this sequence for every declared target:
`libreoffice-kit-build-native.yml` compiles and archives the payloads, and
`libreoffice-kit-candidate.yml` imports them, packs the family and creates the release. The
manual sequence below builds a target the hosted workflows do not cover, or builds without CI.

Stable versions must identify a commit in `master`. A prerelease version may identify the current head of one open PR whose head and base repositories are both `deepseek-harness/libreoffice-kit`; draft PRs are eligible. A recorded PR identity remains valid after merge when its exact head commit belongs to `master`. Closed unmerged PRs, forks, moved heads, conflicting tags, and adapter versions different from the tag reject publication. Record the repository, full commit, version, tag and optional PR number in `release.json.source`; every host receipt and `npm-publication.json` retains that identity. `node scripts/release-source-tag.mjs <tag> [--pull-request <number>]` verifies it through read-only GitHub requests.

Build Windows x64 and ARM64 on a Windows host, macOS ARM64 and x64 on an Apple Silicon host, Linux glibc targets on a matching-architecture host with the glibc floor of the oldest supported distribution (the hosted job uses a manylinux_2_28 container with gcc-toolset), and WASM on a Linux host with the pinned Emscripten SDK. Pass `--cross` for non-host architectures and use separate build and WebGPU-cache directories. Set an explicit `--jobs` count; when using all available CPU cores, run the two architectures sequentially on each host. A cross-build requires matching-architecture runtime qualification.

Build the four frame-forwarding targets from the same commit before packing the Node adapter. The adapter includes all four addons, producer static libraries, SDK metadata, headers and declared sources under `frame-forwarding/`. Its version and SDK receipts use the Kit version. `build:adapter` builds JavaScript and stages available SDK artifacts; its package `prepack` requires the complete four-platform set. Ordinary source CI checks built exports without creating a partial npm package. macOS addons use a relative `@rpath/frame-forwarding.node` installation name and receive an ad hoc signature before hashing. macOS SDK fixtures compile for the Node process architecture, including x64 Node on Apple Silicon. SDK compilation is separate from the Core recipes; SDK checks do not start a Core build.

Version changes must update `ENGINE_VERSION` and the affected `ENGINE_VERSIONS` entries in `packages/entry/src/engine.ts` together with the package manifests. Run `pnpm exec vitest run packages/entry/tests/engine.spec.ts` to check those pins before packing; runtime discovery rejects an installed engine whose version differs.

Collect the staged engines with `scripts/archive-engine.mjs` and `scripts/restore-artifacts.mjs`. Set `GITHUB_SHA` to the full candidate commit and, for a PR prerelease, `LIBREOFFICE_KIT_RELEASE_PR` to its PR number before `pnpm release:pack <candidate-directory>`. Pack the built Node adapter into the same directory. The workspace installs optional dependencies for Windows, macOS and Linux on x64 and ARM64; pack this complete dependency closure once. After changing `supportedArchitectures`, refresh an existing installation with `pnpm install --ignore-scripts --frozen-lockfile --optimistic-repeat-install=false`.

Dispatch **LibreOffice Kit checks** with `sdk_prebuilds` enabled from the selected source branch to compile all four native SDK targets. Download its commit-named artifacts into the matching `packages/frame-forwarding/prebuilds/<target>` directories, then run `pnpm stage:frame-forwarding` to verify their source hashes and commit before packing the adapter. This workflow builds the SDK; Core engines use the native build recipes above.

Create the matching `libreoffice-kit-v<version>` tag without moving an existing tag. Verify the source with `release-source-tag.mjs`, then manually attach the candidate engine `.tar.xz` archives, complete adapter `.tgz`, `release.json`, and a `dependencies.tar.gz` containing `dependencies/` to a GitHub Release at that commit. Prerelease versions require a GitHub prerelease. Existing same-named assets with different bytes must not be replaced.

Dispatch **LibreOffice Kit checks** with `candidate_tag`, either from `master` or from the exact candidate PR branch and commit. The macOS x64 candidate job uses the `candidate_macos_x64_runner` JSON labels (default `["self-hosted", "macOS", "libreoffice-kit-native-macos"]`) to select a hardware-GPU host with Rosetta; it installs and executes x64 Node and Electron runtimes. The Intel hosted worker lacks a usable GPU for shared-texture presentation; ARM64 remains on the hosted macOS worker. Windows x64 uses the `candidate_windows_x64_runner` JSON labels (default `["self-hosted", "Windows", "X64", "libreoffice-kit-native-windows"]`) on an interactive hardware-GPU desktop; the hosted Windows ARM64 job retains its desktop preparation. Register short-lived runners on the local qualification hosts and remove them after the jobs complete. Its six runtime jobs verify the source identity and GitHub asset digests, then install the same candidate offline. The four macOS and Windows native hosts consume the installed frame-forwarding API without an Office engine, verify communication and shutdown, and run the serialized transport, producer, Worker, timeout and credit tests, plus the installed browser/Main/sandboxed-preload shared-texture presentation chain. The Linux x64 job runs `verify-release-host.mjs` twice, first with `--wasm-only` and then for `linux-x64-glibc`, and uploads both `evidence/wasm.json` and `evidence/linux-x64-glibc.json`; the ARM64 Linux job qualifies only its native engine and uploads `evidence/linux-arm64-glibc.json`. Both Linux jobs skip the SDK, Node header and Electron presentation steps because the SDK has no Linux prebuild. Windows ARM64 qualifies its `0.2.4` native preview engine with the same Office preview and GPU requirements as Windows x64. Windows retains failure diagnostics outside the package. Tests may compile C/C++ consumers or fault fixtures in temporary directories; ordinary installation and SDK operation do not compile or download binaries.

Qualification receipts require normal lifecycle installation, a compiler-free executable path, and preserved optional-dependency selection. The SDK-only installation declares only Kit and omits optional dependencies.

Run `scripts/verify-release-host.mjs` on matching local hosts as well (on Linux x64 once with `--wasm-only` and once without), with the candidate commit as `GITHUB_SHA` and the Node headers, Windows import library and Electron test dependency required by the SDK fixtures. Download the successful host receipts and run `scripts/collect-release-evidence.mjs` only when all seven receipts (six hosts; the Linux x64 host contributes `wasm` and `linux-x64-glibc`) identify the same source, candidate and adapter bytes. The receipts establish their executed engine and SDK checks; Web/Desktop product acceptance and display measurements are recorded separately.

With `GITHUB_REF=refs/tags/libreoffice-kit-v<version>` and the candidate `GITHUB_SHA`, run `pnpm release:publish <candidate-directory> --validate-only`, then `--publish` to attach checksums and qualification records. `pnpm release:prepare-npm <candidate-directory> <new-output-directory>` derives the standard engine `.tgz` files from that qualified candidate and copies the unchanged adapter archive. Upload those tarballs and `npm-publication.json` to the same Release without replacing existing assets. Application tests download these exact assets, verify the external manifest digest, source identity, `releaseManifestSha256`, and every package size/hash, then install from their local cache. Qualification of a different source, archive or package version does not cover them.

npm publication is a separate action. When requested, follow [Publishing to npm](#publishing-to-npm) and dispatch **LibreOffice Kit stage npm** on `master`, in this repository or in the public mirror, with `release_tag`, `npm_candidate_sha256` and the intended `dist_tag`. The workflow runs publication tools from its trusted master commit; it reads candidate manifests and archives as data and never executes an unmerged PR's scripts with OIDC credentials. The mirror carries master commits only, so a prerelease built from an open PR can be published from the mirror only after its commit reaches `public`. The workflow rechecks the tag in the dispatching repository before staging the complete candidate family through npm OIDC; only the mirror's publication carries provenance, and host qualification receipts are not inputs. A request limited to GitHub candidates or application testing stops before this npm action.

An unpublished prerelease may use an immutable candidate revision tag, for example `libreoffice-kit-v0.2.0-alpha6+candidate.2`. Set `LIBREOFFICE_KIT_RELEASE_TAG` to that exact tag while packing. The source, receipts, publication inventory and workflow dispatch retain it; the npm package version remains `0.2.0-alpha6`. Never move an earlier tag or replace its assets. Retained engine versions must exist on npm and publication verifies their identical bytes before skipping them.

The four macOS and Windows native retained `0.2.4` engines require the installed conversion, CLI, image, native preview and GPU SDK lifecycle checks; both retained `0.2.4` Linux glibc engines require the installed conversion, CLI and image checks, without SDK or native preview evidence. The retained portable WASM `0.2.4` package was compiled from the pinned Core and Emscripten recipe; every host still tests the candidate bytes it installs. All native helpers pinned by this adapter receive document bytes over stdin.

### Retained engine payloads

The `0.2.5` release is staged from the public mirror `deepseek-ai/dsh-libreoffice-kit` with npm provenance on the `latest` dist-tag. It ships the Node API at `0.2.5` and retains all seven published `0.2.4` engines: `retained-engines.json` pins their registry URL, integrity and installation identity, so `release:pack` attaches no engine archive and npm staging publishes only the Node API. `prepareRetainedEngines` downloads and re-verifies those packages before offline qualification and publication audits. All default installations omit WASM, so their native qualification does not run a WASM fallback corpus; WASM is qualified on Linux with `--wasm-only`, which also omits the installed Linux native package; the Linux x64 and ARM64 hosts each qualify their own native engine without a WASM fallback corpus.

For a release that retains published engines, `retained-engines.json` pins each npm URL, SHA-512 integrity, archive size/SHA-256 and exact installation tar identity. Such engines remain external npm references and are not reattached or published again. Before offline qualification or publication audits, `node scripts/retained-engines.mjs <candidate-directory>` downloads and verifies those packages.

### Qualification receipts and npm publication

Host qualification does not select npm packages: every attached engine and the Node API are staged for approval. All candidate archive identities, hashes, source records and privacy audits remain required for npm. `collect-release-evidence.mjs` records available receipts without inventing results for absent hosts, and `release:publish` still rejects malformed or mismatched receipts before attaching them to the internal release.

Published WebGPU build records map the Python interpreter to `/build/libreoffice-kit/tools/python`; the private build receipt retains its actual installation path. Source and installed artifact hashes remain unchanged.

The publication workflow writes the selected packages and retained npm dependencies to its summary and uploads `npm-publication.json`. Already-published identical engine packages are reused without a new npm upload.

Candidate qualification uses the dispatch checkout’s tools (master or the authorized candidate PR head) against the uploaded package bytes and recorded source identity. This allows master to verify retained npm references added to a candidate manifest without rebuilding unchanged engine or adapter payloads.
