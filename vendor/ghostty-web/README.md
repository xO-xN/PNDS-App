# PNDS Ghostty WASM candidate

This directory records the source and build provenance of the modified local asset at `src/assets/project-terminal/ghostty-vt.wasm`. The npm package keeps its own published WASM.

`provenance.json` fixes the published wrapper, Ghostty core commit, official Zig SDK, patches and artifact hashes. The ESM patch keeps one textarea aligned with the VT cursor and preserves fractional CSS glyph advances and centered 17px production rows. Patch v6 connects keyboard and cursor modes to the wrapper, draws wide block cursors across both cells, handles mouse reporting, preserves black backgrounds and defers synchronized Canvas frames. Patch v7 updates the active VT and renderer when `options.theme` changes. The original npm ESM and exact v1 through v6 upgrades produce the same recorded v7 hash.

The wrapper is pinned to `ghostty-web@0.4.0-next.21.g640db46`; the core is the wrapper's git submodule `5714ed07a1012573261b7b7e3ed2add9c1504496`.

Apply the upstream `ghostty-wasm-api.patch`, then the PNDS patches in the order below. The protocol patch supplies the active VT's key encoder configuration, cursor style and blink state. It queues keyboard flag queries, terminal mode queries and focus reports with the existing VT responses. `terminal-theme.patch` reuses Ghostty's dynamic palette to update the default colors and standard 16 ANSI colors while retaining the buffers and program overrides.

The page-reuse fix retains the actual backing allocation and grapheme capacity when pruning a grown page. The zero-initialization fixes account for the WASM allocator recycling nonzero blocks, whereas the native page allocator's mmap-backed storage starts zeroed. ReleaseSmall otherwise omitted the safety-mode memset and could hang during a resize/write/reuse sequence.

## Rebuild

Use an unpacked official Zig **0.15.2**, verified against the SDK SHA in `provenance.json`. No system Zig or SDK installation is needed. Obtain a clean core checkout/archive at the exact commit above and verify the immutable source and patch hashes. Use a separate disposable source directory and output directory. Apply, in order:

```sh
patch -p1 < /absolute/path/to/vendor/ghostty-web/ghostty-wasm-api.patch
patch -p1 < /absolute/path/to/vendor/ghostty-web/PageList-capacity-zero.patch
patch -p1 < /absolute/path/to/vendor/ghostty-web/terminal-protocol.patch
patch -p1 < /absolute/path/to/vendor/ghostty-web/terminal-theme.patch
/path/to/zig-0.15.2/zig build lib-vt \
  -Dtarget=wasm32-freestanding -Doptimize=ReleaseSmall \
  --prefix /absolute/path/to/modified-output
shasum -a 256 /absolute/path/to/modified-output/bin/ghostty-vt.wasm
```

The expected artifact is **427,688 bytes**, SHA-256 `569ce7c956d63ad072e5b3b42215da38680e09b8b80536ff068c5d5aac4413e9`. Zig verifies the package hashes in the upstream `build.zig.zon` files. The macOS build runner can resolve additional lazy build-graph dependencies before it builds the VT-only target.

As a toolchain control, repeat from a clean source with only the upstream API patch. The published next WASM is **423,939 bytes**, SHA-256 `794191ccd9f469ed0d49ebcb3e6b326d64279b91752b71ad80a3d89ff1f26416`. The current archive at the same Git commit has a different download hash from the original qualification archive. Rebuilding with the first two patches reproduced the previous PNDS asset byte for byte, as recorded by `preProtocolControlSha256`.

On the qualification machine, the official arm64 Zig build runner could not link against its arm64e-only SDK stubs. The verified official x86_64 Zig SDK ran under Rosetta. Because the installed Command Line Tools' `libxcrun` had no x86 slice, a temporary PATH-only `xcrun` shim delegated to `/usr/bin/arch -arm64 /usr/bin/xcrun`. No toolchain source or system SDK was changed. This is a host build workaround, not a WASM runtime requirement and not evidence of Intel App acceptance.

After a verified rebuild, deliberately replace the versioned local asset and update its provenance, install-time checksum check and qualifier only if the hash changed for an understood reason. Never copy it over `node_modules/ghostty-web/ghostty-vt.wasm`.

## Validation and distribution

`node scripts/verify-project-terminal-wasm.mjs` uses this same explicit modified asset with the pinned installed wrapper. It exercises finite byte budgets, five Unicode corpora across multiple widths, rendered state/graphemes, memory plateau and repeated resize/write/render/free. A Node/WASM pass does not qualify physical IME, target CLI, WebKit, process RSS, dual-architecture App runtime or audio/monitor coexistence.

The original notices for Coder, Ghostty contributors, uucode/Unicode, zlib and Zig, with modification provenance, are distributed in `src-tauri/licenses/GHOSTTY-WEB.txt`. The source patches remain in the repository for audit and reproducibility. Adoption status and host evidence belong in `docs/acceptance/v1.7.0-beta.5-terminal-adoption.md`.
