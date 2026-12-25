# Service Hosting — supervised dynamic services

The Hosting lane runs long-running services as supervised child processes: register a command,
start it, watch its health probe turn green against the real listening socket, read its bounded
live logs, stop it. The lifecycle is signed into the ledger.

> **Honest boundary, visible in the UI: hosted services run UNSANDBOXED as the operator user.**
> This is lifecycle convenience, not a security boundary — child processes have full access to
> everything the operator has. No TLS termination, no internet exposure, no boot resurrection:
> services stop when the agency stops and do not come back on their own.

## What it supervises

| Capability | Reality |
|---|---|
| start/stop/restart | real child processes (`detached: false` — children die with the agency); stop is SIGTERM with SIGKILL escalation after 3s — stop means stop |
| health probes | TCP reachability against the declared port every 5s (800ms until first healthy); `healthy` means a real socket accepted a real connection |
| logs | bounded in-memory tail, 256 KiB ring per service; logs of exited services are honestly **gone** — the UI says so rather than pretending persistence |
| restart policy | `never` or `on-failure` with exponential backoff; fast crashes count toward crash-loop detection and cap at `maxRestarts`, after which the state is honestly `failed` |
| port conflicts | a declared port already in use refuses the start — the system does not hijack ports |

## What it is not

Not a sandbox, container runtime, or isolation layer. Not a process manager that survives the
host (no boot resurrection in v1 — declared in capabilities). Not a reverse proxy: the system
does not terminate TLS or route hostnames. Not static site hosting — that is the Sites
publisher lane (`/sites/:slug`), which is quota-bounded and in-process.

## Agent access

`host_service_register/start/stop/restart/logs/unregister` and `host_services` — registered
tools with the full honesty boundary in their descriptions, so an agent cannot claim isolation
it does not have.

## Verification

- `node --test test/hosting.test.js` — RUB-HOST-01/02/03 with real child processes on real
  ports: lifecycle + real bytes over the network + ledger, restart policy with crash-loop
  detection, honest refusals.
- `npm run verify:hosting` — real-browser smoke: register/start/probe/logs/stop through the
  operator UI against a fixture node HTTP service, port-release verification after stop.
