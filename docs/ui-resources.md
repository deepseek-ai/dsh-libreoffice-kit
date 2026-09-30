# Headless UI resource qualification

Native headless installations retain these `.ui` layouts under `share/config/soffice.cfg` (`Contents/Resources/config/soffice.cfg` on macOS), as declared by [the shared policy](../engine/ui-resource-policy.mjs):

| Path | Consumer |
| --- | --- |
| `modules/scalc/ui/inputbar.ui` | Calc formula bar |
| `modules/scalc/ui/posbox.ui` | Calc name box |
| `modules/simpress/ui/tabviewbar.ui` | Impress slide view tabs |
| `modules/swriter/ui/annotation.ui` | Writer comments |
| `sfx/ui/extrabutton.ui` | Information-bar action buttons |
| `sfx/ui/infobar.ui` | Document information bars |
| `svx/ui/selectionmenu.ui` | Native selection controls |
| `svt/ui/scrollbars.ui` | Scrollbar adaptor |
| `svt/ui/tabbuttons.ui` | Tab bar buttons |

Conversion and editing construct document views and dispatch VCL events even when no desktop window is shown. Missing layouts can fail document loading or abort an event callback. Native packaging removes other `.ui` files below this root; it does not remove other file types or layouts outside the root. Toolbar, menubar and image policies apply separately.

The shared WASM image retains ordinary `.ui` layouts beyond this native allowlist. Conversion-only minimization does not establish that a layout is unused by document event dispatch. Validate the operations that consume a resource before removing it; the native editor and commented-DOCX conversion checks exercise different dependencies.

`test/runtime-engine.test.mjs` includes a generated commented DOCX. The native editor suites cover document open, input, selection, layout, export and process disposal. Engine-backed tests require the built adapter and `LIBREOFFICE_RUNTIME_ENTRY`; source metadata or a skipped runtime test is not qualification evidence.

## Requalify after every Core upgrade

Use a complete installation from the new Core build and a matching-host native
engine package. A previously pruned package alone cannot reveal new dependencies.
The package's helper, installation and `--ui-source` must come from the same build.
Use text-bearing fixtures covering all six formats, standard DOCX comments,
multilingual text and large reports. Install Python 3, Node and Poppler (`pdftotext`)
on the qualification host.

```sh
python3 scripts/minimize-ui-resources.py \
  --package /absolute/native-engine-package \
  --ui-source /absolute/unpruned-install/share/config/soffice.cfg \
  --fixtures /absolute/office-corpus \
  --output .build/ui-minimization
```

On macOS `--ui-source` ends in
`LibreOfficeDev.app/Contents/Resources/config/soffice.cfg`. Pass repeatable
`--font-file /absolute/font.ttf` arguments to register the same fonts in every
helper process. Stabilize missing-font substitution before measuring: the script
rejects a baseline whose page geometry, text or word boxes change between two runs.
Use static document fields; volatile dates or external data cannot qualify exact
equivalence. The script strips credentials and loader overrides from child environments.

The script copies the engine and complete UI tree into a new output directory. It
deletes only from that copy, tries directories before individual files, restores
each rejected trial, and repeats file trials until no more removals pass. Every
trial and the final check run the corpus in fresh helper processes with separate
profiles and PDFs. Nonzero exits (including aborts), deadlines, missing words and
changed page/word geometry reject a deletion. It checks ordered word text and
coordinates, excluding PDF metadata such as creation time. This is a greedy,
corpus-specific minimum, not a proof for every document or rendering feature.

`report.json` records input/UI/font/helper hashes, Core revision, Poppler version,
all deletion decisions and failures, final retained paths and byte counts. Baseline
XML and failure logs remain local for diagnosis. The candidate copy has a changed
payload and is not a releasable package; stage it again with the normal recipe.

Review the result and update `requiredUiResources` and `reviewedUiCoreRevision`.
The mandatory allowlist must cover both backends: a resource removable by native
minimization may still be required by WASM conversion. Ordinary WASM layouts are
retained separately and require reading-runtime qualification before any further pruning.
A smaller native result does not justify removing Writer's annotation layout without a WASM comment conversion check.
The reviewed revision is evidence scope; `engine/core` remains the only source
pin. Stage freshly qualified native packages on each release host and repackage
WASM from its verified compilation. Use `--mode verify` with another new output
directory to compare the checked-in allowlist directly against the complete UI
tree. Qualify the repacked WASM engine and installed native packages with the same
corpus and fonts before release; native minimization alone does not qualify WASM.

Run `pnpm verify:metadata`, `pnpm test` and `pnpm test:packaging`. Packaging hashes
and ships the shared policy; native reuse, prepared-engine validation and both
engine caches reject an old policy. WASM repacking preserves every retained byte,
rebuilds offsets/size and records original and final hashes without recompilation.
