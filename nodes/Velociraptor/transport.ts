// Transport code has no access to getNode(); the node wraps every error in NodeOperationError.
/* eslint-disable @n8n/community-nodes/require-node-api-error */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import * as protobuf from 'protobufjs';
import * as yaml from 'js-yaml';
import { Readable } from 'stream';
import type { IDataObject } from 'n8n-workflow';

import { VELOCIRAPTOR_PROTO } from './proto';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface VelociraptorConfig {
	apiConnectionString: string;
	caCert: string;
	clientCert: string;
	clientKey: string;
	/** Name the server certificate is issued for. Velociraptor uses "VelociraptorServer". */
	serverName: string;
}

export type VQLRow = IDataObject;

export interface QueryOptions {
	/** Values exposed to the query as VQL variables — use instead of string interpolation. */
	env?: Record<string, string | number | boolean>;
	orgId?: string;
	/** Server-side query timeout in seconds (0 = server default). */
	timeoutSeconds?: number;
	/** Fail when the server logs an ERROR for this query (default true). */
	failOnError?: boolean;
}

export class VelociraptorQueryError extends Error {
	constructor(
		message: string,
		readonly logs: string[],
	) {
		super(message);
		this.name = 'VelociraptorQueryError';
	}
}

// ── Credentials ──────────────────────────────────────────────────────────────

const DEFAULT_SERVER_NAME = 'VelociraptorServer';

export function loadConfig(credentials: Record<string, unknown>): VelociraptorConfig {
	const serverName = ((credentials.serverName as string) || '').trim() || DEFAULT_SERVER_NAME;

	if ((credentials.authType ?? 'yaml') === 'yaml') {
		const yamlContent = ((credentials.yamlContent as string) || '').trim();
		if (!yamlContent) {
			throw new Error('API Client YAML content is required — paste your api_client.yaml contents');
		}
		let parsed: Record<string, unknown> | undefined;
		try {
			parsed = yaml.load(yamlContent, { schema: yaml.FAILSAFE_SCHEMA }) as Record<string, unknown>;
		} catch (err) {
			throw new Error(`Could not parse API Client YAML: ${(err as Error).message}`);
		}
		if (!parsed || typeof parsed !== 'object' || !parsed.api_connection_string) {
			throw new Error(
				'api_connection_string not found in pasted YAML — check that you pasted the full api_client.yaml content',
			);
		}
		return {
			apiConnectionString: String(parsed.api_connection_string).trim(),
			caCert: String(parsed.ca_certificate ?? ''),
			clientCert: String(parsed.client_cert ?? ''),
			clientKey: String(parsed.client_private_key ?? ''),
			serverName,
		};
	}

	return {
		apiConnectionString: ((credentials.apiUrl as string) || '').trim(),
		caCert: normalisePem((credentials.caCert as string) || ''),
		clientCert: normalisePem((credentials.clientCert as string) || ''),
		clientKey: normalisePem((credentials.clientKey as string) || ''),
		serverName,
	};
}

/**
 * Re-wrap PEM blocks whose line breaks were lost (e.g. pasted into a single-line
 * password input). Well-formed PEM is returned unchanged.
 */
export function normalisePem(pem: string): string {
	const trimmed = pem.trim();
	if (!trimmed || trimmed.includes('\n')) return trimmed;
	return trimmed.replace(
		/-----BEGIN ([A-Z0-9 ]+)-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END \1-----/g,
		(_m, label: string, body: string) => {
			const lines = body.replace(/\s+/g, '').match(/.{1,64}/g) ?? [];
			return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
		},
	);
}

// ── gRPC client ──────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cachedServiceCtor: any;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getServiceConstructor(): any {
	if (cachedServiceCtor) return cachedServiceCtor;
	const root = protobuf.parse(VELOCIRAPTOR_PROTO, { keepCase: true }).root;
	const packageDef = protoLoader.fromJSON(root.toJSON(), {
		keepCase: true,
		longs: String,
		enums: String,
		defaults: true,
		oneofs: true,
	});
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	cachedServiceCtor = (grpc.loadPackageDefinition(packageDef) as any).proto.API;
	return cachedServiceCtor;
}

const VFS_CHUNK_SIZE = 4 * 1024 * 1024;

export class VelociraptorClient {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	private readonly client: any;

	/** Log lines emitted by the server for the most recent query. */
	lastLogs: string[] = [];

	constructor(config: VelociraptorConfig) {
		for (const [field, value] of Object.entries({
			'API address': config.apiConnectionString,
			'CA certificate': config.caCert,
			'client certificate': config.clientCert,
			'client private key': config.clientKey,
		})) {
			if (!value) throw new Error(`Velociraptor credential is missing the ${field}`);
		}

		let sslCreds: grpc.ChannelCredentials;
		try {
			sslCreds = grpc.credentials.createSsl(
				Buffer.from(config.caCert),
				Buffer.from(config.clientKey),
				Buffer.from(config.clientCert),
			);
		} catch (err) {
			throw new Error(`Failed to create TLS credentials: ${(err as Error).message}`);
		}

		const Service = getServiceConstructor();
		this.client = new Service(config.apiConnectionString, sslCreds, {
			'grpc.ssl_target_name_override': config.serverName,
			'grpc.default_authority': config.serverName,
			// mTLS straight to the Velociraptor API — never route through an HTTP(S)_PROXY from the env.
			'grpc.enable_http_proxy_resolution': 0,
			'grpc.max_receive_message_length': 64 * 1024 * 1024,
		});
	}

