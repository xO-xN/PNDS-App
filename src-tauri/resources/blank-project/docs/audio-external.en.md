## External audio

`audio/controller.js` exposes `audio.send(address, args)` for work effects.
Pass typed OSC arguments, such as `[{ type: 'float', value: 0.5 }]`, and
define addresses for the work's own parameters. Set the receiver through
the App's External OSC target, injected as `PNDS_OSC_TARGET`. Standalone
audio tests set the same environment variable before `npm start`.

Register `/pnds/v1/master/gain` on the same UDP listener as the work's
messages. Reserve that address for PNDS Host. Validate one float32 linear
gain in `[0.0, 1.0]` and ramp the gain on every channel of the work's mix
bus. A gain of `0.0` mutes the bus. See the installed `reference/osc.md`
for the contract.

Test with the actual device or adapter. Send a work message through the
controller and adjust the App's bottom-bar volume and `⌘M`. Verify both
kinds of messages on the assigned port and check the resulting bus level.
