import {
  IDataObject,
  IExecuteFunctions,
  INodeExecutionData,
  INodeType,
  INodeTypeDescription,
  NodeOperationError,
} from 'n8n-workflow';

import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import * as path from 'path';
import * as yaml from 'js-yaml';

// ── Types ─────────────────────────────────────────────────────────────────────

interface VelociraptorConfig {
  apiConnectionString: string;
  caCert: string;
  clientCert: string;
  clientKey: string;
}

type VQLRow = IDataObject;

// ── Config loader ─────────────────────────────────────────────────────────────

function loadConfig(credentials: Record<string, unknown>): VelociraptorConfig {
  if (credentials.authType === 'yaml') {
    const yamlContent = (credentials.yamlContent as string || '').trim();
    if (!yamlContent) throw new Error('API Client YAML content is required — paste your apiclient.yaml contents');
    const parsed = yaml.load(yamlContent) as Record<string, string>;
    if (!parsed || !parsed.api_connection_string) {
      throw new Error('api_connection_string not found in pasted YAML — check that you pasted the full apiclient.yaml content');
    }
    return {
      apiConnectionString: parsed.api_connection_string,
      caCert: parsed.ca_certificate || '',
      clientCert: parsed.client_cert || '',
      clientKey: parsed.client_private_key || '',
    };
  }

  return {
    apiConnectionString: credentials.apiUrl as string,
    caCert: credentials.caCert as string,
    clientCert: credentials.clientCert as string,
    clientKey: credentials.clientKey as string,
  };
}

// ── gRPC VQL executor ─────────────────────────────────────────────────────────

