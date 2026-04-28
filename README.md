# n8n-nodes-velociraptor

> **⚠️ WARNING: AI-GENERATED CODE — NOT PRODUCTION-READY**
> This package was generated with AI assistance and is known to contain bugs. It is provided as-is for experimental and testing purposes only. Do NOT use in production environments. No support or warranty is provided.

An [n8n](https://n8n.io) community node for interacting with the [Velociraptor](https://docs.velociraptor.app) DFIR platform via its gRPC API.

## Features

- **Execute VQL** — Run any Velociraptor Query Language (VQL) query against your server
- **List Clients** — Retrieve enrolled clients, optionally filtered by last-seen time
- **Get Flow Status** — Check the status of a collection flow on a client
- **Get Flow Results** — Retrieve the results of a completed collection flow

## Prerequisites

- A running Velociraptor server with the API enabled
- An `apiclient.yaml` generated from your Velociraptor server (contains mTLS certificates)
- n8n >= 1.0.0
- Node.js >= 18.0.0

### Generate an API client certificate

On your Velociraptor server:

```bash
velociraptor --config /etc/velociraptor/server.config.yaml config api_client \
  --name n8n-automation \
  --role administrator \
  api_client.yaml
```

Keep this file secure — it grants API access to your Velociraptor server.

## Installation

### Via n8n Community Nodes UI (recommended)

1. Open your n8n instance
2. Go to **Settings → Community Nodes**
3. Click **Install a community node**
4. Enter: `n8n-nodes-velociraptor`
5. Click **Install**

### Via npm (self-hosted n8n)

```bash
npm install n8n-nodes-velociraptor
```

Then restart your n8n instance.

## Credentials Setup

After installation, add a **Velociraptor API** credential in n8n:

### Option A — YAML Content (recommended)

Paste the full contents of your `apiclient.yaml` file into the credential. This is the easiest method.

### Option B — Manual Configuration

Enter the following fields individually:

| Field | Description |
|---|---|
| API URL | e.g. `dns:///your-server:8001` |
| CA Certificate | PEM-encoded CA cert from apiclient.yaml |
| Client Certificate | PEM-encoded client cert |
| Client Private Key | PEM-encoded client private key |

## Usage

### Execute VQL

Run arbitrary VQL queries. Returns all result rows as n8n items.

```vql
SELECT client_id, os_info.hostname AS hostname, last_seen_at
FROM clients()
LIMIT 10
```

### List Clients

Lists all enrolled clients. Optionally filter by clients seen within a time window.

### Get Flow Status / Get Flow Results

Check on a collection flow or retrieve its results using a `flow_id` (e.g. `F.ABC123`).

## Compatibility

| Component | Version |
|---|---|
| n8n | >= 1.0.0 |
| Node.js | >= 18.0.0 |
| Velociraptor server | >= 0.7.0 |

## License

[MIT](LICENSE)
