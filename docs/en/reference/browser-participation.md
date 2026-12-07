# Browser Participation and Performance Entry

## Direct project entry

The Host shares the full performer URL of the ready performance from the bottom bar. Creation mode shares the same kind of URL for a ready test. Copy and QR use the same URL and lead directly to the project's performer page. The project owns admission, seating and recovery. Use the actual listener port or the effective trusted HTTPS URL.

From beta.6, upgrade the Host and Client together. The shared proxy, browser waiting page and old public links have retired. Older projects with a working direct address remain playable in a browser.

## Native Client direct connection

Bonjour and manual discovery use the Host address. Its `GET /__pnds/participation` returns protocol version `2`, the Host identity, its role and its current performance. Idle nodes return `performance: null`. The performance describes the project identity, performance identity, project name and invitation URL. It supplies `nativePerformerUrl` or `venueUrl` when the corresponding capability is available. Every run has a distinct performance identity. The Client requires explicit confirmation before opening the score.

`scoreServer.directParticipation: 1` declares native Client support. The App injects the performance identity in `PNDS_PARTICIPATION_RUN_ID`. The project's actual performer listener serves JSON `{"performanceId":"<current performance identity>"}` at `GET /__pnds/performance` when ready. When pages, assets, polling or WebSocket requests carry `X-PNDS-Performance-Id`, require a match to this performance and reject stale requests. Ordinary browser requests may omit this header.

The native Client keeps a private WebView origin on its own computer and connects directly to the verified project. A score can load `./__pnds/context.js` and read `hostId`, `projectId`, `performanceId`, `storageKey(key)` and `socketOptions` from `globalThis.PNDS_PARTICIPATION`. Report score readiness using `reportPrepared()` or `reportPreparationFailed()`. The native resource base is `/`. Ordinary browsers run without this context and a project may serve an empty script at the same path.

A temporary state query failure leaves the existing score and healthy connection in place. Confirmed stop, performance replacement or a different Host revokes admission for the old performance. The retained document follows the project's own offline behavior. A new performance requires explicit confirmation. A project missing native verification displays “Project needs adaptation.”

## Client projection

`scoreServer.clientProjection: 1` declares a shared audience view for Host and Client projection. When the operator starts projection, the App loads `/__pnds/venue?surface=venue&pndsPerformanceId=<performance identity>` from the project's actual performer listener. The Host connects over loopback and the Client uses the verified Host address. Validate the performance identity for both the document and its realtime connection.

The audience view reads published state and renders automatically. The App owns window controls and input, and the Host monitor owns conducting, recording management and media capture. Projection needs no performer seat.

After the initial picture for the current performance is ready to display, send `{type:'pnds:venue-ready', performanceId}` through `window.parent.postMessage()`. A valid empty stage can report readiness. The App checks the current page, origin and performance before switching from the introduction to the audience view. After ten seconds without readiness, the introduction stays visible and the main window offers “Retry Projection.”

Send `{type:'pnds:venue-connection', performanceId, connected}` through `window.parent.postMessage()` on connection and disconnection. This tracks the realtime connection. A displayed audience view stays open during temporary loss and waits for recovery. The Client's QR overlay is withdrawn if both the state query and the audience connection fail. Confirmed stop or a new selection returns to standby.

## Full performer URL and trusted HTTPS

See [HTTPS](./https.md) for certificate, domain and port setup. Ordinary LAN performances use the actual performer listener.

### The variable and the capability declaration

`scoreServer.supportsPerformerUrl: true` declares support for full performer URLs and same-origin connections. Works requiring a secure context also declare `scoreServer.needsHttps: true`. HTTPS uses both declarations, the enabled switch and valid configuration. If the work declares the need without support, the enabled switch requires an explicit “Start with HTTP” choice.

Use `PNDS_PERFORMER_URL` as supplied, falling back to `http://<PNDS_HOST_IP>:<performerPort>/` when absent. Scripts and Socket.IO use the performer's current origin.

### Project identity and the entry access context

Host verification uses a project identity derived from the actual project directory. The project's health endpoint uses `manifest.id` as its `projectId`. The server determines the page role. When used, `__config.js` carries the server's `role`. Monitor uses the internal project listener. The project owns performer [admission and recovery](../modules/players.md).

### Claim tokens and origins

Claim tokens live in localStorage scoped to the browser origin. A protocol, domain or port change uses the join rules for the new origin.

### Faults, retries and isolation

Bind, material validation or gateway creation failures fail startup. The entry reports an error and retains its URL if its probe has not passed 10 seconds after project readiness or the entry fails during a run. Local service and audio continue. Restart the performance to recover. Configuration changes apply at the next start. Ending the performance closes its service and retires native admission. When a browser address is reused, the device follows the project’s own admission rules.

## Connected performer roster

In the optional `performers` field of `GET /__pnds/health`, list accepted and online performers. Remove disconnected entries and replace the connection on reconnect. A missing or invalid roster, or a failed read, displays unknown status.

```json
{
  "performers": {
    "schemaVersion": 1,
    "clients": [
      {
        "id": "ephemeral-connection-id",
        "label": "Performer 3",
        "testClient": null
      },
      {
        "id": "test-connection-id",
        "label": "Performer 1",
        "testClient": "performer-00000000-0000-4000-8000-000000000001"
      }
    ]
  }
}
```

At most 128 entries are accepted. `id` is a unique temporary connection ID of at most 128 UTF-8 bytes. `label` is a readable name of at most 160 UTF-8 bytes. Both are nonempty and contain no control characters. Keep credentials, IPs and work data out of the roster.

Creation test pages carry `pndsTestClient=<native window UUID label>`. Echoing it as `testClient` only matches the App window. Ordinary browsers return `null` or omit it. The roster read limit is 64 KiB.

### App-owned performer QR

The App provides QR codes. See [performer QR](../modules/qr.md) for usage.
