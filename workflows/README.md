# Example Workflows

Four importable n8n workflows that demonstrate the main features of the Velociraptor node.

## How to Import

1. In n8n, go to **Workflows → New → Import from File**
2. Select one of the JSON files below
3. Open the imported workflow and update the **Velociraptor API** credential on every Velociraptor node (right-click → Edit Credential or open the node settings)
4. Click **Execute Workflow** (manual trigger)

> All workflows use the manual "When clicking Execute workflow" trigger — no schedules or webhooks are active by default.

---

## Workflow Descriptions

### 01-basic-vql-and-list-clients.json
**Velociraptor Example 1 — Basic VQL and Client Listing**

Demonstrates the two most fundamental operations:
- `runVQL` — executes an arbitrary VQL query directly (`SELECT * FROM info()`)
- `listClients` — returns all enrolled clients with last-seen time, OS, hostname, and labels

Good starting point to verify your credential and gRPC connection are working.

---

### 02-collect-artifact-chain.json
**Velociraptor Example 2 — Collect Artifact Chain**

Shows the full artifact collection lifecycle:
1. `listClients` — finds a recently active Linux host (last seen within 1 hour)
2. `Limit` — takes the first matching host
3. `collectArtifact` (two parallel branches):
   - **no params** — collects `Generic.Client.Info` with default parameters
   - **with JSON params** — collects `Generic.Client.Info` with explicit JSON parameter override
4. `getFlowStatus` — polls until the collection flow completes
5. `getFlowResults` — retrieves results with hierarchical artifact/source structure

Demonstrates: dynamic client selection, parallel artifact collection, status polling, hierarchical result output.

---

### 03-vfs-file-collection.json
**Velociraptor Example 3 — VFS File Collection and Download**

Shows how to collect a file from a remote host via the VFS:
1. `listClients` — finds a recently active Linux host
2. `Limit` — takes the first matching host
3. `collectVFSFile` — triggers collection of `/etc/hostname` from the client
4. `getFlowStatus` — polls until the upload flow completes
5. `listFlowUploads` — lists files uploaded by the flow
6. `downloadFlowFile` (two branches):
   - **all** — downloads every uploaded file
   - **filtered** — downloads only `/etc/hostname` by path filter

Demonstrates: VFS file collection, upload listing, binary file download with path filtering.

---

### 04-error-handling.json
**Velociraptor Example 4 — Error Handling**

Shows how to handle API errors gracefully:
- Intentionally calls `getFlowResults` with an invalid/nonexistent flow ID
- The error output branch captures the failure and formats a readable error message

Demonstrates: connecting the error output of Velociraptor nodes, building resilient workflows that don't halt on API failures.

---

## Prerequisites

- Velociraptor server accessible from the n8n instance (gRPC port, default 8001)
- A valid API key or mTLS certificate configured in the **Velociraptor API** credential
- At least one enrolled client (Linux host) active within the last hour for workflows 02 and 03
