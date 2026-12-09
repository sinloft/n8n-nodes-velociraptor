import * as path from 'path';
import {
	NodeConnectionTypes,
	NodeOperationError,
	type ICredentialDataDecryptedObject,
	type ICredentialTestFunctions,
	type ICredentialsDecrypted,
	type IDataObject,
	type IExecuteFunctions,
	type INodeCredentialTestResult,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';

import { loadConfig, VelociraptorClient, vfsPathToComponents, type VQLRow } from './transport';
import { buildEncryptedZip } from './zip';

// ── Helpers ───────────────────────────────────────────────────────────────────

const TERMINAL_FLOW_STATES = new Set(['FINISHED', 'ERROR']);
const ZIP32_MAX_BYTES = 0xffffffff - 64;

interface ExecOptions {
	orgId?: string;
	queryTimeout?: number;
	waitForCompletion?: boolean;
	maxWaitSeconds?: number;
	accessor?: string;
}

/** Split a client path into the components System.VFS.DownloadFile expects. */
export function clientPathToComponents(filePath: string): string[] {
	return filePath.split(/[\\/]+/).filter((s) => s.length > 0);
}

/** Artifact parameters must be strings; serialise arrays/objects/numbers as JSON. */
export function normaliseArtifactParams(params: IDataObject): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(params)) {
		if (value === null || value === undefined) continue;
		out[key] = typeof value === 'string' ? value : JSON.stringify(value);
	}
	return out;
}

const sleep = async (ms: number) => await new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── Node ──────────────────────────────────────────────────────────────────────

