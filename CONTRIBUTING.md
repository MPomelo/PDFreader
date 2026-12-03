# Contributing

PDFreader currently targets Windows 10/11 x64. Keep changes focused on reading,
annotation integrity, selection translation, or a clearly described issue.

## Build

Install Node.js 24+, stable Rust (1.90+), the Visual Studio C++ toolchain and
Windows SDK, and Microsoft Edge WebView2 Runtime. Then:

```powershell
npm ci
npm run desktop:dev
npm run desktop:build
npm run desktop:bundle
```

`desktop:build` creates an EXE; `desktop:bundle` creates the primary NSIS installer.
The launcher also supports a project-local Rust toolchain under `.local` without
requiring that layout for contributors. Commit both dependency lock files.

## Checks

```powershell
python -m pip install pypdf Pillow
npm run test:stage02
npm run test:stage03
npm run test:stage04
npm run test:stage05
npm run test:workspace
npm run test:native
```

Install Poppler and put `pdftoppm` on PATH for the independent PDF rendering
check in `test:stage02` (Windows: `choco install poppler`; CI also locates its bin
directory explicitly). Python is only for test fixtures and independent PDF inspection. Some native
HTTP/credential tests are opt-in (`npm run test:native -- -- --include-ignored`).
They use loopback servers and a temporary dummy credential, not a paid provider.
Desktop UI checks require a Windows desktop and system Edge; see scripts named
`verify-*`. Regenerate fixtures with `python scripts/stage02-fixtures.py` first.
The browser/workspace fixtures explicitly mock translation; never treat them as
proof of a live provider response. Do not add provider calls to CI.

### Desktop PDF benchmark

Use an isolated Windows build with a `local.pomelo.pdfreader.*-qa` Tauri
identifier and pass its corresponding AppData directory. Close other instances
of that QA build first. The harness saves and restores the QA workspace state.

```powershell
npm run bench:pdf -- <qa-exe> <qa-app-data-directory> 3
```

The report under `test-results/pdf-benchmark/` includes each run for a small
paper, a generated 82 MiB scan, and a restored workspace with the paper selected
and two scans in the background. It measures from process launch until the
visible first-page canvas has rendered and until all restored tab headers are
present. It then waits one second before sampling the application's and
WebView2's working sets and timing a switch to a restored scan. Compare
medians on the same Windows host.

For the restore change shipped in 2.2.5, three runs on the same Windows host gave these
medians.

| Measurement | Before | After |
| --- | ---: | ---: |
| Small paper first page | 1.47 s | 1.50 s |
| 82 MiB scan first page | 2.29 s | 2.42 s |
| Three-tab restore, visible first page | 3.34 s | 1.53 s |
| Three-tab restore, all tab headers | 3.37 s | 3.46 s |
| Three-tab restore, working set sample | 784 MiB | 959 MiB |

Background files wait for the first visible PDF to render, with a 1.5 s
timeout. The small paper appeared before either background viewer was
created in all three candidate runs. Whole-file reads preserve the existing
content fingerprint used by reading history and citations. The restore change
addresses startup latency, and large scans still require substantial memory.

### Windows upgrade regression

The Windows Actions job runs `npm run test:windows-upgrade` after bundling. It
verifies the last published installer against its pinned SHA-256, installs it
silently, seeds legacy data, and overlays the candidate in the same directory.
Both installed builds must restore the Markdown document and the PDF on page 2.
The candidate must preserve preferences and migrate the saved conversation.

For local development, supply both NSIS installers built with this Tauri
configuration override. It gives the test its own product and profile.

```json
{
  "identifier": "local.pomelo.pdfreader.upgrade-qa",
  "productName": "PDFreader Upgrade QA",
  "bundle": { "windows": { "nsis": { "installerHooks": null } } }
}
```

Build each version with `npm run tauri -- build --config <qa-config.json>`
and pass the two installer paths to `npm run test:windows-upgrade --`. The
regression requires a fresh QA app data directory and removes its installation
and profile after the run.

