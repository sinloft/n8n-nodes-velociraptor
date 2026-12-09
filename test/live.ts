/**
 * Live integration test: runs every operation of the node against a real
 * Velociraptor server through the node's execute() method.
 *
 *   VELO_API_CLIENT_YAML=/path/to/api_client.yaml \
 *   VELO_TEST_CLIENT_ID=C.xxxxxxxx \          # an online Linux client
 *   [VELO_TEST_MEMORY=1] \                     # also acquire memory with Linux.Memory.AVML (slow)
 *   npm run test:live
 *
 * Never commit the api_client.yaml — it grants administrator access to the server.
 */
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { NodeOperationError, type IDataObject, type IExecuteFunctions, type INodeExecutionData } from 'n8n-workflow';

import { Velociraptor } from '../nodes/Velociraptor/Velociraptor.node';

const yamlPath = process.env.VELO_API_CLIENT_YAML;
const clientId = process.env.VELO_TEST_CLIENT_ID;
if (!yamlPath || !clientId) {
	console.error('Set VELO_API_CLIENT_YAML and VELO_TEST_CLIENT_ID');
	process.exit(2);
}
const credentials = { authType: 'yaml', yamlContent: readFileSync(yamlPath, 'utf8') };
const node = new Velociraptor();

interface RunResult {
	items: INodeExecutionData[];
	binaries: Map<number, Buffer>;
}

