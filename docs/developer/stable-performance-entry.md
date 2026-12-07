# Stable Host control address

A Host has a saved random identity and an HTTP control address on its selected
LAN interface. It reuses the saved control port when possible. If another
process owns it, the App binds an alternate port, keeps the same Host ID and
reports the change. Bonjour advertises the actual bound address. An idle Host
can be discovered before its project starts.

The listener serves protocol 2 participation metadata and performance-bound
README and cover requests. All requests are bounded. Address resolution and
Client inspection bypass system proxies and reject redirects. The Host's
control address remains available in **Performer access** settings for a
Client that needs to enter it manually.

The browser invitation comes from the ready project's actual performer
listener or verified trusted HTTPS. The Host control listener serves no score
files or realtime transports. A control bind failure leaves the local
performance and direct invitation available.

A Client pins the discovered Host, actual project and new random performance
identity at confirmation. The project receives the performance identity before
start and verifies it on its own service. A transient control query failure
keeps a healthy admitted connection. Stop or replacement makes the old
identity unusable, including when the same ports are reused.

See [browser and native participation](../en/reference/browser-participation.md)
and [runtime port ownership](./ports.md).