For the 2.2.6 data compatibility check, build the published `v2.2.6` tag and the
candidate with the same QA override. Keep the installers in separate directories
if both report version 2.2.6. Run
`npm run test:windows-upgrade -- <previous-qa-installer> <candidate-qa-installer> --from-2.2.6`.
The installed baseline writes the reading position, appearance, draft, chat and
translation settings before the overlay. It also stores a unique synthetic key
in Windows Credential Manager. The candidate checks data recovery, reuses the
key on loopback and verifies that a changed address requires a new key. The test
removes the synthetic credential. The existing CI invocation still tests
migration from 2.2.4.

`npm run test:integrated-workspace` runs after bundling on the Windows worker.
It exercises crash recovery for Markdown and PDF annotations together, saves
the recovered PDF through the Windows file picker, and checks the saved
annotation in PDF.js. With an installed English OCR pack it also runs OCR,
translation through a loopback fixture, chat history persistence and citation
reopening after a restart. The Chinese fixture runs when the corresponding
language pack and font are available. A local run accepts the isolated QA
executable and its fresh Roaming AppData directory as arguments.

### Poppler selection prototype

For desktop testing, set `PDFREADER_POPPLER_DIR` to the absolute path of a trusted,
locally installed Poppler GLib runtime before starting PDFreader. On Windows
x64, the MSYS2 UCRT64 `mingw-w64-ucrt-x86_64-poppler` package and its dependencies
provide the runtime in the `ucrt64\bin` directory. Use a local PDF opened through
the desktop file picker. The Viewer uses Poppler's line positions and the
original PDF.js text layer's character positions for copying and markup. The
text layer has a `data-pdfreader-layout` attribute after it builds a selection
model, which reports the active layout source for that page.

Poppler is opt-in and distributed separately. Review its GPL requirements and
verify the target Windows installer before considering bundling. PDFs that
need a password in the Viewer, have an intrinsic rotation, or cannot be aligned
use the browser layout.

## Release versioning

Keep `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, Git
tags, and GitHub Release titles on one SemVer 2.0.0 naming scheme so Cargo,
NSIS, and the in-app `semver` updater agree:

- Stable releases: `X.Y.Z`, tag `vX.Y.Z`, release title `PDFreader X.Y.Z`,
  installer `PDFreader_X.Y.Z_x64-setup.exe`.
- Release candidates: `X.Y.Z-rcNN` with a hyphen and two-digit sequence
  (`01`–`99`, e.g., `2.2.7-rc01`, `3.5.2-rc01`), tag `vX.Y.Z-rcNN`, release
  title `PDFreader X.Y.Z-rcNN`, installer `PDFreader_X.Y.Z-rcNN_x64-setup.exe`,
  published with `--prerelease --latest=false`. Do not use a fourth dot segment
  (`X.Y.Z.rcNN`) or dot-prefixed leading zeroes (`X.Y.Z-rc.01`).

## PDF.js and licensing

The pinned generic viewer is vendored under `public/pdfjs`. Host integration
lives in `bridge.mjs`, viewer preferences/styles, and the annotation patches.
For the matching upstream version, apply `scripts/patch-pdfjs-notes.mjs`,
`scripts/patch-pdfjs-text-markup.mjs`, `scripts/patch-pdfjs-annotation-workspace.mjs`,
`scripts/patch-pdfjs-textbox-toolbar.mjs`, and `scripts/patch-pdfjs-zoom.mjs` in that
order. Rerun annotation and export checks after upgrading PDF.js.
Run `npm run test:pdfjs-replay` to check the SHA-256 of the pinned official
distribution, replay all five patches and compare the three patched modules
byte for byte. The check repeats the replay to verify idempotence. It also
accepts a previously downloaded archive via `npm run test:pdfjs-replay -- <zip>`.
Keep upstream notices and regenerate both runtime license inventories before
distributing a build. `NOTICE` lists original and third-party components.

Avoid committing API keys, real documents, reading history, application data,
credentials, generated logs, or build/tool caches. Use the original demonstration
PDFs under `docs/assets` when filing a reproducible issue or capturing screenshots.
