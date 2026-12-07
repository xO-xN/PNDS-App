import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { patchTerminalProtocol } from './patch-ghostty-web-protocol.mjs'

// Deliberately local, reviewable compatibility patch to the exact npm release.
// Reject another release rather than silently applying minified-source edits.
const root = new URL('../node_modules/ghostty-web/', import.meta.url)
const js = new URL('dist/ghostty-web.js', root)
const metadata = JSON.parse(
  await readFile(new URL('package.json', root), 'utf8')
)
if (metadata.version !== '0.4.0-next.21.g640db46')
  throw new Error(`Unexpected Ghostty wrapper version: ${metadata.version}`)
const asset = new URL(
  '../src/assets/project-terminal/ghostty-vt.wasm',
  import.meta.url
)
const assetHash = createHash('sha256')
  .update(await readFile(asset))
  .digest('hex')
if (
  assetHash !==
  '569ce7c956d63ad072e5b3b42215da38680e09b8b80536ff068c5d5aac4413e9'
)
  throw new Error(`Unexpected modified Ghostty WASM: ${assetHash}`)
let source = await readFile(js, 'utf8')
const marker =
  '// PNDS ghostty-web 0.4.0-next.21.g640db46 local compatibility patch v5'
const v5Digest =
  'ec77b19018dadeec0686107fcee6ea15fab417059e352c77710936088837f8e4'
const v6Marker = marker.replace('v5', 'v6')
const v6Digest =
  '2af199f8112f41289a8713a357211e75d12fdcd58e73c0da5be4a039d161de84'
const finalMarker = marker.replace('v5', 'v7')
const patchedDigest =
  '9223f07c4f715355e973ec14b629f7acb120796942aa28bfb4da1ceccb668c87'