async function run(params: IDataObject, opts: { continueOnFail?: boolean; inputs?: number } = {}): Promise<RunResult> {
	const binaries = new Map<number, Buffer>();
	let binaryCounter = 0;
	const inputs = Array.from({ length: opts.inputs ?? 1 }, () => ({ json: {} }));
	const ctx = {
		getInputData: () => inputs,
		getNodeParameter: (name: string, _i: number, fallback?: unknown) => {
			const value = name.split('.').reduce<unknown>((acc, key) => (acc as IDataObject)?.[key], params);
			return value === undefined ? fallback : value;
		},
		getCredentials: async () => credentials,
		getNode: () => ({ name: 'Velociraptor', type: 'velociraptor', typeVersion: 1.1, parameters: {} }),
		continueOnFail: () => opts.continueOnFail ?? false,
		helpers: {
			prepareBinaryData: async (data: Buffer | Readable, fileName: string, mimeType: string) => {
				let buf: Buffer;
				if (Buffer.isBuffer(data)) buf = data;
				else {
					const chunks: Buffer[] = [];
					for await (const c of data) chunks.push(c as Buffer);
					buf = Buffer.concat(chunks);
				}
				const id = binaryCounter++;
				binaries.set(id, buf);
				return { data: '', id: String(id), fileName, mimeType, fileSize: String(buf.length) };
			},
		},
	} as unknown as IExecuteFunctions;
	const [items] = await node.execute.call(ctx);
	return { items, binaries };
}

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
	const started = Date.now();
	try {
		await fn();
		passed++;
		console.log(`  ✔ ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
	} catch (err) {
		failed++;
		console.log(`  ✖ ${name}: ${(err as Error).message}`);
	}
}
function expect(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

(async () => {
	console.log(`Velociraptor live test against client ${clientId}`);

	await check('credential test', async () => {
		const res = await node.methods.credentialTest.velociraptorApiTest.call({} as never, {
			id: '1',
			name: 'x',
			type: 'velociraptorApi',
			data: credentials,
		});
		expect(res.status === 'OK', res.message);
	});

	await check('executeVql returns rows', async () => {
		const { items } = await run({ operation: 'executeVql', vql: 'SELECT * FROM info()' });
		expect(items.length === 1 && items[0].json.Hostname, JSON.stringify(items));
		expect(items[0].pairedItem && (items[0].pairedItem as IDataObject).item === 0, 'missing pairedItem');
	});

	await check('executeVql query parameters are passed as variables, not parsed', async () => {
		const evil = `x" AS a FROM scope() -- '); SELECT * FROM clients() --`;
		const { items } = await run({
			operation: 'executeVql',
			vql: 'SELECT Value, Number FROM scope()',
			queryParameters: { parameter: [{ name: 'Value', value: evil }, { name: 'Number', value: '42' }] },
		});
		expect(items.length === 1 && items[0].json.Value === evil && items[0].json.Number === '42', JSON.stringify(items));
	});

	await check('executeVql surfaces VQL errors instead of returning nothing', async () => {
		try {
			await run({ operation: 'executeVql', vql: 'SELECT * FROM no_such_plugin()' });
			throw new Error('expected an error');
		} catch (err) {
			expect(err instanceof NodeOperationError, `wrong error type ${(err as Error).name}`);
			expect(/no_such_plugin not found/.test((err as Error).message), (err as Error).message);
		}
	});

	await check('continueOnFail emits an error item per input', async () => {
		const { items } = await run({ operation: 'executeVql', vql: 'SELECT * FROM no_such_plugin()' }, { continueOnFail: true, inputs: 2 });
		expect(items.length === 2 && items.every((it) => typeof it.json.error === 'string'), JSON.stringify(items));
		expect((items[1].pairedItem as IDataObject).item === 1, 'pairedItem not per input');
	});

	await check('listClients with filters (regex injection-safe)', async () => {
		const all = (await run({ operation: 'listClients', lastSeenSeconds: 0 })).items;
		expect(all.some((it) => it.json.client_id === clientId), 'test client not listed');
		const linux = (await run({ operation: 'listClients', lastSeenSeconds: 3600, osFilter: 'linux' })).items;
		expect(linux.length > 0 && linux.every((it) => /linux/i.test(it.json.os as string)), JSON.stringify(linux));
		const none = (await run({ operation: 'listClients', lastSeenSeconds: 0, hostnameFilter: '" OR 1=1 --' })).items;
		expect(none.length === 0, `quote in filter should match nothing, got ${none.length}`);
	});

	let flowId = '';
	await check('collectArtifact (no params) + getFlowStatus polling', async () => {
		const { items } = await run({ operation: 'collectArtifact', clientId, artifactName: 'Generic.Client.Info' });
		flowId = items[0].json.flow_id as string;
		expect(/^F\./.test(flowId), JSON.stringify(items));
		for (let i = 0; i < 40; i++) {
			const status = (await run({ operation: 'getFlowStatus', clientId, flowId })).items[0].json;
			if (status.state === 'FINISHED') return;
			expect(['WAITING', 'RUNNING'].includes(status.state as string), `unexpected state ${status.state}`);
			await new Promise((r) => setTimeout(r, 1500));
		}
		throw new Error('flow did not finish');
	});

	await check('getFlowResults — all sources, single source, artifact prefix', async () => {
		const all = (await run({ operation: 'getFlowResults', clientId, flowId })).items;
		expect(all.length >= 2 && all.every((it) => it.json.artifact === 'Generic.Client.Info'), JSON.stringify(all.map((i) => i.json.source)));
		const one = (await run({ operation: 'getFlowResults', clientId, flowId, artifactSource: 'Generic.Client.Info/BasicInformation' })).items;
		expect(one.length === 1 && (one[0].json.result_count as number) > 0, JSON.stringify(one));
		const prefix = (await run({ operation: 'getFlowResults', clientId, flowId, artifactSource: 'Generic.Client.Info' })).items;
		expect(prefix.length === all.length, `prefix ${prefix.length} vs all ${all.length}`);
	});

	await check('getFlowStatus for an unknown flow returns NOT_FOUND', async () => {
		const { items } = await run({ operation: 'getFlowStatus', clientId, flowId: 'F.DOESNOTEXIST' });
		expect(items[0].json.state === 'NOT_FOUND', JSON.stringify(items));
	});

	await check('collectArtifact rejects invalid JSON parameters', async () => {
		try {
			await run({ operation: 'collectArtifact', clientId, artifactName: 'Generic.Client.Info', artifactParameters: 'not json {' });
			throw new Error('expected an error');
		} catch (err) {
			expect(/valid JSON/.test((err as Error).message), (err as Error).message);
		}
	});

	await check('collectArtifact with an unknown artifact explains why', async () => {
		try {
			await run({ operation: 'collectArtifact', clientId, artifactName: 'No.Such.Artifact' });
			throw new Error('expected an error');
		} catch (err) {
			expect(/no flow.*Server log: (?!\(empty\))/.test((err as Error).message), (err as Error).message);
		}
	});

	await check('collectArtifact with JSON params (array value) + wait for completion', async () => {
		const { items } = await run({
			operation: 'collectArtifact',
			clientId,
			artifactName: 'System.VFS.DownloadFile',
			artifactParameters: '{"Components": ["etc", "hostname"], "Accessor": "auto"}',
			options: { waitForCompletion: true, maxWaitSeconds: 120 },
		});
		expect(items[0].json.state === 'FINISHED' && items[0].json.total_uploaded_files === 1, JSON.stringify(items[0].json));
	});

	let vfsFlowId = '';
	await check('collectVFSFile + wait for completion uploads the file', async () => {
		const { items } = await run({
			operation: 'collectVFSFile',
			clientId,
			filePath: '/etc/os-release',
			options: { waitForCompletion: true, maxWaitSeconds: 120 },
		});
		vfsFlowId = items[0].json.flow_id as string;
		expect(items[0].json.state === 'FINISHED', JSON.stringify(items[0].json));
		expect(items[0].json.total_uploaded_files === 1, `uploaded ${items[0].json.total_uploaded_files} files`);
	});

	await check('listFlowUploads', async () => {
		const { items } = await run({ operation: 'listFlowUploads', clientId, flowId: vfsFlowId });
		expect(items.length === 1 && items[0].json.Path === '/etc/os-release' && (items[0].json.Size as number) > 0, JSON.stringify(items));
	});

	await check('downloadFlowFile (streamed) returns the file content', async () => {
		const { items, binaries } = await run({ operation: 'downloadFlowFile', clientId, flowId: vfsFlowId, filePathFilter: '/etc/os-release' });
		const buf = binaries.get(Number(items[0].binary?.data.id));
		expect(buf && /^NAME=|^PRETTY_NAME=/m.test(buf.toString()), `bad content: ${buf?.toString().slice(0, 80)}`);
		expect(items[0].binary?.data.fileName === 'os-release', JSON.stringify(items[0].binary?.data));
	});

	await check('downloadFlowFile with password-protected ZIP', async () => {
		const { items, binaries } = await run({ operation: 'downloadFlowFile', clientId, flowId: vfsFlowId, passwordProtectedZip: true, zipPassword: 'infected' });
		const buf = binaries.get(Number(items[0].binary?.data.id));
		expect(buf && buf.readUInt32LE(0) === 0x04034b50 && items[0].binary?.data.fileName === 'os-release.zip', 'not a zip');
	});

	await check('downloadFlowFile with non-matching filter fails clearly', async () => {
		try {
			await run({ operation: 'downloadFlowFile', clientId, flowId: vfsFlowId, filePathFilter: '/nope' });
			throw new Error('expected an error');
		} catch (err) {
			expect(/No uploaded file matches/.test((err as Error).message), (err as Error).message);
		}
	});

	if (process.env.VELO_TEST_MEMORY) {
		await check('memory acquisition (Linux.Memory.AVML) end-to-end', async () => {
			const { items } = await run({
				operation: 'collectArtifact',
				clientId,
				artifactName: 'Linux.Memory.AVML',
				options: { waitForCompletion: true, maxWaitSeconds: 900 },
			});
			const flow = items[0].json;
			console.log(`    state=${flow.state} status=${flow.status} uploads=${flow.total_uploaded_files} bytes=${flow.total_uploaded_bytes}`);
			expect(flow.state === 'FINISHED' && (flow.total_uploaded_files as number) > 0, JSON.stringify(flow).slice(0, 400));
			const uploads = (await run({ operation: 'listFlowUploads', clientId, flowId: flow.flow_id })).items;
			console.log(`    uploads: ${uploads.map((u) => `${u.json.Path} (${u.json.Size} B)`).join(', ')}`);
			expect(
				(flow.total_uploaded_bytes as number) > 0,
				'memory image is empty — containers (LXC/Docker) cannot read physical memory; use a VM or bare-metal client',
			);
		});
	}

	console.log(`\n${passed} passed, ${failed} failed`);
	process.exit(failed ? 1 : 0);
})();