function runVQL(config: VelociraptorConfig, vqlQuery: string): Promise<VQLRow[]> {
  return new Promise((resolve, reject) => {
    // Load proto definitions from bundled proto files
    const protoDir = path.join(__dirname, 'proto');
    const apiProtoPath = path.join(protoDir, 'api.proto');

    let packageDef: protoLoader.PackageDefinition;
    try {
      packageDef = protoLoader.loadSync(apiProtoPath, {
        keepCase: true,
        longs: String,
        enums: String,
        defaults: true,
        oneofs: true,
        includeDirs: [protoDir],
      });
    } catch (err) {
      return reject(new Error(`Failed to load proto definitions: ${(err as Error).message}`));
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const proto = grpc.loadPackageDefinition(packageDef) as any;

    // Build mTLS credentials
    let sslCreds: grpc.ChannelCredentials;
    try {
      sslCreds = grpc.credentials.createSsl(
        Buffer.from(config.caCert),
        Buffer.from(config.clientKey),
        Buffer.from(config.clientCert),
      );
    } catch (err) {
      return reject(new Error(`Failed to create SSL credentials: ${(err as Error).message}`));
    }

    const client = new proto.proto.API(config.apiConnectionString, sslCreds, {
      'grpc.ssl_target_name_override': 'VelociraptorServer',
      'grpc.default_authority': 'VelociraptorServer',
    });

    const rows: VQLRow[] = [];
    const call = client.Query({
      Query: [{ VQL: vqlQuery }],
      max_wait: 10,
      max_row: 10000,
    });

    call.on('data', (response: { Response?: string; log?: string }) => {
      if (response.Response && response.Response.trim()) {
        try {
          const chunk = JSON.parse(response.Response);
          if (Array.isArray(chunk)) {
            rows.push(...chunk);
          }
        } catch {
          // ignore malformed JSON chunks
        }
      }
    });

    call.on('end', () => {
      try { client.close(); } catch { /* ignore */ }
      resolve(rows);
    });

    call.on('error', (err: Error) => {
      try { client.close(); } catch { /* ignore */ }
      reject(err);
    });
  });
}

// ── Node definition ───────────────────────────────────────────────────────────

export class Velociraptor implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Velociraptor',
    name: 'velociraptor',
    icon: 'file:velociraptor.svg',
    group: ['transform'],
    version: 1,
    subtitle: '={{$parameter["operation"]}}',
    description: 'Interact with Velociraptor DFIR platform via gRPC API',
    defaults: {
      name: 'Velociraptor',
    },
    inputs: ['main'],
    outputs: ['main'],
    credentials: [
      {
        name: 'velociraptorApi',
        required: true,
      },
    ],
    properties: [
      // ── Operation selector ───────────────────────────────────────────────────
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        options: [
          {
            name: 'Execute VQL',
            value: 'executeVql',
            description: 'Run an arbitrary VQL query and return results',
            action: 'Execute a VQL query',
          },
          {
            name: 'List Clients',
            value: 'listClients',
            description: 'List clients, optionally filtered by last-seen time',
            action: 'List clients',
          },
          {
            name: 'Collect Artifact',
            value: 'collectArtifact',
            description: 'Trigger an artifact collection on a specific client',
            action: 'Collect artifact on a client',
          },
          {
            name: 'Get Flow Status',
            value: 'getFlowStatus',
            description: 'Check the status of a collection flow',
            action: 'Get flow status',
          },
          {
            name: 'Get Flow Results',
            value: 'getFlowResults',
            description: 'Retrieve results from a completed collection flow',
            action: 'Get flow results',
          },
        ],
        default: 'executeVql',
      },

      // ── Execute VQL ──────────────────────────────────────────────────────────
      {
        displayName: 'VQL Query',
        name: 'vql',
        type: 'string',
        typeOptions: {
          rows: 6,
        },
        displayOptions: {
          show: {
            operation: ['executeVql'],
          },
        },
        default: 'SELECT * FROM clients() LIMIT 10',
        description: 'VQL query to execute on the Velociraptor server',
        required: true,
      },

      // ── List Clients ─────────────────────────────────────────────────────────
      {
        displayName: 'Last Seen Within (Seconds)',
        name: 'lastSeenSeconds',
        type: 'number',
        displayOptions: {
          show: {
            operation: ['listClients'],
          },
        },
        default: 3600,
        description:
          'Only return clients seen within this many seconds. Set to 0 for all clients.',
      },

      // ── Collect Artifact ─────────────────────────────────────────────────────
      {
        displayName: 'Client ID',
        name: 'clientId',
        type: 'string',
        displayOptions: {
          show: {
            operation: ['collectArtifact', 'getFlowStatus', 'getFlowResults'],
          },
        },
        default: '',
        description: 'Velociraptor client ID (e.g. C.1234567890abcdef)',
        required: true,
      },
      {
        displayName: 'Artifact Name',
        name: 'artifactName',
        type: 'string',
        displayOptions: {
          show: {
            operation: ['collectArtifact'],
          },
        },
        default: 'Custom.BrowserExtensions',
        description: 'Name of the artifact to collect',
        required: true,
      },

      // ── Get Flow Status / Results ─────────────────────────────────────────────
      {
        displayName: 'Flow ID',
        name: 'flowId',
        type: 'string',
        displayOptions: {
          show: {
            operation: ['getFlowStatus', 'getFlowResults'],
          },
        },
        default: '',
        description: 'Flow ID returned by Collect Artifact (e.g. F.C123456)',
        required: true,
      },
      {
        displayName: 'Artifact Source',
        name: 'artifactSource',
        type: 'string',
        displayOptions: {
          show: {
            operation: ['getFlowResults'],
          },
        },
        default: '',
        description:
          'Artifact source path for results (e.g. ArtifactName/SourceName). Leave blank to retrieve results from all artifact sources in the flow.',
      },
    ],
  };

  // ── Execute ──────────────────────────────────────────────────────────────────

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const operation = this.getNodeParameter('operation', 0) as string;
    const credentials = await this.getCredentials('velociraptorApi');

    let config: VelociraptorConfig;
    try {
      config = loadConfig(credentials as Record<string, unknown>);
    } catch (err) {
      throw new NodeOperationError(this.getNode(), `Credential error: ${(err as Error).message}`);
    }

    const returnData: INodeExecutionData[] = [];

    for (let i = 0; i < items.length; i++) {
      let rows: VQLRow[];

      try {
        // ── Execute VQL ────────────────────────────────────────────────────────
        if (operation === 'executeVql') {
          const vql = this.getNodeParameter('vql', i) as string;
          rows = await runVQL(config, vql);
        }

        // ── List Clients ───────────────────────────────────────────────────────
        else if (operation === 'listClients') {
          const lastSeenSeconds = this.getNodeParameter('lastSeenSeconds', i) as number;

          let vql: string;
          if (lastSeenSeconds > 0) {
            vql =
              `SELECT client_id, os_info.hostname AS hostname, os_info.system AS os, ` +
              `last_seen_at, labels FROM clients() ` +
              `WHERE last_seen_at > (now() - ${lastSeenSeconds}) * 1000000`;
          } else {
            vql =
              `SELECT client_id, os_info.hostname AS hostname, os_info.system AS os, ` +
              `last_seen_at, labels FROM clients()`;
          }

          rows = await runVQL(config, vql);
        }

        // ── Collect Artifact ───────────────────────────────────────────────────
        else if (operation === 'collectArtifact') {
          const clientId = this.getNodeParameter('clientId', i) as string;
          const artifactName = this.getNodeParameter('artifactName', i) as string;

          const vql =
            `SELECT collect_client(` +
            `client_id=${JSON.stringify(clientId)}, ` +
            `artifacts=[${JSON.stringify(artifactName)}]` +
            `) AS Flow FROM scope()`;

          const result = await runVQL(config, vql);
          const flow = result[0]?.Flow as Record<string, unknown> | undefined;
          if (!flow?.flow_id) {
            throw new Error(
              `collect_client returned no flow_id. Response: ${JSON.stringify(result)}`,
            );
          }

          rows = [
            {
              client_id: clientId,
              flow_id: flow.flow_id as string,
              artifact: artifactName,
              state: (flow.state as string) || 'RUNNING',
            },
          ];
        }

        // ── Get Flow Status ────────────────────────────────────────────────────
        else if (operation === 'getFlowStatus') {
          const clientId = this.getNodeParameter('clientId', i) as string;
          const flowId = this.getNodeParameter('flowId', i) as string;

          const vql =
            `SELECT state, total_collected_rows, total_uploaded_files, backtrace ` +
            `FROM flows(` +
            `client_id=${JSON.stringify(clientId)}, ` +
            `flow_id=${JSON.stringify(flowId)}` +
            `)`;

          const result = await runVQL(config, vql);
          if (!result.length) {
            rows = [{ client_id: clientId, flow_id: flowId, state: 'NOT_FOUND' }];
          } else {
            rows = result.map((r) => ({
              client_id: clientId,
              flow_id: flowId,
              ...r,
            }));
          }
        }

        // ── Get Flow Results ───────────────────────────────────────────────────
        else if (operation === 'getFlowResults') {
          const clientId = this.getNodeParameter('clientId', i) as string;
          const flowId = this.getNodeParameter('flowId', i) as string;
          const artifactSource = (this.getNodeParameter('artifactSource', i) as string).trim();

          if (artifactSource) {
            const vql =
              `SELECT * FROM source(` +
              `client_id=${JSON.stringify(clientId)}, ` +
              `flow_id=${JSON.stringify(flowId)}, ` +
              `artifact=${JSON.stringify(artifactSource)}` +
              `)`;
            rows = await runVQL(config, vql);
          } else {
            // No artifact source specified — discover all sources from the flow then query each
            const flowVql =
              `SELECT artifacts_with_results FROM flows(` +
              `client_id=${JSON.stringify(clientId)}, ` +
              `flow_id=${JSON.stringify(flowId)}` +
              `)`;
            const flowResult = await runVQL(config, flowVql);
            const artifactSources = (flowResult[0]?.artifacts_with_results as string[]) || [];

            rows = [];
            for (const src of artifactSources) {
              const srcVql =
                `SELECT * FROM source(` +
                `client_id=${JSON.stringify(clientId)}, ` +
                `flow_id=${JSON.stringify(flowId)}, ` +
                `artifact=${JSON.stringify(src)}` +
                `)`;
              const srcRows = await runVQL(config, srcVql);
              rows.push(...srcRows);
            }
          }
        } else {
          throw new NodeOperationError(this.getNode(), `Unknown operation: ${operation}`);
        }
      } catch (err) {
        if (err instanceof NodeOperationError) throw err;
        throw new NodeOperationError(
          this.getNode(),
          `Velociraptor gRPC error (item ${i}): ${(err as Error).message}`,
          { description: (err as Error).stack },
        );
      }

      returnData.push(...rows.map((row) => ({ json: row })));
    }

    return [returnData];
  }
}
