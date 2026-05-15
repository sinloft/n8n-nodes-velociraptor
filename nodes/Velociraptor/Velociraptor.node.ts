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

// ── gRPC client factory ────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createGRPCClient(config: VelociraptorConfig): any {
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
    throw new Error(`Failed to load proto definitions: ${(err as Error).message}`);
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
    throw new Error(`Failed to create SSL credentials: ${(err as Error).message}`);
  }

  return new proto.proto.API(config.apiConnectionString, sslCreds, {
    'grpc.ssl_target_name_override': 'VelociraptorServer',
    'grpc.default_authority': 'VelociraptorServer',
  });
}

// ── gRPC VQL executor ─────────────────────────────────────────────────────────

function runVQL(config: VelociraptorConfig, vqlQuery: string): Promise<VQLRow[]> {
  return new Promise((resolve, reject) => {
    let client: ReturnType<typeof createGRPCClient>;
    try {
      client = createGRPCClient(config);
    } catch (err) {
      return reject(err);
    }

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

// ── gRPC VFSGetBuffer file downloader ─────────────────────────────────────────
// Downloads a single file from the server VFS using the existing mTLS connection.
// components = vfs_path (from uploads() VQL) stripped of 'fs:' prefix then split on '/'.
// Reads in 4MB chunks until data.length < requested length (EOF).

function downloadViaGRPC(
  config: VelociraptorConfig,
  components: string[],
  clientId: string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let client: ReturnType<typeof createGRPCClient>;
    try {
      client = createGRPCClient(config);
    } catch (err) {
      return reject(err);
    }

    const CHUNK = 4 * 1024 * 1024; // 4 MB
    const chunks: Buffer[] = [];
    let offset = 0;

    function fetchChunk(): void {
      // client_id must be empty: passing it causes Velociraptor to prepend 'clients/C.xxx/'
      // which doubles the path since vfs_path from uploads() already contains 'clients/C.xxx'.
      client.VFSGetBuffer(
        { client_id: '', components, offset: String(offset), length: CHUNK, org_id: '' },
        (err: Error | null, response: { data?: Buffer | string }) => {
          if (err) {
            try { client.close(); } catch { /* ignore */ }
            return reject(err);
          }
          const raw = response?.data;
          const buf: Buffer = Buffer.isBuffer(raw)
            ? raw
            : typeof raw === 'string' && raw.length > 0
              ? Buffer.from(raw, 'base64')
              : Buffer.alloc(0);

          if (buf.length > 0) {
            chunks.push(buf);
            offset += buf.length;
          }

          if (buf.length < CHUNK) {
            try { client.close(); } catch { /* ignore */ }
            resolve(Buffer.concat(chunks));
          } else {
            fetchChunk();
          }
        },
      );
    }

    fetchChunk();
  });
}

// ── ZipCrypto encrypted ZIP builder ───────────────────────────────────────────
// Pure TypeScript ZipCrypto (Traditional PKWARE Encryption) ZIP writer.
// Creates a single-file encrypted ZIP compatible with 7-Zip, WinZip, etc.
// Convention for malware samples: password = 'infected'

const CRC32_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32OfBuffer(buf: Buffer): number {
  let crc = 0xFFFFFFFF;
  for (const b of buf) crc = (CRC32_TABLE[(crc ^ b) & 0xFF] ^ (crc >>> 8)) >>> 0;
  return (~crc) >>> 0;
}

function buildEncryptedZip(filename: string, data: Buffer, password: string): Buffer {
  const crc = crc32OfBuffer(data);

  let key0 = 305419896, key1 = 591751049, key2 = 878082192;

  function updateKeys(b: number): void {
    key0 = (CRC32_TABLE[(key0 ^ b) & 0xFF] ^ (key0 >>> 8)) >>> 0;
    key1 = (Math.imul(((key1 + (key0 & 0xFF)) >>> 0), 134775813) + 1) >>> 0;
    key2 = (CRC32_TABLE[(key2 ^ (key1 >>> 24)) & 0xFF] ^ (key2 >>> 8)) >>> 0;
  }

  function streamByte(): number {
    const t = (key2 | 2) >>> 0;
    return (Math.imul(t, t ^ 1) >>> 8) & 0xFF;
  }

  function encryptByte(b: number): number {
    const eb = b ^ streamByte();
    updateKeys(b);
    return eb;
  }

  for (const c of Buffer.from(password, 'latin1')) updateKeys(c);

  // 12-byte encryption header: 11 random + 1 CRC check byte, all encrypted
  const hdr = Buffer.alloc(12);
  for (let i = 0; i < 11; i++) hdr[i] = Math.floor(Math.random() * 256);
  hdr[11] = (crc >>> 24) & 0xFF;
  const encHdr = Buffer.from(hdr.map(b => encryptByte(b)));
  const encData = Buffer.from(data.map(b => encryptByte(b)));

  const compressedSize = encHdr.length + encData.length;
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) >>> 0;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) >>> 0;
  const fnBytes = Buffer.from(filename, 'utf8');
  const flags = 0x0001; // encrypted (no data-descriptor; CRC/sizes known upfront)

  // Local file header (30 + filename)
  const lfh = Buffer.alloc(30 + fnBytes.length);
  let p = 0;
  lfh.writeUInt32LE(0x04034b50, p); p += 4;
  lfh.writeUInt16LE(20, p); p += 2;
  lfh.writeUInt16LE(flags, p); p += 2;
  lfh.writeUInt16LE(0, p); p += 2; // stored (no compression)
  lfh.writeUInt16LE(dosTime, p); p += 2;
  lfh.writeUInt16LE(dosDate, p); p += 2;
  lfh.writeUInt32LE(crc, p); p += 4;
  lfh.writeUInt32LE(compressedSize, p); p += 4;
  lfh.writeUInt32LE(data.length, p); p += 4;
  lfh.writeUInt16LE(fnBytes.length, p); p += 2;
  lfh.writeUInt16LE(0, p); p += 2;
  fnBytes.copy(lfh, p);

  // Data descriptor
  const dd = Buffer.alloc(16);
  dd.writeUInt32LE(0x08074b50, 0);
  dd.writeUInt32LE(crc, 4);
  dd.writeUInt32LE(compressedSize, 8);
  dd.writeUInt32LE(data.length, 12);

  const cdOffset = lfh.length + encHdr.length + encData.length + dd.length;

  // Central directory header (46 + filename)
  const cdh = Buffer.alloc(46 + fnBytes.length);
  p = 0;
  cdh.writeUInt32LE(0x02014b50, p); p += 4;
  cdh.writeUInt16LE(20, p); p += 2;
  cdh.writeUInt16LE(20, p); p += 2;
  cdh.writeUInt16LE(flags, p); p += 2;
  cdh.writeUInt16LE(0, p); p += 2;
  cdh.writeUInt16LE(dosTime, p); p += 2;
  cdh.writeUInt16LE(dosDate, p); p += 2;
  cdh.writeUInt32LE(crc, p); p += 4;
  cdh.writeUInt32LE(compressedSize, p); p += 4;
  cdh.writeUInt32LE(data.length, p); p += 4;
  cdh.writeUInt16LE(fnBytes.length, p); p += 2;
  cdh.writeUInt16LE(0, p); p += 2; // extra
  cdh.writeUInt16LE(0, p); p += 2; // comment
  cdh.writeUInt16LE(0, p); p += 2; // disk start
  cdh.writeUInt16LE(0, p); p += 2; // internal attr
  cdh.writeUInt32LE(0, p); p += 4; // external attr
  cdh.writeUInt32LE(0, p); p += 4; // local header offset
  fnBytes.copy(cdh, p);

  // End of central directory
  const eocd = Buffer.alloc(22);
  p = 0;
  eocd.writeUInt32LE(0x06054b50, p); p += 4;
  eocd.writeUInt16LE(0, p); p += 2;
  eocd.writeUInt16LE(0, p); p += 2;
  eocd.writeUInt16LE(1, p); p += 2;
  eocd.writeUInt16LE(1, p); p += 2;
  eocd.writeUInt32LE(cdh.length, p); p += 4;
  eocd.writeUInt32LE(cdOffset, p); p += 4;
  eocd.writeUInt16LE(0, p);

  return Buffer.concat([lfh, encHdr, encData, dd, cdh, eocd]);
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
            description: 'Download a specific file uploaded by a completed collection flow via gRPC',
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
          'Download only this specific file path from the flow. Leave blank to download all files uploaded by the flow. ' +
          'For a single file (e.g. from Collect VFS File), set this to the exact path used during collection.',
      },
      {
        displayName: 'Password-Protected ZIP',
        name: 'passwordProtectedZip',
        type: 'boolean',
        displayOptions: {
          show: { operation: ['downloadFlowFile'] },
        },
        default: false,
        description:
          'Whether to wrap the downloaded file in a password-protected ZIP archive. ' +
          'Recommended when downloading suspicious or potentially malicious files for safe handling.',
      },
      {
        displayName: 'ZIP Password',
        name: 'zipPassword',
        type: 'string',
        typeOptions: { password: true },
        displayOptions: {
          show: { operation: ['downloadFlowFile'], passwordProtectedZip: [true] },
        },
        default: 'infected',
        description:
          'Password for the ZIP archive. Convention in malware analysis is "infected". ' +
          'Uses ZipCrypto (Traditional PKWARE Encryption) — compatible with 7-Zip, WinZip, and most analysis tools.',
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

          // Determine which sources to query.
          // - No artifactSource: all sources from the flow
          // - artifactSource contains '/': specific Artifact/Source path — query directly
          // - artifactSource without '/': artifact name only — enumerate and filter by prefix
          let sourcesToQuery: string[];

          if (artifactSource.includes('/')) {
            sourcesToQuery = [artifactSource];
          } else {
            const flowVql =
              `SELECT artifacts_with_results FROM flows(` +
              `client_id=${JSON.stringify(clientId)}, ` +
              `flow_id=${JSON.stringify(flowId)}` +
              `)`;
            let allSources: string[] = [];
            for (let attempt = 0; attempt < 5; attempt++) {
              const flowResult = await runVQL(config, flowVql);
              allSources = (flowResult[0]?.artifacts_with_results as string[]) || [];
              if (allSources.length) break;
              if (attempt < 4) await new Promise((r) => setTimeout(r, 3000));
            }
            sourcesToQuery = artifactSource
              ? allSources.filter((s) => s === artifactSource || s.startsWith(`${artifactSource}/`))
              : allSources;
          }

          // Query each source and return one hierarchical item per source.
          rows = [];
          for (const src of sourcesToQuery) {
            const slashIdx = src.indexOf('/');
            const artifactName = slashIdx >= 0 ? src.substring(0, slashIdx) : src;
            const srcVql =
              `SELECT * FROM source(` +
              `client_id=${JSON.stringify(clientId)}, ` +
              `flow_id=${JSON.stringify(flowId)}, ` +
              `artifact=${JSON.stringify(src)}` +
              `)`;
            const srcRows = await runVQL(config, srcVql);
            rows.push({
              artifact: artifactName,
              source: src,
              result_count: srcRows.length,
              rows: srcRows,
            });
          }

          if (rows.length === 0) {
            rows = [{
              client_id: clientId,
              flow_id: flowId,
              artifact: artifactSource || null,
              message: 'No results found',
            }];
          }
        }

        // ── List Flow Uploads ──────────────────────────────────────────────────
        else if (operation === 'listFlowUploads') {
          const clientId = this.getNodeParameter('clientId', i) as string;
          const flowId = this.getNodeParameter('flowId', i) as string;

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

        // ── Download Flow File (gRPC VFSGetBuffer) ─────────────────────────────
        else if (operation === 'downloadFlowFile') {
          const clientId = this.getNodeParameter('clientId', i) as string;
          const flowId = this.getNodeParameter('flowId', i) as string;
          const filePathFilter = (this.getNodeParameter('filePathFilter', i, '') as string).trim();
          const passwordProtectedZip = this.getNodeParameter('passwordProtectedZip', i, false) as boolean;
          const zipPassword = passwordProtectedZip
            ? (this.getNodeParameter('zipPassword', i, 'infected') as string) || 'infected'
            : '';

          // Fetch upload metadata via VQL (vfs_path field is essential for VFSGetBuffer)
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

          if (filtered.length === 0) {
            throw new NodeOperationError(
              this.getNode(),
              filePathFilter
                ? `No uploaded file matches path "${filePathFilter}" in flow ${flowId}. Run List Flow Uploads to see available paths.`
                : `No uploaded files found in flow ${flowId}.`,
            );
          }

          binaryItems = [];

          for (const upload of filtered) {
            const uploadPath = upload.Path as string;

            // vfs_path from uploads(): e.g. "fs:/clients/C.xxx/collections/F.xxx/uploads/file/etc/hostname"
            // Strip "fs:" prefix then split on '/' for VFSGetBuffer components
            const rawVfsPath = ((upload.VfsPath as string) || '').replace(/^fs:/, '');
            const components = rawVfsPath.split('/').filter((s) => s.length > 0);

            if (components.length === 0) {
              throw new NodeOperationError(
                this.getNode(),
                `Cannot determine VFS path for ${uploadPath} — vfs_path from uploads() was empty or missing.`,
              );
            }

            let fileBuffer: Buffer;
            try {
              fileBuffer = await downloadViaGRPC(config, components, clientId);
            } catch (err) {
              throw new NodeOperationError(
                this.getNode(),
                `Failed to download ${uploadPath} via gRPC: ${(err as Error).message}`,
              );
            }

            const baseName = path.basename(uploadPath.replace(/\\/g, '/')) || 'downloaded_file';
            const ext = path.extname(baseName).slice(1);

            let outputBuffer: Buffer;
            let outputName: string;
            let outputExt: string;
            let outputMime: string;

            if (passwordProtectedZip) {
              const zipName = `${baseName}.zip`;
              outputBuffer = buildEncryptedZip(baseName, fileBuffer, zipPassword);
              outputName = zipName;
              outputExt = 'zip';
              outputMime = 'application/zip';
            } else {
              outputBuffer = fileBuffer;
              outputName = baseName;
              outputExt = ext || undefined as unknown as string;
              outputMime = 'application/octet-stream';
            }

            const binaryData: IBinaryData = {
              data: outputBuffer.toString('base64'),
              mimeType: outputMime,
              fileName: outputName,
              fileExtension: outputExt || undefined,
            };

            binaryItems.push({
              json: {
                client_id: clientId,
                flow_id: flowId,
                path: uploadPath,
                size: upload.Size,
                ...(passwordProtectedZip ? { zip_filename: outputName, zip_password: zipPassword } : {}),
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
