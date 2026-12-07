# Open Sound Control (OSC) Protocol

Open Sound Control (OSC) is a real-time message protocol for synthesizers, multimedia software and interactive devices. It usually carries typed address messages such as `/filter/cutoff` over UDP. OSC carries control and events, not the audio stream itself.

## OSC routing in PNDS

| Audio mode | Receiver                                  | Message and target ownership                                                                        |
| ---------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Internal   | App-managed scsynth                       | The project uses standard scsynth OSC for SynthDefs, nodes and buffers; the Host injects its target |
| External   | Configured external synthesizer or device | The work defines musical message semantics; the Host injects the applied external OSC target        |
| None       | No audio target                           | Score pages and network interaction may run without producing sound                                 |

The work defines mappings from touches and parameters to sound; these artistic semantics differ from Host-owned target configuration. See [injected environment variables](./runtime-contract.md#3-environment-variables-the-app-injects) for `PNDS_OSC_TARGET`, and [Audio modes](./audio-modes.md) for comparison. An external-target change applies at the next start or explicit restart.

After changing SCD, compile from its creation-mode file toolbar, then restart to adopt `.scsyndef` output. Source, artifact and compilation requirements belong to [the SynthDef compilation contract](./supercollider.md#the-synthdef-compilation-contract).

## External master volume v1

In External mode, project messages and App master volume share the run's `PNDS_OSC_TARGET`, a single `host:port`. The receiver dispatches messages by OSC address on that UDP port. Authors and agents reserve `/pnds/v1/master/gain` for the PNDS Host and register its gain handler on the same receiver. Give the work addresses of its own, such as `/score/note`. For a device with a vendor-specific protocol, point the External OSC target at an adapter that receives and translates both kinds of messages. [App setup](../app-tutorial.md#external-master-volume) · [Authoring guide](../template-guide.md#wire-external-master-volume)

| Field     | Contract                                                          |
| --------- | ----------------------------------------------------------------- |
| Address   | `/pnds/v1/master/gain`                                            |
| Type tag  | `,f`, one OSC float32                                             |
| Value     | Finite linear amplitude gain in `[0.0, 1.0]`                      |
| Meaning   | Set the same absolute gain on every channel of the assigned bus   |
| Lifecycle | Triggered by the fader, speaker button or `⌘M` in a ready session |

100% sends `1.0` (0 dB), 80% sends approximately `0.501187` (−6 dB) and 0% sends `0.0` (mute). For other positive values the curve is `10 ^ (30 × (percent / 100 − 1) / 20)`. Repeated messages set the same gain each time. The receiver matches the address and argument type and discards extra arguments, nonfinite values and out-of-range values. An adapter can convert positive values to `20 × log10(gain)` for a dB fader and map `0.0` to device mute. [OSC 1.0 specification](https://opensoundcontrol.stanford.edu/spec-1_0.html)

The App coalesces pending fader updates and sends the latest value at about 33 ms intervals. Mute takes priority and replaces queued fader values. The device keeps its current level when a session starts, restarts or ends. Unmute restores the most recent nonzero value successfully sent in that session. If the session began with mute, use the fader to choose a level.

“OSC sent” reports a completed local UDP write. Verify application in the receiver or on the device meter. This v1 protocol is one-way. UDP can drop or reorder packets, and an earlier positive gain can arrive after a mute. [UDP delivery and ordering](https://www.rfc-editor.org/rfc/rfc8085.html#section-3.3)

### SuperCollider reference receiver

Evaluate both blocks in SuperCollider on the receiving machine. The first defines the receiver and a multichannel gain stage with a shared short ramp. The local example uses `127.0.0.1:57120`. Register the work's own `OSCdef` handlers on that port as well. Pass the work's actual listen port and the PNDS App machine's source IP to the receiver function.

```supercollider
(
~installPndsVolume = { |applyGain, port = 57120, hostIP = "127.0.0.1"|
    if(thisProcess.openUDPPort(port).not) {
        Error("Cannot open the PNDS OSC volume port").throw;
    };
    OSCdef(\pndsExternalVolume, { |msg, time, sender|
        var gain = msg[1];
        if((sender.ip == hostIP) and: { msg.size == 2 }
            and: { gain.isFloat }
            and: { (gain >= 0.0) and: { gain <= 1.0 } }) {
            applyGain.value(gain);
        };
    }, '/pnds/v1/master/gain', recvPort: port);
};

~pndsExternalGainDef = { |channels|
    SynthDef(\pndsExternalGain, { |inBus = 0, outBus = 0, gain = 0.25|
        Out.ar(outBus, In.ar(inBus, channels) * Ramp.kr(gain, 0.03));
    });
};
)
```

This example uses four channels. Set the server's output count for your device before booting external scsynth. Route the project's source nodes to `~pndsMix.index` and place them before `~pndsMaster`. Choose the output bus and device gain for the room.

```supercollider
(
s.waitForBoot {
    var channels = 4;
    ~pndsMix = Bus.audio(s, channels);
    ~pndsExternalGainDef.(channels).add;
    s.sync;
    ~pndsMaster = Synth.tail(s.defaultGroup, \pndsExternalGain, [
        \inBus, ~pndsMix.index, \outBus, 0, \gain, 0.25
    ]);
    ~installPndsVolume.({ |gain| ~pndsMaster.set(\gain, gain) });
};
)
```

On the target device, verify that 80% is about 6 dB lower than 100% on every channel. Check mute, restore and the initial device level after launch. Use the device meter to check headroom through the external bus and downstream outputs at full gain. [SuperCollider OSCdef](https://doc.sccode.org/Classes/OSCdef.html) · [Ramp](https://doc.sccode.org/Classes/Ramp.html)
