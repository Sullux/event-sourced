# Introduction to Event Engine API Plugin

`@sullux/event-engine-api-plugin` exposes `@sullux/event-engine` over HTTP and Server-Sent Events (SSE) on both Unix Domain Sockets (UDS) and TCP, with zero external runtime dependencies.

It integrates seamlessly with `@sullux/event-engine-daemon` (`daemon.plugin.start.requested` / `daemon.plugin.stop.requested`) or can be embedded directly via `ApiServer`.
