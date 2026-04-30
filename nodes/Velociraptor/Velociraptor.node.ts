import {
  IBinaryData,
  IDataObject,
  IExecuteFunctions,
  INodeExecutionData,
  INodeType,
  INodeTypeDescription,
  NodeOperationError,
} from 'n8n-workflow';

import * as grpc from '@grpc/grpc-js';
import * as https from 'https';
import * as path from 'path';
import * as protoLoader from '@grpc/proto-loader';
import * as yaml from 'js-yaml';

// ── Types ─────────────────────────────────────────────────────────────────────

interface VelociraptorConfig {
  apiConnectionString: string;
  caCert: string;
  clientCert: string;
  clientKey: string;
  httpApiUsername?: string;
  httpApiPassword?: string;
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
      httpApiUsername: (credentials.httpApiUsername as string) || undefined,
      httpApiPassword: (credentials.httpApiPassword as string) || undefined,
    };
  }

  return {
    apiConnectionString: credentials.apiUrl as string,
    caCert: credentials.caCert as string,
    clientCert: credentials.clientCert as string,
    clientKey: credentials.clientKey as string,
    httpApiUsername: (credentials.httpApiUsername as string) || undefined,
    httpApiPassword: (credentials.httpApiPassword as string) || undefined,
  };
}

// ── gRPC VQL executor ─────────────────────────────────────────────────────────