export class Velociraptor implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Velociraptor',
		name: 'velociraptor',
		icon: { light: 'file:velociraptor.svg', dark: 'file:velociraptor.dark.svg' },
		group: ['transform'],
		version: [1, 1.1],
		defaultVersion: 1.1,
		subtitle: '={{$parameter["operation"]}}',
		description: 'Run VQL, collect artifacts and download files with the Velociraptor DFIR platform (gRPC API)',
		defaults: {
			name: 'Velociraptor',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'velociraptorApi',
				required: true,
				testedBy: 'velociraptorApiTest',
			},
		],
		properties: [
			// Kept as a flat operation list (no resources) so workflows built on v1 keep working.
			// eslint-disable-next-line @n8n/community-nodes/resource-operation-pattern
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Collect Artifact',
						value: 'collectArtifact',
						description: 'Start an artifact collection (e.g. Linux.Memory.AVML) on a client',
						action: 'Collect artifact on a client',
					},
					{
						name: 'Collect VFS File',
						value: 'collectVFSFile',
						description: 'Collect a single file from a client using System.VFS.DownloadFile',
						action: 'Collect a file from a client',
					},
					{
						name: 'Download Flow File',
						value: 'downloadFlowFile',
						description: 'Download files uploaded by a collection flow as binary data',
						action: 'Download uploaded file from a flow',
					},
					{
						name: 'Execute VQL',
						value: 'executeVql',
						description: 'Run an arbitrary VQL query on the server and return the rows',
						action: 'Execute a VQL query',
					},
					{
						name: 'Get Flow Results',
						value: 'getFlowResults',
						description: 'Retrieve the result rows of a collection flow',
						action: 'Get flow results',
					},
					{
						name: 'Get Flow Status',
						value: 'getFlowStatus',
						description: 'Check the state of a collection flow',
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
						description: 'List files uploaded to the server by a collection flow',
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
				displayOptions: { show: { operation: ['executeVql'] } },
				default: 'SELECT * FROM clients() LIMIT 10',
				description:
					'VQL query to execute on the Velociraptor server. Reference query parameters by name, e.g. <code>SELECT * FROM clients(search=Host)</code>.',
				required: true,
			},
			{
				displayName: 'Query Parameters',
				name: 'queryParameters',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true },
				placeholder: 'Add Parameter',
				displayOptions: { show: { operation: ['executeVql'] } },
				default: {},
				description:
					'Values passed to the query as VQL variables. Safer than putting expressions inside the query text, because values are never parsed as VQL.',
				options: [
					{
						displayName: 'Parameter',
						name: 'parameter',
						values: [
							{
								displayName: 'Name',
								name: 'name',
								type: 'string',
								default: '',
								placeholder: 'e.g. Host',
							},
							{
								displayName: 'Value',
								name: 'value',
								type: 'string',
								default: '',
							},
						],
					},
				],
			},

			// ── List Clients ─────────────────────────────────────────────────────────
			{
				displayName: 'Last Seen Within (Seconds)',
				name: 'lastSeenSeconds',
				type: 'number',
				displayOptions: { show: { operation: ['listClients'] } },
				default: 3600,
				description: 'Only return clients seen within this many seconds. Set to 0 for all clients.',
			},
			{
				displayName: 'Hostname Filter',
				name: 'hostnameFilter',
				type: 'string',
				displayOptions: { show: { operation: ['listClients'] } },
				default: '',
				placeholder: 'e.g. web-server or web.*prod',
				description: 'Case-insensitive substring or regex matched against hostname. Leave blank to skip.',
			},
			{
				displayName: 'Label Filter',
				name: 'labelFilter',
				type: 'string',
				displayOptions: { show: { operation: ['listClients'] } },
				default: '',
				placeholder: 'e.g. windows-workstation',
				description: 'Case-insensitive substring or regex matched against client labels. Leave blank to skip.',
			},
			{
				displayName: 'OS Filter',
				name: 'osFilter',
				type: 'string',
				displayOptions: { show: { operation: ['listClients'] } },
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
				placeholder: 'e.g. C.1234567890abcdef',
				description: 'Velociraptor client ID',
				required: true,
			},

			// ── Collect Artifact ─────────────────────────────────────────────────────
			{
				displayName: 'Artifact Name',
				name: 'artifactName',
				type: 'string',
				displayOptions: { show: { operation: ['collectArtifact'], '@version': [1] } },
				default: 'Custom.BrowserExtensions',
				description: 'Name of the artifact to collect',
				required: true,
			},
			{
				displayName: 'Artifact Name',
				name: 'artifactName',
				type: 'string',
				displayOptions: { show: { operation: ['collectArtifact'], '@version': [{ _cnd: { gte: 1.1 } }] } },
				default: 'Generic.Client.Info',
				placeholder: 'e.g. Linux.Memory.AVML or Windows.Memory.Acquisition',
				description: 'Name of the artifact to collect',
				required: true,
			},
			{
				displayName: 'Artifact Parameters',
				name: 'artifactParameters',
				type: 'string',
				typeOptions: { rows: 4 },
				displayOptions: { show: { operation: ['collectArtifact'] } },
				default: '',
				placeholder: '{"SearchFilesGlob": "C:\\\\Users\\\\**\\\\*.docx"}',
				description:
					"Optional JSON object of artifact parameters. Keys must match the artifact's parameter names exactly. Non-string values (arrays, numbers) are sent as JSON.",
			},

			// ── Collect VFS File ─────────────────────────────────────────────────────
			{
				displayName: 'File Path',
				name: 'filePath',
				type: 'string',
				displayOptions: { show: { operation: ['collectVFSFile'] } },
				default: '',
				placeholder: 'e.g. C:\\Windows\\System32\\drivers\\etc\\hosts or /etc/passwd',
				description: 'Absolute path of the file to collect from the client (runs System.VFS.DownloadFile)',
				required: true,
			},

			// ── Shared: Flow ID ──────────────────────────────────────────────────────
			{
				displayName: 'Flow ID',
				name: 'flowId',
				type: 'string',
				displayOptions: {
					show: {
						operation: ['downloadFlowFile', 'getFlowResults', 'getFlowStatus', 'listFlowUploads'],
					},
				},
				default: '',
				placeholder: 'e.g. F.CQ1234567890',
				description: 'Flow ID returned by Collect Artifact or Collect VFS File',
				required: true,
			},

			// ── Get Flow Results ─────────────────────────────────────────────────────
			{
				displayName: 'Artifact Source',
				name: 'artifactSource',
				type: 'string',
				displayOptions: { show: { operation: ['getFlowResults'] } },
				default: '',
				placeholder: 'e.g. Generic.Client.Info/BasicInformation',
				description:
					'Artifact or Artifact/Source to return. Leave blank to return results from all sources in the flow.',
			},

			// ── Download Flow File ───────────────────────────────────────────────────
			{
				displayName: 'File Path Filter',
				name: 'filePathFilter',
				type: 'string',
				displayOptions: { show: { operation: ['downloadFlowFile'] } },
				default: '',
				placeholder: 'e.g. /etc/passwd or C:\\Windows\\file.txt',
				description:
					'Download only the upload with this exact client path. Leave blank to download every file uploaded by the flow.',
			},
			{
				displayName: 'Password-Protected ZIP',
				name: 'passwordProtectedZip',
				type: 'boolean',
				displayOptions: { show: { operation: ['downloadFlowFile'] } },
				default: false,
				description:
					'Whether to wrap each downloaded file in a password-protected ZIP archive (ZipCrypto, max 4 GB). Recommended for suspicious or malicious files.',
			},
			{
				displayName: 'ZIP Password',
				name: 'zipPassword',
				type: 'string',
				typeOptions: { password: true },
				displayOptions: { show: { operation: ['downloadFlowFile'], passwordProtectedZip: [true] } },
				default: 'infected',
				description:
					'Password for the ZIP archive. The malware-analysis convention is "infected". ZipCrypto is compatible with 7-Zip, WinZip and most analysis tools.',
			},

			// ── Options (all operations) ─────────────────────────────────────────────
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Accessor',
						name: 'accessor',
						type: 'options',
						displayOptions: { show: { '/operation': ['collectVFSFile'] } },
						options: [
							{ name: 'Auto', value: 'auto', description: 'File API, falling back to raw NTFS for locked files' },
							{ name: 'File', value: 'file', description: 'Regular OS file API' },
							{ name: 'NTFS', value: 'ntfs', description: 'Raw NTFS parsing (Windows only)' },
						],
						default: 'auto',
						description: 'Velociraptor accessor used to read the file on the client',
					},
					{
						displayName: 'Max Wait (Seconds)',
						name: 'maxWaitSeconds',
						type: 'number',
						typeOptions: { minValue: 1 },
						displayOptions: { show: { '/operation': ['collectArtifact', 'collectVFSFile'], waitForCompletion: [true] } },
						default: 300,
						description:
							'How long to wait for the flow to finish. If it is still running afterwards, the node returns the current state with <code>timed_out: true</code>.',
					},
					{
						displayName: 'Organization ID',
						name: 'orgId',
						type: 'string',
						default: '',
						placeholder: 'e.g. O123',
						description: 'Velociraptor organization to run in (multi-tenant servers). Leave blank for the root org.',
					},
					{
						displayName: 'Query Timeout (Seconds)',
						name: 'queryTimeout',
						type: 'number',
						typeOptions: { minValue: 0 },
						default: 0,
						description: 'Server-side timeout for each VQL query. 0 uses the server default.',
					},
					{
						displayName: 'Wait for Completion',
						name: 'waitForCompletion',
						type: 'boolean',
						displayOptions: { show: { '/operation': ['collectArtifact', 'collectVFSFile'] } },
						default: false,
						description:
							'Whether to wait until the flow is FINISHED or ERROR before continuing, instead of returning as soon as it is scheduled',
					},
				],
			},
		],
	};

	methods = {
		credentialTest: {
			async velociraptorApiTest(
				this: ICredentialTestFunctions,
				credential: ICredentialsDecrypted<ICredentialDataDecryptedObject>,
			): Promise<INodeCredentialTestResult> {
				let client: VelociraptorClient | undefined;
				try {
					client = new VelociraptorClient(loadConfig(credential.data ?? {}));
					const rows = await client.query('SELECT count() AS n FROM clients() GROUP BY 1', { timeoutSeconds: 15 });
					const n = (rows[0]?.n as number) ?? 0;
					return { status: 'OK', message: `Connected — ${n} client(s) enrolled` };
				} catch (err) {
					return { status: 'Error', message: (err as Error).message };
				} finally {
					client?.close();
				}
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const operation = this.getNodeParameter('operation', 0) as string;
		const credentials = await this.getCredentials('velociraptorApi');

		let client: VelociraptorClient;
		try {
			client = new VelociraptorClient(loadConfig(credentials));
		} catch (err) {
			throw new NodeOperationError(this.getNode(), `Credential error: ${(err as Error).message}`);
		}

		const returnData: INodeExecutionData[] = [];

		try {
			for (let i = 0; i < items.length; i++) {
				try {
					const options = this.getNodeParameter('options', i, {}) as ExecOptions;
					const q = async (vql: string, env: Record<string, string | number | boolean> = {}) =>
						await client.query(vql, {
							env,
							orgId: options.orgId?.trim() ?? '',
							timeoutSeconds: options.queryTimeout ?? 0,
						});

					const getFlow = async (clientId: string, flowId: string): Promise<VQLRow | undefined> =>
						(
							await q(
								'SELECT state, status, total_collected_rows, total_uploaded_files, total_uploaded_bytes, ' +
									'artifacts_with_results, create_time, start_time, active_time, execution_duration, backtrace ' +
									'FROM flows(client_id=ClientId, flow_id=FlowId)',
								{ ClientId: clientId, FlowId: flowId },
							)
						)[0];

					const startCollection = async (
						clientId: string,
						artifactName: string,
						params: Record<string, string> | undefined,
					): Promise<IDataObject> => {
						// Variable names must not shadow VQL built-ins (e.g. `Artifact`), or the built-in wins silently.
						const env: Record<string, string> = { ClientId: clientId, ArtifactName: artifactName };
						let vql = 'SELECT collect_client(client_id=ClientId, artifacts=ArtifactName) AS Flow FROM scope()';
						if (params) {
							env.ArtifactSpec = JSON.stringify({ [artifactName]: params });
							vql =
								'SELECT collect_client(client_id=ClientId, artifacts=ArtifactName, spec=parse_json(data=ArtifactSpec)) AS Flow FROM scope()';
						}
						const result = await q(vql, env);
						const flow = result[0]?.Flow as IDataObject | undefined;
						if (!flow?.flow_id) {
							throw new NodeOperationError(
								this.getNode(),
								`collect_client returned no flow — check the client ID and artifact name. Server log: ${client.lastLogs.filter((l) => !/^(Starting query|Time \d)/.test(l)).join(' | ') || '(empty)'}`,
								{ itemIndex: i },
							);
						}
						const out: IDataObject = {
							client_id: clientId,
							flow_id: flow.flow_id,
							artifact: artifactName,
							state: 'WAITING',
						};

						if (options.waitForCompletion) {
							const deadline = Date.now() + (options.maxWaitSeconds ?? 300) * 1000;
							let status: VQLRow | undefined;
							for (;;) {
								status = await getFlow(clientId, flow.flow_id as string);
								if (TERMINAL_FLOW_STATES.has(status?.state as string)) break;
								if (Date.now() >= deadline) {
									out.timed_out = true;
									break;
								}
								await sleep(Math.min(3000, Math.max(0, deadline - Date.now())));
							}
							Object.assign(out, status ?? {});
						}
						return out;
					};

					let rows: IDataObject[] = [];
					let binaryItems: INodeExecutionData[] | null = null;

					// ── Execute VQL ──────────────────────────────────────────────────
					if (operation === 'executeVql') {
						const vql = this.getNodeParameter('vql', i) as string;
						const parameters = this.getNodeParameter('queryParameters.parameter', i, []) as Array<{
							name: string;
							value: string;
						}>;
						const env: Record<string, string> = {};
						for (const p of parameters) {
							if (p.name?.trim()) env[p.name.trim()] = p.value ?? '';
						}
						rows = await q(vql, env);
					}

					// ── List Clients ─────────────────────────────────────────────────
					else if (operation === 'listClients') {
						const lastSeenSeconds = this.getNodeParameter('lastSeenSeconds', i, 0) as number;
						const env: Record<string, string | number> = {};
						const conditions: string[] = [];
						if (lastSeenSeconds > 0) {
							env.LastSeenSeconds = lastSeenSeconds;
							conditions.push('last_seen_at > (now() - int(int=LastSeenSeconds)) * 1000000');
						}
						const filters: Array<[string, string, string]> = [
							['hostnameFilter', 'HostnameRegex', 'os_info.hostname'],
							['labelFilter', 'LabelRegex', 'labels'],
							['osFilter', 'OsRegex', 'os_info.system'],
						];
						for (const [param, variable, field] of filters) {
							const value = (this.getNodeParameter(param, i, '') as string).trim();
							if (value) {
								env[variable] = `(?i)${value}`;
								conditions.push(`${field} =~ ${variable}`);
							}
						}
						const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
						rows = await q(
							'SELECT client_id, os_info.hostname AS hostname, os_info.system AS os, ' +
								`last_seen_at, labels FROM clients()${where}`,
							env,
						);
					}

					// ── Collect Artifact ─────────────────────────────────────────────
					else if (operation === 'collectArtifact') {
						const clientId = (this.getNodeParameter('clientId', i) as string).trim();
						const artifactName = (this.getNodeParameter('artifactName', i) as string).trim();
						const raw = this.getNodeParameter('artifactParameters', i, '') as string | IDataObject;

						let params: Record<string, string> | undefined;
						if (typeof raw === 'object' && raw !== null) {
							params = normaliseArtifactParams(raw);
						} else if (raw.trim()) {
							let parsed: unknown;
							try {
								parsed = JSON.parse(raw);
							} catch {
								throw new NodeOperationError(
									this.getNode(),
									'Artifact Parameters must be valid JSON — e.g. {"Path": "/etc/hostname"}',
									{ itemIndex: i },
								);
							}
							if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
								throw new NodeOperationError(this.getNode(), 'Artifact Parameters must be a JSON object', {
									itemIndex: i,
								});
							}
							params = normaliseArtifactParams(parsed as IDataObject);
						}

						rows = [await startCollection(clientId, artifactName, params)];
					}

					// ── Collect VFS File ─────────────────────────────────────────────
					else if (operation === 'collectVFSFile') {
						const clientId = (this.getNodeParameter('clientId', i) as string).trim();
						const filePath = (this.getNodeParameter('filePath', i) as string).trim();
						const components = clientPathToComponents(filePath);
						if (components.length === 0) {
							throw new NodeOperationError(this.getNode(), 'File Path must not be empty', { itemIndex: i });
						}
						// Velociraptor ≥0.7 clients read Components (Path is only used by very old clients).
						const result = await startCollection(clientId, 'System.VFS.DownloadFile', {
							Path: filePath,
							Components: JSON.stringify(components),
							Accessor: options.accessor || 'auto',
						});
						rows = [{ ...result, file_path: filePath }];
					}

					// ── Get Flow Status ──────────────────────────────────────────────
					else if (operation === 'getFlowStatus') {
						const clientId = (this.getNodeParameter('clientId', i) as string).trim();
						const flowId = (this.getNodeParameter('flowId', i) as string).trim();
						const flow = await getFlow(clientId, flowId);
						rows = [
							flow
								? { client_id: clientId, flow_id: flowId, ...flow }
								: { client_id: clientId, flow_id: flowId, state: 'NOT_FOUND' },
						];
					}

					// ── Get Flow Results ─────────────────────────────────────────────
					else if (operation === 'getFlowResults') {
						const clientId = (this.getNodeParameter('clientId', i) as string).trim();
						const flowId = (this.getNodeParameter('flowId', i) as string).trim();
						const artifactSource = (this.getNodeParameter('artifactSource', i, '') as string).trim();

						let sources: string[];
						if (artifactSource.includes('/')) {
							sources = [artifactSource];
						} else {
							// artifacts_with_results can lag a few seconds behind a FINISHED state.
							let all: string[] = [];
							for (let attempt = 0; attempt < 5; attempt++) {
								const flow = await getFlow(clientId, flowId);
								if (!flow) {
									throw new NodeOperationError(this.getNode(), `Flow ${flowId} not found on client ${clientId}`, {
										itemIndex: i,
									});
								}
								all = (flow.artifacts_with_results as string[]) || [];
								if (all.length || (TERMINAL_FLOW_STATES.has(flow.state as string) && attempt >= 1)) break;
								if (attempt < 4) await sleep(3000);
							}
							sources = artifactSource
								? all.filter((s) => s === artifactSource || s.startsWith(`${artifactSource}/`))
								: all;
						}

						for (const source of sources) {
							const sourceRows = await q('SELECT * FROM source(client_id=ClientId, flow_id=FlowId, artifact=SourceName)', {
								ClientId: clientId,
								FlowId: flowId,
								SourceName: source,
							});
							rows.push({
								artifact: source.split('/')[0],
								source,
								result_count: sourceRows.length,
								rows: sourceRows,
							});
						}

						if (rows.length === 0) {
							rows = [
								{ client_id: clientId, flow_id: flowId, artifact: artifactSource || null, message: 'No results found' },
							];
						}
					}

					// ── List Flow Uploads ────────────────────────────────────────────
					else if (operation === 'listFlowUploads') {
						const clientId = (this.getNodeParameter('clientId', i) as string).trim();
						const flowId = (this.getNodeParameter('flowId', i) as string).trim();
						const result = await q(
							'SELECT client_path AS Path, basename(path=client_path) AS Name, file_size AS Size, ' +
								'uploaded_size AS StoredSize, _accessor AS Type, vfs_path AS VfsPath ' +
								'FROM uploads(client_id=ClientId, flow_id=FlowId)',
							{ ClientId: clientId, FlowId: flowId },
						);
						rows = result.length
							? result.map((r) => ({ client_id: clientId, flow_id: flowId, ...r }))
							: [{ client_id: clientId, flow_id: flowId, message: 'No uploaded files found' }];
					}

					// ── Download Flow File ───────────────────────────────────────────
					else if (operation === 'downloadFlowFile') {
						const clientId = (this.getNodeParameter('clientId', i) as string).trim();
						const flowId = (this.getNodeParameter('flowId', i) as string).trim();
						const filePathFilter = (this.getNodeParameter('filePathFilter', i, '') as string).trim();
						const passwordProtectedZip = this.getNodeParameter('passwordProtectedZip', i, false) as boolean;
						const zipPassword = passwordProtectedZip
							? (this.getNodeParameter('zipPassword', i, 'infected') as string) || 'infected'
							: '';

						const uploads = await q(
							'SELECT client_path AS Path, file_size AS Size, uploaded_size AS StoredSize, ' +
								'vfs_path AS VfsPath, _Components AS Components ' +
								'FROM uploads(client_id=ClientId, flow_id=FlowId)',
							{ ClientId: clientId, FlowId: flowId },
						);
						const selected = filePathFilter ? uploads.filter((u) => u.Path === filePathFilter) : uploads;
						if (selected.length === 0) {
							throw new NodeOperationError(
								this.getNode(),
								filePathFilter
									? `No uploaded file matches path "${filePathFilter}" in flow ${flowId}. Run List Flow Uploads to see available paths.`
									: `No uploaded files found in flow ${flowId}.`,
								{ itemIndex: i },
							);
						}

						binaryItems = [];
						for (const upload of selected) {
							const uploadPath = upload.Path as string;
							const components = Array.isArray(upload.Components)
								? (upload.Components as string[])
								: vfsPathToComponents((upload.VfsPath as string) || '');
							if (components.length === 0) {
								throw new NodeOperationError(this.getNode(), `Cannot determine the server path of ${uploadPath}`, {
									itemIndex: i,
								});
							}
							const baseName = path.basename(uploadPath.replace(/\\/g, '/')) || 'downloaded_file';
							const orgId = options.orgId?.trim() ?? '';

							let binary;
							if (passwordProtectedZip) {
								if (((upload.StoredSize as number) ?? 0) > ZIP32_MAX_BYTES) {
									throw new NodeOperationError(
										this.getNode(),
										`${uploadPath} is larger than 4 GB and cannot be wrapped in a ZipCrypto archive — disable "Password-Protected ZIP"`,
										{ itemIndex: i },
									);
								}
								const data = await client.readFile(components, orgId);
								binary = await this.helpers.prepareBinaryData(
									buildEncryptedZip(baseName, data, zipPassword),
									`${baseName}.zip`,
									'application/zip',
								);
							} else {
								binary = await this.helpers.prepareBinaryData(
									client.createReadStream(components, orgId),
									baseName,
									'application/octet-stream',
								);
							}

							binaryItems.push({
								json: {
									client_id: clientId,
									flow_id: flowId,
									path: uploadPath,
									size: upload.Size,
									...(passwordProtectedZip ? { zip_filename: `${baseName}.zip`, zip_password: zipPassword } : {}),
								},
								binary: { data: binary },
								pairedItem: { item: i },
							});
						}
					} else {
						throw new NodeOperationError(this.getNode(), `Unknown operation: ${operation}`, { itemIndex: i });
					}

					if (binaryItems) {
						returnData.push(...binaryItems);
					} else {
						returnData.push(...rows.map((row) => ({ json: row, pairedItem: { item: i } })));
					}
				} catch (err) {
					if (this.continueOnFail()) {
						returnData.push({ json: { error: (err as Error).message }, pairedItem: { item: i } });
						continue;
					}
					// Returns `err` unchanged when it already is a NodeOperationError.
					throw new NodeOperationError(this.getNode(), err as Error, { itemIndex: i });
				}
			}
		} finally {
			client.close();
		}

		return [returnData];
	}
}