	close(): void {
		try {
			this.client.close();
		} catch {
			/* ignore */
		}
	}

	/** Run a VQL query and collect all rows. */
	query(vql: string, options: QueryOptions = {}): Promise<VQLRow[]> {
		const { env = {}, orgId = '', timeoutSeconds = 0, failOnError = true } = options;
		return new Promise((resolve, reject) => {
			const rows: VQLRow[] = [];
			const logs: string[] = [];
			const call = this.client.Query({
				Query: [{ VQL: vql, Name: 'n8n' }],
				env: Object.entries(env).map(([key, value]) => ({ key, value: String(value) })),
				max_wait: 1,
				max_row: 1000,
				timeout: timeoutSeconds > 0 ? timeoutSeconds : 0,
				org_id: orgId,
			});

			call.on('data', (response: { Response?: string; log?: string }) => {
				if (response.log) logs.push(response.log.trim());
				if (response.Response && response.Response.trim()) {
					let chunk: unknown;
					try {
						chunk = JSON.parse(response.Response);
					} catch (err) {
						call.cancel();
						reject(new Error(`Malformed JSON in VQL response: ${(err as Error).message}`));
						return;
					}
					if (Array.isArray(chunk)) rows.push(...(chunk as VQLRow[]));
				}
			});

			call.on('end', () => {
				this.lastLogs = logs;
				const errors = [
					...new Set(
						logs
							.filter((l) => /^ERROR:/.test(l) || /\[ERROR\]/.test(l))
							.map((l) => l.replace(/\s*Current Scope is .*$/s, '').trim()),
					),
				];
				if (failOnError && errors.length) {
					reject(new VelociraptorQueryError(`VQL error: ${errors.join('; ')}`, logs));
					return;
				}
				resolve(rows);
			});

			call.on('error', (err: grpc.ServiceError) => reject(describeGrpcError(err)));
		});
	}

	/** Read a whole file from the server file store (e.g. an upload from a flow) into memory. */
	async readFile(components: string[], orgId = ''): Promise<Buffer> {
		const chunks: Buffer[] = [];
		for await (const chunk of this.createReadStream(components, orgId)) chunks.push(chunk as Buffer);
		return Buffer.concat(chunks);
	}

	/**
	 * Stream a file from the server file store in 4 MB chunks. Used for large uploads
	 * (e.g. memory images) so they never have to be held in memory as a whole.
	 */
	createReadStream(components: string[], orgId = ''): Readable {
		let offset = 0;
		let done = false;
		const stream = new Readable({
			read: () => {
				if (done) return;
				this.getBuffer(components, offset, VFS_CHUNK_SIZE, orgId).then(
					(data) => {
						offset += data.length;
						if (data.length < VFS_CHUNK_SIZE) {
							done = true;
							if (data.length > 0) stream.push(data);
							stream.push(null);
						} else {
							stream.push(data);
						}
					},
					(err: Error) => stream.destroy(err),
				);
			},
		});
		return stream;
	}

	private getBuffer(components: string[], offset: number, length: number, orgId: string): Promise<Buffer> {
		return new Promise((resolve, reject) => {
			this.client.VFSGetBuffer(
				{
					// Must stay empty: the components already include clients/<id>/…; setting
					// client_id makes the server prepend it a second time.
					client_id: '',
					components,
					offset: String(offset),
					length,
					org_id: orgId,
					// Server defaults to padding=true when unset; we want the raw bytes.
					padding: false,
				},
				(err: grpc.ServiceError | null, response: { data?: Buffer | string }) => {
					if (err) return reject(describeGrpcError(err));
					const raw = response?.data;
					resolve(
						Buffer.isBuffer(raw)
							? raw
							: typeof raw === 'string' && raw.length > 0
								? Buffer.from(raw, 'base64')
								: Buffer.alloc(0),
					);
				},
			);
		});
	}
}

function describeGrpcError(err: grpc.ServiceError): Error {
	const hints: Partial<Record<grpc.status, string>> = {
		[grpc.status.UNAVAILABLE]:
			'Server unreachable — check the API address/port (default 8001), firewall, and that the TLS server name matches the server certificate.',
		[grpc.status.UNAUTHENTICATED]:
			'The server rejected the client certificate — regenerate the api_client.yaml for this server.',
		[grpc.status.PERMISSION_DENIED]:
			'The API user lacks permissions. Since Velociraptor 0.77.4 the administrator role no longer includes ANY_QUERY — ' +
			'grant the "api" role too, e.g. `velociraptor acl grant <name> --role administrator,api` (then restart the server), ' +
			'or in a server notebook: SELECT user_grant(user="<name>", roles=["administrator","api"]) FROM scope()',
		[grpc.status.DEADLINE_EXCEEDED]: 'The query timed out.',
	};
	const hint = hints[err.code as grpc.status];
	const message = err.details || err.message;
	return new Error(hint ? `${message} — ${hint}` : message);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Split a file-store path such as "fs:/clients/C.1/collections/F.1/uploads/auto/etc/hostname"
 * into the components VFSGetBuffer expects.
 */
export function vfsPathToComponents(vfsPath: string): string[] {
	return vfsPath
		.replace(/^fs:/, '')
		.split('/')
		.filter((s) => s.length > 0);
}