function runVQL(config: VelociraptorConfig, vqlQuery: string): Promise<VQLRow[]> {
  return new Promise((resolve, reject) => {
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

// ── HTTPS file downloader (GUI Basic auth) ────────────────────────────────────

function downloadVFSFile(
  config: VelociraptorConfig,
  host: string,
  port: number,
  clientId: string,
  vfsPath: string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (config.httpApiUsername) {
      const creds = Buffer.from(`${config.httpApiUsername}:${config.httpApiPassword || ''}`).toString('base64');
      headers['Authorization'] = `Basic ${creds}`;
    }
    const reqOpts: https.RequestOptions = {
      hostname: host,
      port,
      path: `/api/v1/DownloadVFSFile?client_id=${encodeURIComponent(clientId)}&vfs_path=${encodeURIComponent(vfsPath)}&padding=false`,
      method: 'GET',
      headers,
      ca: Buffer.from(config.caCert),
      rejectUnauthorized: false,
    };
    const req = https.request(reqOpts, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.end();
  });
}

// ── VQL regex escape ──────────────────────────────────────────────────────────

function escapeVQLRegex(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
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
            name: 'Collect Artifact',
            value: 'collectArtifact',
            description: 'Trigger an artifact collection on a specific client',
            action: 'Collect artifact on a client',
          },
          {
            name: 'Collect VFS File',
            value: 'collectVFSFile',
            description: 'Collect a specific file from a client using System.VFS.DownloadFile',
            action: 'Collect a file from a client',
          },
          {
            name: 'Download Flow File',
            value: 'downloadFlowFile',
            description: 'Download file content uploaded by a completed collection flow',
            action: 'Download uploaded file from a flow',
          },
          {
            name: 'Execute VQL',
            value: 'executeVql',
            description: 'Run an arbitrary VQL query and return results',
            action: 'Execute a VQL query',
          },
          {
            name: 'Get Flow Results',
            value: 'getFlowResults',
            description: 'Retrieve results from a completed collection flow',
            action: 'Get flow results',
          },
          {
            name: 'Get Flow Status',
            value: 'getFlowStatus',
            description: 'Check the status of a collection flow',
            action: 'Get flow status',
          },
          {
            name: 'List Clients',
            value: 'listClients',
            description: 'List clients, optionally filtered by last-seen time, hostname, label, or OS',
            action: 'List clients',
          },
          {
            name: 'List Flow Uploads',
            value: 'listFlowUploads',
            description: 'List files uploaded to the server by a completed collection flow',
            action: 'List uploaded files from a flow',
          },
        ],
        default: 'executeVql',
      },

      // ── Execute VQL ──────────────────────────────────────────────────────────
      {
        displayName: 'VQL Query',
        name: 'vql',
        type: 'string',
        typeOptions: { rows: 6 },
        displayOptions: {
          show: { operation: ['executeVql'] },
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
          show: { operation: ['listClients'] },
        },
        default: 3600,
        description: 'Only return clients seen within this many seconds. Set to 0 for all clients.',
      },
      {
        displayName: 'Hostname Filter',
        name: 'hostnameFilter',
        type: 'string',
        displayOptions: {
          show: { operation: ['listClients'] },
        },
        default: '',
        placeholder: 'e.g. web-server or web.*prod',
        description: 'Case-insensitive substring or regex matched against hostname. Leave blank to skip.',
      },
      {
        displayName: 'Label Filter',
        name: 'labelFilter',
        type: 'string',
        displayOptions: {
          show: { operation: ['listClients'] },
        },
        default: '',
        placeholder: 'e.g. windows-workstation',
        description: 'Case-insensitive substring or regex matched against client labels. Leave blank to skip.',
      },
      {
        displayName: 'OS Filter',
        name: 'osFilter',
        type: 'string',
        displayOptions: {
          show: { operation: ['listClients'] },
        },
        default: '',
        placeholder: 'e.g. windows or linux',
        description: 'Case-insensitive substring or regex matched against OS type. Leave blank to skip.',
      },

      // ── Shared: Client ID ────────────────────────────────────────────────────
      {
        displayName: 'Client ID',
        name: 'clientId',
        type: 'string',
        displayOptions: {
          show: {
            operation: [
              'collectArtifact',
              'collectVFSFile',
              'downloadFlowFile',
              'getFlowResults',
              'getFlowStatus',
              'listFlowUploads',
            ],
          },
        },
        default: '',
        description: 'Velociraptor client ID (e.g. C.1234567890abcdef)',
        required: true,
      },

      // ── Collect Artifact ─────────────────────────────────────────────────────
      {
        displayName: 'Artifact Name',
        name: 'artifactName',
        type: 'string',
        displayOptions: {
          show: { operation: ['collectArtifact'] },
        },
        default: 'Custom.BrowserExtensions',
        description: 'Name of the artifact to collect',
        required: true,
      },
      {
        displayName: 'Artifact Parameters',
        name: 'artifactParameters',
        type: 'string',
        typeOptions: { rows: 4 },
        displayOptions: {
          show: { operation: ['collectArtifact'] },
        },
        default: '',
        placeholder: '{"Path": "C:\\\\Windows\\\\System32\\\\drivers\\\\etc\\\\hosts"}',
        description:
          'Optional JSON object of parameters to pass to the artifact. Keys must match the artifact\'s defined parameter names exactly. ' +
          'Example — System.VFS.DownloadFile: {"Path": "C:\\\\Temp\\\\file.txt"}. ' +
          'Example — Windows.Search.FileFinder: {"SearchFilesGlob": "C:\\\\Users\\\\**\\\\*.docx"}.',
      },

      // ── Collect VFS File ─────────────────────────────────────────────────────
      {
        displayName: 'File Path',
        name: 'filePath',
        type: 'string',
        displayOptions: {
          show: { operation: ['collectVFSFile'] },
        },
        default: '',
        placeholder: 'e.g. C:\\Windows\\System32\\drivers\\etc\\hosts or /etc/passwd',
        description: 'Path of the file to collect from the client. Runs System.VFS.DownloadFile with this path.',
        required: true,
      },

      // ── Shared: Flow ID ──────────────────────────────────────────────────────
      {
        displayName: 'Flow ID',
        name: 'flowId',
        type: 'string',
        displayOptions: {
          show: {
            operation: [
              'downloadFlowFile',
              'getFlowResults',
              'getFlowStatus',
              'listFlowUploads',
            ],
          },
        },
        default: '',
        description: 'Flow ID returned by Collect Artifact or Collect VFS File (e.g. F.C123456)',
        required: true,
      },

      // ── Get Flow Results ─────────────────────────────────────────────────────
      {
        displayName: 'Artifact Source',
        name: 'artifactSource',
        type: 'string',
        displayOptions: {
          show: { operation: ['getFlowResults'] },
        },
        default: '',
        description:
          'Artifact source path for results (e.g. ArtifactName/SourceName). Leave blank to retrieve results from all artifact sources in the flow.',
      },

      // ── Download Flow File ───────────────────────────────────────────────────
      {
        displayName: 'File Path Filter',
        name: 'filePathFilter',
        type: 'string',
        displayOptions: {
          show: { operation: ['downloadFlowFile'] },
        },
        default: '',
        placeholder: 'e.g. /etc/passwd or C:\\Windows\\file.txt',
        description:
          'Only download this specific uploaded file path. Leave blank to download all files uploaded by the flow.',
      },
      {
        displayName: 'HTTP API Port',
        name: 'httpApiPort',
        type: 'number',
        displayOptions: {
          show: { operation: ['downloadFlowFile'] },
        },
        default: 8443,
        description: 'Velociraptor HTTPS API port used to download file content (default: 8443).',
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
      let rows: VQLRow[] = [];
      let binaryItems: INodeExecutionData[] | null = null;

      try {
        // ── Execute VQL ────────────────────────────────────────────────────────
        if (operation === 'executeVql') {
          const vql = this.getNodeParameter('vql', i) as string;
          rows = await runVQL(config, vql);
        }

        // ── List Clients ───────────────────────────────────────────────────────
        else if (operation === 'listClients') {
          const lastSeenSeconds = this.getNodeParameter('lastSeenSeconds', i) as number;
          const hostnameFilter = (this.getNodeParameter('hostnameFilter', i) as string).trim();
          const labelFilter = (this.getNodeParameter('labelFilter', i) as string).trim();
          const osFilter = (this.getNodeParameter('osFilter', i) as string).trim();

          const conditions: string[] = [];
          if (lastSeenSeconds > 0) {
            conditions.push(`last_seen_at > (now() - ${lastSeenSeconds}) * 1000000`);
          }
          if (hostnameFilter) {
            conditions.push(`os_info.hostname =~ "(?i)${escapeVQLRegex(hostnameFilter)}"`);
          }
          if (labelFilter) {
            conditions.push(`labels =~ "(?i)${escapeVQLRegex(labelFilter)}"`);
          }
          if (osFilter) {
            conditions.push(`os_info.system =~ "(?i)${escapeVQLRegex(osFilter)}"`);
          }

          const whereClause = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
          const vql =
            `SELECT client_id, os_info.hostname AS hostname, os_info.system AS os, ` +
            `last_seen_at, labels FROM clients()${whereClause}`;
          rows = await runVQL(config, vql);
        }

        // ── Collect Artifact ───────────────────────────────────────────────────
        else if (operation === 'collectArtifact') {
          const clientId = this.getNodeParameter('clientId', i) as string;
          const artifactName = this.getNodeParameter('artifactName', i) as string;
          const artifactParamsRaw = (this.getNodeParameter('artifactParameters', i, '') as string).trim();

          let vql: string;
          if (artifactParamsRaw) {
            let params: Record<string, unknown>;
            try {
              params = JSON.parse(artifactParamsRaw);
            } catch {
              throw new NodeOperationError(
                this.getNode(),
                'Artifact Parameters must be valid JSON — e.g. {"Path": "C:\\\\Temp\\\\file.txt"}',
              );
            }
            // spec=parse_json(data=...) safely passes arbitrary params without VQL dict escaping
            const specJson = JSON.stringify({ [artifactName]: params });
            vql =
              `SELECT collect_client(` +
              `client_id=${JSON.stringify(clientId)}, ` +
              `artifacts=[${JSON.stringify(artifactName)}], ` +
              `spec=parse_json(data=${JSON.stringify(specJson)})) AS Flow FROM scope()`;
          } else {
            vql =
              `SELECT collect_client(` +
              `client_id=${JSON.stringify(clientId)}, ` +
              `artifacts=[${JSON.stringify(artifactName)}]` +
              `) AS Flow FROM scope()`;
          }

          const result = await runVQL(config, vql);
          const flow = result[0]?.Flow as Record<string, unknown> | undefined;
          if (!flow?.flow_id) {
            throw new Error(`collect_client returned no flow_id. Response: ${JSON.stringify(result)}`);
          }

          rows = [{
            client_id: clientId,
            flow_id: flow.flow_id as string,
            artifact: artifactName,
            state: (flow.state as string) || 'RUNNING',
          }];
        }

        // ── Collect VFS File ───────────────────────────────────────────────────
        else if (operation === 'collectVFSFile') {
          const clientId = this.getNodeParameter('clientId', i) as string;
          const filePath = this.getNodeParameter('filePath', i) as string;

          // Modern Velociraptor clients use stat(filename=Components) not stat(filename=Path),
          // so we must pass both. Components is a json_array param: split path on '/' into parts.
          const pathParts = filePath.replace(/\\/g, '/').split('/');
          const components = JSON.stringify(pathParts);
          const specJson = JSON.stringify({ 'System.VFS.DownloadFile': { Path: filePath, Components: components } });
          const vql =
            `SELECT collect_client(` +
            `client_id=${JSON.stringify(clientId)}, ` +
            `artifacts=["System.VFS.DownloadFile"], ` +
            `spec=parse_json(data=${JSON.stringify(specJson)})) AS Flow FROM scope()`;

          const result = await runVQL(config, vql);
          const flow = result[0]?.Flow as Record<string, unknown> | undefined;
          if (!flow?.flow_id) {
            throw new Error(`collect_client returned no flow_id. Response: ${JSON.stringify(result)}`);
          }

          rows = [{
            client_id: clientId,
            flow_id: flow.flow_id as string,
            artifact: 'System.VFS.DownloadFile',
            file_path: filePath,
            state: (flow.state as string) || 'RUNNING',
          }];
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
            rows = result.map((r) => ({ client_id: clientId, flow_id: flowId, ...r }));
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
            // Discover all artifact sources from the flow then query each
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
        }

        // ── List Flow Uploads ──────────────────────────────────────────────────
        else if (operation === 'listFlowUploads') {
          const clientId = this.getNodeParameter('clientId', i) as string;
          const flowId = this.getNodeParameter('flowId', i) as string;

          // uploads() returns: client_path, file_size, uploaded_size, _accessor, vfs_path
          const vql =
            `SELECT client_path AS Path, basename(path=client_path) AS Name, ` +
            `file_size AS Size, uploaded_size AS StoredSize, _accessor AS Type ` +
            `FROM uploads(` +
            `client_id=${JSON.stringify(clientId)}, ` +
            `flow_id=${JSON.stringify(flowId)}` +
            `)`;

          const result = await runVQL(config, vql);
          rows = result.length
            ? result.map((r) => ({ client_id: clientId, flow_id: flowId, ...r }))
            : [{ client_id: clientId, flow_id: flowId, message: 'No uploaded files found' }];
        }

        // ── Download Flow File ─────────────────────────────────────────────────
        else if (operation === 'downloadFlowFile') {
          const clientId = this.getNodeParameter('clientId', i) as string;
          const flowId = this.getNodeParameter('flowId', i) as string;
          const filePathFilter = (this.getNodeParameter('filePathFilter', i, '') as string).trim();
          const httpApiPort = this.getNodeParameter('httpApiPort', i, 8443) as number;

          // uploads() returns: client_path, file_size, _accessor, vfs_path
          const uploadsVql =
            `SELECT client_path AS Path, file_size AS Size, _accessor AS Type, vfs_path AS VfsPath ` +
            `FROM uploads(` +
            `client_id=${JSON.stringify(clientId)}, ` +
            `flow_id=${JSON.stringify(flowId)}` +
            `)`;
          const uploads = await runVQL(config, uploadsVql);
          const filtered = filePathFilter
            ? uploads.filter((u) => u.Path === filePathFilter)
            : uploads;

          // Host is the gRPC connection string host component
          const grpcHost = config.apiConnectionString.split(':')[0];
          binaryItems = [];

          for (const upload of filtered) {
            const uploadPath = upload.Path as string;
            // vfs_path from uploads() is e.g. "fs:/clients/C.xxx/collections/F.xxx/uploads/file/etc/hostname"
            // Strip the "fs:" prefix to get the HTTP API path
            const vfsPath = ((upload.VfsPath as string) || '').replace(/^fs:/, '');

            let fileBuffer: Buffer;
            try {
              fileBuffer = await downloadVFSFile(config, grpcHost, httpApiPort, clientId, vfsPath);
            } catch (err) {
              throw new NodeOperationError(
                this.getNode(),
                `Failed to download ${uploadPath}: ${(err as Error).message}`,
              );
            }

            const fileName = path.basename(uploadPath.replace(/\\/g, '/')) || 'downloaded_file';
            const ext = path.extname(fileName).slice(1);

            const binaryData: IBinaryData = {
              data: fileBuffer.toString('base64'),
              mimeType: 'application/octet-stream',
              fileName,
              fileExtension: ext || undefined,
            };

            binaryItems.push({
              json: {
                client_id: clientId,
                flow_id: flowId,
                path: uploadPath,
                size: upload.Size,
              },
              binary: { data: binaryData },
            });
          }
        } else {
          throw new NodeOperationError(this.getNode(), `Unknown operation: ${operation}`);
        }
      } catch (err) {
        if (err instanceof NodeOperationError) throw err;
        throw new NodeOperationError(
          this.getNode(),
          `Velociraptor error (item ${i}): ${(err as Error).message}`,
          { description: (err as Error).stack },
        );
      }

      if (binaryItems !== null) {
        returnData.push(...binaryItems);
      } else {
        returnData.push(...rows.map((row) => ({ json: row })));
      }
    }

    return [returnData];
  }
}
