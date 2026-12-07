// Apply terminal protocol changes to the exact v5 wrapper. Ghostty owns
// escape-sequence parsing and key encoding. These edits connect that state to
// the DOM input and Canvas paths in the npm package.
export function patchTerminalProtocol(replace, replaceSection) {
  replaceSection(
    '  encode(A) {',
    '  dispose() {',
    `  configureForTerminal(terminal) {
    return terminal?.configureKeyEncoder(this.encoder);
  }
  encode(event) {
    const exports = this.exports;
    const resultPtr = exports.ghostty_wasm_alloc_opaque();
    if (!resultPtr) throw new Error("Failed to allocate key event pointer");
    const result = exports.ghostty_key_event_new(0, resultPtr);
    const handle = new DataView(exports.memory.buffer).getUint32(resultPtr, true);
    exports.ghostty_wasm_free_opaque(resultPtr);
    if (result !== 0) throw new Error("Failed to create key event: " + result);

    const utf8 = event.utf8 ? new TextEncoder().encode(event.utf8) : null;
    let textPtr = 0, outputPtr = 0, writtenPtr = 0;
    const capacity = 32 + (utf8?.length ?? 0) * 4;
    try {
      exports.ghostty_key_event_set_action(handle, event.action);
      exports.ghostty_key_event_set_key(handle, event.key);
      exports.ghostty_key_event_set_mods(handle, event.mods);
      exports.ghostty_key_event_set_consumed_mods(handle, event.consumedMods ?? 0);
      exports.ghostty_key_event_set_unshifted_codepoint(handle, event.unshiftedCodepoint ?? 0);
      if (utf8) {
        textPtr = exports.ghostty_wasm_alloc_u8_array(utf8.length);
        if (!textPtr) throw new Error("Failed to allocate key text");
        new Uint8Array(exports.memory.buffer, textPtr, utf8.length).set(utf8);
        exports.ghostty_key_event_set_utf8(handle, textPtr, utf8.length);
      }
      outputPtr = exports.ghostty_wasm_alloc_u8_array(capacity);
      writtenPtr = exports.ghostty_wasm_alloc_usize();
      if (!outputPtr || !writtenPtr) throw new Error("Failed to allocate encoded key");
      const status = exports.ghostty_key_encoder_encode(this.encoder, handle, outputPtr, capacity, writtenPtr);
      if (status !== 0) throw new Error("Failed to encode key: " + status);
      const length = new DataView(exports.memory.buffer).getUint32(writtenPtr, true);
      return new Uint8Array(exports.memory.buffer, outputPtr, length).slice();
    } finally {
      exports.ghostty_key_event_free(handle);
      if (textPtr) exports.ghostty_wasm_free_u8_array(textPtr, utf8.length);
      if (outputPtr) exports.ghostty_wasm_free_u8_array(outputPtr, capacity);
      if (writtenPtr) exports.ghostty_wasm_free_usize(writtenPtr);
    }
  }
`
  )
  replaceSection(
    '  getCursor() {',
    '  /**\n   * Get default colors',
    `  getCursor() {
    this.update();
    const x = this.exports.ghostty_render_state_get_cursor_x(this.handle);
    const y = this.exports.ghostty_render_state_get_cursor_y(this.handle);
    const presentation = this.exports.ghostty_render_state_get_cursor_presentation?.(this.handle);
    return {
      x, y, viewportX: x, viewportY: y,
      visible: this.exports.ghostty_render_state_get_cursor_visible(this.handle),
      blinking: presentation === undefined ? undefined : (presentation & 1) !== 0,
      style: presentation === undefined ? undefined : presentation > 4 ? "bar" : presentation > 2 ? "underline" : "block"
    };
  }
  configureKeyEncoder(encoder) {
    return this.exports.ghostty_terminal_configure_key_encoder?.(this.handle, encoder);
  }
  setCursorDefaults(style, blinking) {
    const steady = style === "bar" ? 6 : style === "underline" ? 4 : 2;
    this.exports.ghostty_terminal_set_cursor_defaults?.(this.handle, steady - Number(blinking));
  }
  setFocused(focused) {
    this.exports.ghostty_terminal_set_focused?.(this.handle, focused);
  }
`
  )

  replace(
    'constructor(A, Q, g, E, C, I, D, o, w, s) {\n    this.keydownListener',
    'constructor(A, Q, g, E, C, I, D, o, w, s, getTerminal) {\n    this.getTerminal = getTerminal;\n    this.pressedKeys = new Set();\n    this.keydownListener'
  )
  replace(
    '    typeof this.container.hasAttribute',
    `    this.keyupListener = event => this.handleKeyDown(event, u.RELEASE);
    this.inputBlurListener = () => this.pressedKeys.clear();
    this.container.addEventListener("keyup", this.keyupListener);
    this.inputElement?.addEventListener("blur", this.inputBlurListener);
    typeof this.container.hasAttribute`
  )
  replace(
    '  dispose() {\n    this.isDisposed || (this.keydownListener',
    `  dispose() {
    this.container.removeEventListener("keyup", this.keyupListener);
    this.inputElement?.removeEventListener("blur", this.inputBlurListener);
    this.pressedKeys.clear();
    this.isDisposed || (this.keydownListener`
  )
  replaceSection(
    '  isPrintableCharacter(A) {',
    '  /**\n   * Handle paste event',
    String.raw`  isPrintableCharacter(event) {
    return [...event.key].length === 1;
  }
  handleKeyDown(event, action = event.repeat ? u.REPEAT : u.PRESS) {
    const releasing = action === u.RELEASE;
    const wasPressed = releasing && this.pressedKeys.delete(event.code);
    if (this.isDisposed || this.isComposing || event.isComposing || event.keyCode === 229 || event.key === "Dead")
      return;
    if (releasing && !wasPressed) return;

    if (!releasing) {
      this.onKeyCallback?.({ key: event.key, domEvent: event });
      if (this.customKeyEventHandler?.(event)) {
        event.preventDefault();
        return; // Reserved application shortcuts still bubble.
      }
      if (event.metaKey && event.code === "KeyV") return;
      if (event.metaKey && event.code === "KeyC") {
        if (this.onCopyCallback?.()) event.preventDefault();
        return;
      }
    }

    const terminal = this.getTerminal?.();
    const modes = this.encoder.configureForTerminal(terminal);
    const keyboardFlags = modes ?? 0;
    if (releasing && (keyboardFlags & 2) === 0) return;
    if (modes === undefined && this.getModeCallback)
      this.encoder.setOption(H.CURSOR_KEY_APPLICATION, this.getModeCallback(1));

    const key = this.mapKeyCode(event.code);
    const text = this.isPrintableCharacter(event) ? event.key : "";
    const textInput = text && !event.ctrlKey && !event.altKey && !event.metaKey;
    const modifiers = this.extractModifiers(event);
    const keypadApplication = event.code.startsWith("Numpad") && terminal?.getMode(66);
    if (textInput && !releasing && !keypadApplication && (keyboardFlags === 0 || key === null)) {
      event.preventDefault();
      this.onDataCallback(text);
      this.recordKeyDownData(text);
      return;
    }
    if (key === null) return;

    try {
      // Keep Shift+Return as Return in a legacy shell. In negotiated modes
      // the Ghostty encoder supplies the distinct modified sequence.
      const encoded = keyboardFlags === 0 && key === i.ENTER && modifiers === r.SHIFT
        ? "\r"
        : new TextDecoder().decode(this.encoder.encode({
            action, key, mods: modifiers, utf8: text,
            consumedMods: textInput && event.shiftKey ? r.SHIFT : r.NONE,
            unshiftedCodepoint: text.toLowerCase().codePointAt(0),
          }));
      event.preventDefault();
      event.stopPropagation();
      if (!encoded) return;
      if (!releasing) {
        if (keyboardFlags & 2) this.pressedKeys.add(event.code);
        this.recordKeyDownData(textInput ? text : encoded);
      }
      this.onDataCallback(encoded);
    } catch (error) {
      console.warn("Failed to encode key:", event.code, error);
    }
  }
`
  )
  replace(
    '      this.wasmTerm = this.ghostty.createTerminal(this.cols, this.rows, Q),',
    `      this.wasmTerm = this.ghostty.createTerminal(this.cols, this.rows, Q);
      this.wasmTerm.setCursorDefaults(this.options.cursorStyle, this.options.cursorBlink);
      `
  )
  replace(
    '        this.textarea,\n        D\n      ), this.selectionManager',
    '        this.textarea,\n        D,\n        () => this.wasmTerm\n      ), this.selectionManager'
  )
  replace(
    '      const E = this.canvas, C = this.renderer, I = this.wasmTerm, D = {',
    '      const E = this.canvas, C = this.renderer, D = {'
  )
  replace(
    'hasMouseTracking: () => (I == null ? void 0 : I.hasMouseTracking()) ?? !1,',
    'hasMouseTracking: () => this.wasmTerm?.hasMouseTracking() ?? false,'
  )
  replace(
    'hasSgrMouseMode: () => (I == null ? void 0 : I.getMode(1006, !1)) ?? !0,',
    'hasSgrMouseMode: () => this.wasmTerm?.getMode(1006) ?? true,'
  )
  replace(
    'this.wasmTerm = this.ghostty.createTerminal(this.cols, this.rows, A), this.renderer.clear(), this.currentTitle = "";',
    `this.wasmTerm = this.ghostty.createTerminal(this.cols, this.rows, A);
    this.wasmTerm.setCursorDefaults(this.options.cursorStyle, this.options.cursorBlink);
    this.wasmTerm.setFocused(this.focused ?? false);
    this.renderer.clear();
    this.currentTitle = "";`
  )
  replace(
    '  setVisible(A) {',
    `  setFocused(focused) {
    this.focused = focused;
    this.wasmTerm?.setFocused(focused);
    this.processTerminalResponses();
  }
  setVisible(A) {`
  )

  replaceSection(
    '    }, this.handleWheel = (g) => {',
    '    }, this.handleMouseDown = (g) => {',
    String.raw`    }, this.handleWheel = (event) => {
      if (this.customWheelEventHandler?.(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      // Let the input handler send the real wheel report in mouse mode.
      if (this.wasmTerm?.hasMouseTracking()) return;
      event.preventDefault();
      event.stopPropagation();
      if (this.wasmTerm?.isAlternateScreen()) {
        if (!this.wasmTerm.getMode(1007)) return;
        const prefix = this.wasmTerm.getMode(1) ? "\x1BO" : "\x1B[";
        const direction = event.deltaY > 0 ? "B" : "A";
        const count = Math.min(Math.abs(Math.round(event.deltaY / 33)), 5);
        for (let i = 0; i < count; i++) this.dataEmitter.fire(prefix + direction);
        return;
      }
      const delta = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL
        ? event.deltaY / (this.renderer?.getMetrics().height ?? 20)
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? event.deltaY * this.rows
          : event.deltaY;
      if (delta !== 0) this.smoothScrollTo(this.viewportY - delta);
`
  )
  replace(
    'this.sendMouseEvent(g, Q.col, Q.row, !1, A), A.preventDefault();',
    'this.sendMouseEvent(g, Q.col, Q.row, !1, A), A.preventDefault(), A.stopPropagation();'
  )

  replace(
    'this.cursorVisible = !0, this.lastCursorPosition = { x: 0, y: 0 }, ',
    ''
  )
  replace(
    '], this.metrics = this.measureFont(), this.cursorBlink && this.startCursorBlink();',
    '], this.metrics = this.measureFont();'
  )
  replace(
    '    var U;\n    this.currentBuffer = A;',
    `    var U;
    const now = performance.now();
    if (A.getMode?.(2026)) {
      this.syncStarted ??= now;
      // A program that never closes the frame must not freeze the terminal.
      if (now - this.syncStarted < 1000) return;
    } else {
      this.syncStarted = undefined;
    }
    this.currentBuffer = A;`
  )
  replaceSection(
    '    const s = I.x !== this.lastCursorPosition.x',
    '    const h = this.selectionManager',
    `    const style = I.style ?? this.cursorStyle;
    const blinking = I.blinking ?? this.cursorBlink;
    const previous = this.lastCursor;
    const cursorChanged = !previous || previous.x !== I.x || previous.y !== I.y ||
      previous.style !== style || previous.blinking !== blinking ||
      previous.enabled !== I.visible || previous.viewportY !== g;
    if (cursorChanged) this.blinkStarted = now;
    const drawCursor = g === 0 && !!I.visible &&
      (!blinking || Math.floor((now - this.blinkStarted) / 530) % 2 === 0);
`
  )
  replace(
    '    for (let M = 0; M < D.rows; M++) {\n      if (!e.has(M))',
    `    if (cursorChanged || drawCursor !== previous?.painted) {
      if (previous?.painted && previous.y < D.rows) e.add(previous.y);
      if (drawCursor) e.add(I.y);
    }
    if (e.size) this.defaultBackground = A.getColors().background;
    for (let M = 0; M < D.rows; M++) {
      if (!e.has(M))`
  )
  replace(
    '    g === 0 && I.visible && this.cursorVisible && this.renderCursor(I.x, I.y), E && C > 0 && this.renderScrollbar(g, o, D.rows, C), this.lastCursorPosition = { x: I.x, y: I.y }, A.clearDirty();',
    `    if (drawCursor && e.has(I.y)) this.renderCursor(I.x, I.y, style);
    if (E && C > 0) this.renderScrollbar(g, o, D.rows, C);
    this.lastCursor = { x: I.x, y: I.y, style, blinking, enabled: I.visible, viewportY: g, painted: drawCursor };
    A.clearDirty();`
  )
  replace(
    'A.flags & G.INVERSE && (o = A.fg_r, w = A.fg_g, s = A.fg_b), o === 0 && w === 0 && s === 0 || (this.ctx.fillStyle = this.rgbToCSS(o, w, s), this.ctx.fillRect(E, C, I, this.metrics.height));',
    `if (A.flags & G.INVERSE) [o, w, s] = [A.fg_r, A.fg_g, A.fg_b];
    const bg = this.defaultBackground;
    if (o === bg?.r && w === bg.g && s === bg.b) return;
    this.ctx.fillStyle = this.rgbToCSS(o, w, s);
    this.ctx.fillRect(E, C, I, this.metrics.height);`
  )
  replaceSection(
    '  renderCursor(A, Q) {',
    '  /**\n   * Update theme colors',
    `  renderCursor(column, row, style) {
    const { width, height } = this.metrics;
    const line = this.currentBuffer?.getLine(row);
    // A zero-width cell is a continuation only immediately after a wide
    // glyph. A right-edge wrap pad also has width zero.
    const head = line?.[column]?.width === 0 && line[column - 1]?.width === 2
      ? column - 1
      : column;
    const cell = line?.[head];
    const x = head * width, y = row * height;
    const span = width * Math.max(1, cell?.width ?? 1);
    this.ctx.fillStyle = this.theme.cursor;
    switch (style) {
      case "block":
        this.ctx.fillRect(x, y, span, height);
        if (cell && cell.width > 0) {
          this.ctx.save();
          this.ctx.beginPath();
          this.ctx.rect(x, y, span, height);
          this.ctx.clip();
          this.renderCellText(cell, head, row, this.theme.cursorAccent);
          this.ctx.restore();
        }
        break;
      case "underline": {
        const thickness = Math.max(2, Math.floor(height * 0.15));
        this.ctx.fillRect(x, y + height - thickness, span, thickness);
        break;
      }
      case "bar":
        this.ctx.fillRect(column * width, y, Math.max(2, Math.floor(width * 0.15)), height);
        break;
    }
  }
`
  )
  replace(
    '    A && !this.cursorBlink ? (this.cursorBlink = !0, this.startCursorBlink()) : !A && this.cursorBlink && (this.cursorBlink = !1, this.stopCursorBlink());',
    '    this.cursorBlink = A;'
  )
  replace('  dispose() {\n    this.stopCursorBlink();\n  }', '  dispose() {}')
  replace(
    '          this.renderer && (this.renderer.setCursorStyle(this.options.cursorStyle), this.renderer.setCursorBlink(this.options.cursorBlink));',
    `          this.wasmTerm?.setCursorDefaults(this.options.cursorStyle, this.options.cursorBlink);
          this.renderer?.setCursorStyle(this.options.cursorStyle);
          this.renderer?.setCursorBlink(this.options.cursorBlink);`
  )
  replace(
    'this.cols = A, this.rows = Q, this.wasmTerm.resize(A, Q), this.renderer.resize(A, Q);',
    'this.cols = A, this.rows = Q, this.wasmTerm.resize(A, Q);'
  )
}