const digest = () => createHash('sha256').update(source).digest('hex')
const replace = (before, after) => {
  if (!source.includes(before))
    throw new Error(`Missing Ghostty patch anchor: ${before.slice(0, 80)}`)
  source = source.replace(before, after)
}
const replaceSection = (first, next, replacement) => {
  const start = source.indexOf(first)
  const end = source.indexOf(next, start + first.length)
  if (start < 0 || end < 0)
    throw new Error(`Missing Ghostty patch section: ${first}`)
  source = source.slice(0, start) + replacement + source.slice(end)
}
const patchInputFocus = () => {
  replace(
    'A.hasAttribute("tabindex") || A.setAttribute("tabindex", "0"), A.setAttribute("contenteditable", "true")',
    'A.setAttribute("tabindex", "-1"), A.setAttribute("contenteditable", "false")'
  )
  replace(
    '    this.isOpen && this.element && (this.element.focus(), setTimeout(() => {\n      var A;\n      (A = this.element) == null || A.focus();\n    }, 0));',
    '    this.isOpen && this.textarea && (this.positionInput(), this.textarea.focus({ preventScroll: true }));'
  )
  replace(
    '    this.isOpen && this.element && this.element.blur();',
    '    this.isOpen && this.textarea && this.textarea.blur();'
  )
  replace(
    'A.parentElement && A.parentElement.focus();',
    'this.terminal.focus();'
  )
  replace(
    'A.parentElement && A.parentElement.focus();',
    'this.terminal.focus();'
  )
  replace(
    '  cleanupCompositionTextNodes() {\n    if (this.container && this.container.childNodes)',
    '  cleanupCompositionTextNodes() {\n    if (this.inputElement && this.inputElement.tagName === "TEXTAREA") this.inputElement.value = "";\n    if (this.container && this.container.childNodes)'
  )
  replace(
    '  focus() {\n    this.isOpen && this.textarea && (this.positionInput(), this.textarea.focus({ preventScroll: true }));',
    `  positionInput() {
    if (!this.textarea || !this.element || !this.renderer || !this.wasmTerm) return;
    if (this.textarea.style.position === "fixed" && this.textarea.style.zIndex === "1000") return;
    const cursor = this.wasmTerm.getCursor();
    const metrics = this.renderer.getMetrics();
    const canvas = this.renderer.getCanvas().getBoundingClientRect();
    const host = this.element.getBoundingClientRect();
    const styles = {
      position: "absolute",
      left: \`\${canvas.left - host.left - this.element.clientLeft + cursor.x * metrics.width}px\`,
      top: \`\${canvas.top - host.top - this.element.clientTop + cursor.y * metrics.height}px\`,
      width: "1px", height: \`\${metrics.height}px\`,
      fontSize: \`\${this.options.fontSize}px\`, fontFamily: this.options.fontFamily,
      lineHeight: \`\${metrics.height}px\`, clipPath: "none", pointerEvents: "none", zIndex: "0"
    };
    for (const [name, value] of Object.entries(styles)) {
      if (this.textarea.style[name] !== value) this.textarea.style[name] = value;
    }
  }
  focus() {
    this.isOpen && this.textarea && (this.positionInput(), this.textarea.focus({ preventScroll: true }));`
  )
  replace(
    '      const g = this.textarea;\n      this.canvas.addEventListener',
    '      const g = this.textarea;\n      g.addEventListener("keydown", () => this.positionInput(), { capture: true });\n      g.addEventListener("compositionstart", () => this.positionInput());\n      this.canvas.addEventListener'
  )
}
const patchCellMetrics = () => {
  // Keep the font's advance in CSS pixels. Rounding each cell up adds visible
  // tracking; only the Canvas backing store needs whole device pixels.
  replace('E = Math.ceil(g.width)', 'E = g.width')
  replace(
    'this.canvas.width = g * this.devicePixelRatio, this.canvas.height = E * this.devicePixelRatio, this.ctx.scale(this.devicePixelRatio, this.devicePixelRatio)',
    'this.canvas.width = Math.ceil(g * this.devicePixelRatio), this.canvas.height = Math.ceil(E * this.devicePixelRatio), this.ctx.scale(this.canvas.width / g, this.canvas.height / E)'
  )
  replace(
    'this.canvas.width !== D.cols * this.metrics.width * this.devicePixelRatio || this.canvas.height !== D.rows * this.metrics.height * this.devicePixelRatio',
    'this.canvas.width !== Math.ceil(D.cols * this.metrics.width * this.devicePixelRatio) || this.canvas.height !== Math.ceil(D.rows * this.metrics.height * this.devicePixelRatio)'
  )
  // renderer.resize already owns CSS/device sizing and the drawing transform.
  replace(
    '    const A = this.renderer.getMetrics();\n    this.canvas.width = A.width * this.cols, this.canvas.height = A.height * this.rows, this.canvas.style.width = `${A.width * this.cols}px`, this.canvas.style.height = `${A.height * this.rows}px`, this.renderer.render',
    '    this.renderer.render'
  )
  replace(
    '        const g = this.renderer.getMetrics();\n        this.canvas.width = g.width * A, this.canvas.height = g.height * Q, this.canvas.style.width = `${g.width * A}px`, this.canvas.style.height = `${g.height * Q}px`, this.resizeEmitter.fire',
    '        this.resizeEmitter.fire'
  )
}
const patchWideCursor = () => {
  replace(
    '          o != null && o[A] && (this.ctx.save(), this.ctx.beginPath(), this.ctx.rect(g, E, this.metrics.width, this.metrics.height), this.ctx.clip(), this.renderCellText(o[A], A, Q, this.theme.cursorAccent), this.ctx.restore());',
    '          if (o) {\n            let pndsColumn = A;\n            while (pndsColumn > 0 && o[pndsColumn]?.width === 0) pndsColumn--;\n            const pndsCell = o[pndsColumn];\n            if (pndsCell) {\n              this.ctx.save();\n              this.ctx.beginPath();\n              this.ctx.rect(g, E, this.metrics.width, this.metrics.height);\n              this.ctx.clip();\n              this.renderCellText(pndsCell, pndsColumn, Q, this.theme.cursorAccent);\n              this.ctx.restore();\n            }\n          }'
  )
}
const patchReadableRows = () => {
  // Full font metrics keep descenders safe; 13px text gets a 17px row.
  replace(
    'const g = Q.measureText("M"), E = g.width, C = g.actualBoundingBoxAscent || this.fontSize * 0.8, I = g.actualBoundingBoxDescent || this.fontSize * 0.2, D = Math.ceil(C + I) + 2, o = Math.ceil(C) + 1;',
    'const g = Q.measureText("M"), E = g.width, C = g.fontBoundingBoxAscent || g.actualBoundingBoxAscent || this.fontSize * 0.8, I = g.fontBoundingBoxDescent || g.actualBoundingBoxDescent || this.fontSize * 0.2, D = Math.max(Math.ceil(C + I), Math.round(this.fontSize * 17 / 13)), o = Math.round(C + (D - C - I) / 2);'
  )
}
const patchTerminalTheme = () => {
  // The initial configuration and live color changes share the WASM ABI.
  replaceSection(
    '  constructor(A, Q, g = 80, E = 24, C) {',
    '  get cols() {',
    `  constructor(exports, memory, cols = 80, rows = 24, config) {
    this.viewportBufferPtr = 0;
    this.viewportBufferSize = 0;
    this.cellPool = [];
    this.graphemeBuffer = null;
    this.graphemeBufferPtr = 0;
    this.exports = exports;
    this.memory = memory;
    this._cols = cols;
    this._rows = rows;
    this.handle = this.withConfig(config, ptr =>
      exports.ghostty_terminal_new_with_config(cols, rows, ptr)
    );
    if (!this.handle) throw new Error("Failed to create terminal");
    this.initCellPool();
  }
  withConfig(config, apply) {
    if (!config) return apply(0);
    const ptr = this.exports.ghostty_wasm_alloc_u8_array(f);
    if (!ptr) throw new Error("Failed to allocate config (out of memory)");
    try {
      const data = new DataView(this.memory.buffer, ptr, f);
      data.setUint32(0, config.scrollbackLimit ?? 10000, true);
      data.setUint32(4, config.fgColor ?? 0, true);
      data.setUint32(8, config.bgColor ?? 0, true);
      data.setUint32(12, config.cursorColor ?? 0, true);
      for (let i = 0; i < 16; i++) {
        data.setUint32(16 + 4 * i, config.palette?.[i] ?? 0, true);
      }
      return apply(ptr);
    } finally {
      this.exports.ghostty_wasm_free_u8_array(ptr, f);
    }
  }
  setTheme(config) {
    this.withConfig(config, ptr => this.exports.ghostty_terminal_set_theme(this.handle, ptr));
  }
`
  )
  replace(
    '          this.renderer && console.warn("ghostty-web: theme changes after open() are not yet fully supported");',
    '          this.wasmTerm?.setTheme(this.buildWasmConfig());\n          this.renderer?.setTheme(this.options.theme);'
  )
}
// Upgrade only the exact previously installed patch; never accept unknown edits.
for (const [version, previousDigest] of [
  [1, '8ad0305b961834412a1ca831adf11b78c42cea13784527e78253ee442624f596'],
  [2, '2d1b1ce5dba132f485fd62b941c0f0e01ae25ffe16f39a8940acc8657645d99f'],
  [3, '213b2a775d261714d1db755881ceeb5c3d369747e0420407bd6b451d0da275eb'],
  [4, '5da1e667dae56dd5a3800352348d3e326ea8c9205b90bc1fa7d3b3f1380dea94'],
]) {
  const previous = `// PNDS ghostty-web 0.4.0-next.21.g640db46 local compatibility patch v${version}`
  if (!source.startsWith(previous) || digest() !== previousDigest) continue
  if (version === 1) patchInputFocus()
  if (version <= 2) patchCellMetrics()
  if (version <= 3) patchWideCursor()
  patchReadableRows()
  source = source.replace(previous, marker)
  if (digest() !== v5Digest)
    throw new Error('Ghostty input-focus patch produced unexpected bytes')
}
if (
  !source.startsWith(marker) &&
  !source.startsWith(v6Marker) &&
  !source.startsWith(finalMarker)
) {
  const originalDigest = digest()
  if (
    originalDigest !==
    '457cb34280030cac3eb177707ccf838dc74577ba02d106f957f656df33ae8547'
  )
    throw new Error(`Unexpected Ghostty release bytes: ${originalDigest}`)
  // The uint32 ABI masks RGB bytes. Bit 24 distinguishes explicit pure black
  // from the upstream zero = unspecified sentinel, without changing RGB.
  replace(
    'return Number.isNaN(E) ? 0 : E;',
    'return Number.isNaN(E) ? 0 : E === 0 ? 0x1000000 : E;'
  )
  replace(
    'return g << 16 | E << 8 | C;',
    'return (g << 16 | E << 8 | C) || 0x1000000;'
  )
  replace(
    '  startRenderLoop() {',
    `  setVisible(A) {
    if (this.renderVisible === A) return;
    this.renderVisible = A;
    if (this.animationFrameId !== undefined) cancelAnimationFrame(this.animationFrameId);
    this.animationFrameId = undefined;
    if (A && this.isOpen && !this.isDisposed) {
      this.renderer.render(this.wasmTerm, true, this.viewportY, this, this.scrollbarOpacity);
      this.startRenderLoop();
    }
  }
  startRenderLoop() {`
  )
  replace(
    'if (!this.isDisposed && this.isOpen) {',
    'if (!this.isDisposed && this.isOpen && this.renderVisible !== false) {'
  )
  replace(
    'else\n          N += " ";',
    'else if (!t || t.width !== 0)\n          N += " ";'
  )
  replace(
    'this.awaitingEcho && (this.awaitingEcho = !1, this.renderer && this.wasmTerm && this.renderer.render',
    'this.awaitingEcho && (this.awaitingEcho = !1, this.renderVisible !== false && this.renderer && this.wasmTerm && this.renderer.render'
  )
  // A local WASM URL is mandatory; the default inline data URI defeats CSP and
  // duplicates the binary in the JS chunk. This app never calls upstream init().
  const begin = source.indexOf('  static async load(A) {')
  const end = source.indexOf('  static async loadFromPath(A) {', begin)
  if (begin < 0 || end < 0)
    throw new Error('Missing Ghostty local-loader anchors')
  source =
    source.slice(0, begin) +
    `  static async load(A) {
    if (!A) throw new Error("PNDS requires a local Ghostty WASM URL");
    return q.loadFromPath(A);
  }
` +
    source.slice(end)
  patchInputFocus()
  patchCellMetrics()
  patchWideCursor()
  patchReadableRows()
  source = `${marker}\n${source}`
}
if (source.startsWith(marker)) {
  if (digest() !== v5Digest)
    throw new Error('Ghostty v5 wrapper bytes do not match the pinned patch')
  patchTerminalProtocol(replace, replaceSection)
  source = source.replace(marker, v6Marker)
  if (digest() !== v6Digest)
    throw new Error('Ghostty terminal protocol patch produced unexpected bytes')
}
if (source.startsWith(v6Marker)) {
  if (digest() !== v6Digest)
    throw new Error('Ghostty v6 wrapper bytes do not match the pinned patch')
  patchTerminalTheme()
  source = source.replace(v6Marker, finalMarker)
  if (digest() !== patchedDigest)
    throw new Error(
      `Ghostty terminal theme patch produced unexpected bytes: ${digest()}`
    )
  await writeFile(js, source)
}
if (digest() !== patchedDigest)
  throw new Error('Patched Ghostty wrapper bytes do not match the pinned patch')
const types = new URL('dist/index.d.ts', root)
const originalDeclarations = await readFile(types, 'utf8')
let declarations = originalDeclarations
if (!declarations.includes('setVisible(visible: boolean): void;')) {
  const anchor = 'export declare class Terminal implements ITerminalCore {'
  if (!declarations.includes(anchor))
    throw new Error('Missing Ghostty Terminal declaration')
  declarations = declarations.replace(
    anchor,
    `${anchor}\n    /** PNDS: pause painting while preserving VT state and input/output. */\n    setVisible(visible: boolean): void;`
  )
}
const focusDeclaration = 'setFocused(focused: boolean): void;'
if (!declarations.includes(focusDeclaration))
  declarations = declarations.replace(
    '    setVisible(visible: boolean): void;',
    `    setVisible(visible: boolean): void;\n    /** PNDS: report the effective focus of the terminal surface. */\n    ${focusDeclaration}`
  )
if (declarations !== originalDeclarations) await writeFile(types, declarations)
console.log(`Patched local Ghostty surface: ${fileURLToPath(js)}`)
