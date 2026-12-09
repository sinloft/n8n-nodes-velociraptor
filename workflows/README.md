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
   - **with JSON params** — collects `System.VFS.DownloadFile` with JSON parameters (`Components` as an array, `Accessor`)
   Both use **Options → Wait for Completion**, so they only continue once the flow is `FINISHED` (or `ERROR`)
4. `getFlowStatus` — shows the final flow state and counters
5. `getFlowResults` — retrieves results with hierarchical artifact/source structure

Demonstrates: dynamic client selection, parallel artifact collection, waiting for completion, hierarchical result output.

---

### 03-vfs-file-collection.json
**Velociraptor Example 3 — VFS File Collection and Download**

Shows how to collect a file from a remote host via the VFS:
1. `listClients` — finds a recently active Linux host
2. `Limit` — takes the first matching host
3. `collectVFSFile` — collects `/etc/hostname` from the client and waits for completion
4. `getFlowStatus` — shows the final flow state
5. `listFlowUploads` — lists files uploaded by the flow
6. `downloadFlowFile` (two branches):
   - **all** — downloads every uploaded file
   - **filtered** — downloads only `/etc/hostname` by path filter

Demonstrates: VFS file collection, upload listing, binary file download (plain and password-protected ZIP) with path filtering.

---

### 04-error-handling.json
**Velociraptor Example 4 — Error Handling**

Shows how to handle API errors gracefully:
- Intentionally calls `collectArtifact` with invalid JSON parameters, so the execution fails with a clear message
- Set the node's **Settings → On Error** to *Continue (using error output)* to route such failures to an error branch instead

Demonstrates: how node errors surface, and how to make workflows resilient to API failures.

---

## Prerequisites

- Velociraptor server accessible from the n8n instance (gRPC port, default 8001)
- An `api_client.yaml` configured in the **Velociraptor API** credential. On Velociraptor ≥ 0.77.4 the API user needs the `api` role (see the main README)
- At least one enrolled Linux client seen within the last 10 minutes for workflows 02 and 03
- Workflows use node version 1.1 (Velociraptor node package ≥ 0.3.0)
