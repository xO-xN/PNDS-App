## Internal audio

`audio/controller.js` loads the silent SynthDef and creates one instance per
App-assigned output channel. Use the private bus and channel count supplied in
`PNDS_AUDIO_OUTPUT_BUS` and `PNDS_AUDIO_OUTPUT_CHANNELS`. Keep the source in
`supercollider/source/` and compiled audio in `supercollider/synthdefs/`.

Compile changed SynthDef sources and missing or invalid required artifacts.
Verify the embedded names, filenames and manifest references, then restart
the saved project to load them. Reuse a valid build for control-mapping or
parameter changes when the source and product still match. Find the compiler
contract in the installed `reference/supercollider.md`. Work mode can run the
required compilation, and the assistant can call `compile_synthdefs`.
`pnds check --run --compile` compiles a temporary check copy. Publish and
verify the actual project artifacts before reporting the build complete.

Test audio in PNDS App using the assigned outputs and bottom-bar master volume.
Confirm the saved SynthDefs are loaded and listen to each intended channel.
