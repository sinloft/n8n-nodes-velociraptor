# n8n-nodes-velociraptor

> **⚠️ WARNING: AI-GENERATED CODE — NOT PRODUCTION-READY**
> This package was generated with AI assistance and is known to contain bugs. It is provided as-is for experimental and testing purposes only. Do NOT use in production environments. No support or warranty is provided.

An [n8n](https://n8n.io) community node for the [Velociraptor](https://docs.velociraptor.app) DFIR platform, using Velociraptor's gRPC API (mTLS).

## Features

- **Execute VQL**: run any VQL query on the server. **Query Parameters** pass n8n values into the query as VQL variables, so they are never parsed as VQL (no injection).
- **List Clients**: list enrolled clients, optionally filtered by last-seen time, hostname, label or OS.
- **Collect Artifact**: start any artifact collection (e.g. `Linux.Memory.AVML`, `Windows.Memory.Acquisition`, `Windows.KapeFiles.Targets`) with optional JSON parameters. You can optionally **wait for completion**.
- **Collect VFS File**: collect a single file from a client by path, with a choice of accessor (`auto`, `file`, `ntfs`). This can also wait for completion.
- **Get Flow Status**: get a flow's state (`WAITING`, `RUNNING`, `FINISHED`, `ERROR`) with counters and the error status.
- **Get Flow Results**: get a flow's results as one item per artifact source: `{ artifact, source, result_count, rows }`.
- **List Flow Uploads**: list the files a flow uploaded.
- **Download Flow File**: download uploaded files as n8n binary data. Downloads are streamed, so multi-GB memory images don't need to fit in RAM. You can optionally wrap files in a password-protected ZIP (`infected`).

VQL errors reported by the server (e.g. a misspelled plugin) fail the node with the server's message instead of silently returning no rows. All operations support **Continue On Fail** / error outputs and item linking (`pairedItem`). The node can also be used as an **AI Agent tool**.

## Compatibility

| Component | Tested with | Notes |
|---|---|---|
| n8n | 2.50.8 | Self-hosted n8n 2.x. n8n 1.x is untested. |
| Node.js | 24 | Use whatever your n8n version requires (n8n 2.50 needs Node.js ≥ 24). The package itself needs ≥ 22. |
| Velociraptor server | 0.77.4 | Older servers are untested. From 0.77.4 on, API users need the `api` role (see below). |
| Velociraptor clients | 0.77.4 (Linux) | Any client version the server supports |

## Upgrading from 0.2.x

- **Velociraptor 0.77.4 needs the `api` role** for API users (next section).
- New nodes use **node version 1.1**. Existing workflows stay on version 1 and keep working. The only difference is the default artifact: `Generic.Client.Info` instead of `Custom.BrowserExtensions`.
- **Collect Artifact** and **Collect VFS File** can now wait for the flow to finish (**Options → Wait for Completion**), so you no longer need Wait + Get Flow Status loops.
- The unused *HTTP API Username/Password* credential fields were removed.

## Velociraptor 0.77.4: grant the `api` role

**Velociraptor 0.77.4 removed `ANY_QUERY` from the `administrator` role.** An API client created with `--role administrator` (as earlier versions of this README said) now fails with:

```
Permission denied: User <name> requires permission ANY_QUERY to run queries
```

Add the `api` role to every API user that n8n uses. Either run this in a server notebook (it takes effect immediately):

```vql
SELECT user_grant(user="n8n-automation", roles=["administrator", "api"]) FROM scope()
```

or run this on the server, then restart the Velociraptor service:

```bash
velociraptor --config /etc/velociraptor/server.config.yaml acl grant n8n-automation --role administrator,api
```

## Prerequisites

- A Velociraptor server with the API enabled (default port 8001), reachable from n8n
- An `api_client.yaml` generated on that server
- Self-hosted n8n 2.x with community packages enabled. n8n warns that `N8N_UNVERIFIED_PACKAGES_ENABLED` will default to `false` in a future release, so set it to `true` explicitly to keep this (unverified) package installable.

### Create an API client

```bash
velociraptor --config /etc/velociraptor/server.config.yaml config api_client \
  --name n8n-automation \
  --role administrator,api \
  api_client.yaml
```

Keep this file secret: it grants administrator access to your Velociraptor server and every endpoint. Never commit it.

## Installation

### Via the n8n Community Nodes UI

1. Go to **Settings → Community Nodes**
2. Click **Install a community node**
3. Enter `n8n-nodes-velociraptor` and click **Install**

### Via npm (self-hosted)

```bash
cd ~/.n8n/nodes && npm install n8n-nodes-velociraptor
```

Then restart n8n.

### Via environment variables (e.g. Docker, Ansible)

n8n installs and updates the package itself at startup:

```bash
N8N_COMMUNITY_PACKAGES_MANAGED_BY_ENV=true
N8N_COMMUNITY_PACKAGES='[{"name":"n8n-nodes-velociraptor","version":"0.3.0"}]'
N8N_UNVERIFIED_PACKAGES_ENABLED=true
```

Pin `version` so that upgrades only happen when you change it.

> This node needs runtime dependencies (`@grpc/grpc-js`, `protobufjs`, `js-yaml`) for the gRPC API. It therefore runs on self-hosted n8n only, not on n8n Cloud.

## Credentials

Create a **Velociraptor API** credential and click **Test** to check the connection and permissions.

- **YAML Content** (recommended): paste the whole `api_client.yaml`.
- **Manual Configuration**: enter the API address (`host:8001`), CA certificate, client certificate and client private key individually.
- **TLS Server Name** (optional): leave as `VelociraptorServer` unless your deployment uses a custom server certificate.

Existing 0.2.x credentials keep working.

## Usage

### Execute VQL with parameters

```vql
SELECT client_id, os_info.hostname AS hostname
FROM clients(search=Host)
```

Add a Query Parameter named `Host` with the value `{{ $json.hostname }}`. The value reaches VQL as a variable, never as query text.

### Collect an artifact and wait for it

1. **Collect Artifact**: set the client ID and artifact, then under **Options** turn on **Wait for Completion** (default limit 300 s)
2. **Get Flow Results** or **List Flow Uploads / Download Flow File**, using `{{ $json.flow_id }}`

If the limit is reached, the node returns the current state with `timed_out: true` instead of failing. Without the option, the node returns immediately with `state: "WAITING"`. Velociraptor ≥ 0.77 queues flows in this state until the client picks them up, so poll **Get Flow Status** until it reports `FINISHED` or `ERROR`.

Artifact parameters are a JSON object. Non-string values such as arrays are sent as JSON:

```json
{ "Components": ["etc", "hostname"], "Accessor": "auto" }
```

### Memory acquisition

| OS | Artifact | Notes |
|---|---|---|
| Linux | `Linux.Memory.AVML` | Uploads `/memory.lime`. Needs a VM or bare-metal host: containers (LXC/Docker) can't read physical memory and produce an empty image. |
| Windows | `Windows.Memory.Acquisition` | Uses WinPmem. |

Then use **Download Flow File** (streamed to n8n's binary data store) or keep the image on the server and process it there.

> **AVML tool resolution:** the latest AVML GitHub release (v0.22.0) has no binary assets, so Velociraptor's automatic tool download fails with `Release not found`. Pin a release that has binaries, e.g. on the server:
> ```bash
> curl -fLo /opt/velociraptor-tools/avml-v0.21.0 https://github.com/microsoft/avml/releases/download/v0.21.0/avml
> ```
> ```vql
> SELECT inventory_add(tool='avml', file='/opt/velociraptor-tools/avml-v0.21.0', filename='avml',
>                      version='0.21.0', serve_locally=TRUE) FROM scope()
> ```

### Get Flow Results

Returns one item per artifact source:

```json
{ "artifact": "Generic.Client.Info", "source": "Generic.Client.Info/BasicInformation", "result_count": 1, "rows": [ … ] }
```

The optional **Artifact Source** filter takes either `Artifact/Source` for one source or `Artifact` for all of its sources.

### Download Flow File

Outputs one binary item per uploaded file, with an optional exact-path filter. Turn on **Password-Protected ZIP** to wrap each file in a ZipCrypto archive. ZipCrypto is weak encryption, meant only for safe handling of malware samples, and is limited to 4 GB.

## Example workflows

See [`workflows/`](workflows/README.md) for four importable workflows.

## Development

```bash
npm install
npm run build        # n8n-node build → dist/
npm run lint         # n8n community-node lint rules
npm test             # unit tests
VELO_API_CLIENT_YAML=/path/to/api_client.yaml VELO_TEST_CLIENT_ID=C.xxxx npm run test:live
```

`test:live` runs every operation against a real server through the node's `execute()` method. Set `VELO_TEST_MEMORY=1` to also run a memory acquisition.

## License

[MIT](LICENSE)
