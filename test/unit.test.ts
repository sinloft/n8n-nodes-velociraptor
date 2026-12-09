import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { clientPathToComponents, normaliseArtifactParams } from '../nodes/Velociraptor/Velociraptor.node';
import { loadConfig, normalisePem, vfsPathToComponents } from '../nodes/Velociraptor/transport';
import { buildEncryptedZip, crc32 } from '../nodes/Velociraptor/zip';

const PEM = `-----BEGIN CERTIFICATE-----
${'A'.repeat(64)}
${'B'.repeat(64)}
CCCC==
-----END CERTIFICATE-----`;

test('clientPathToComponents handles Linux and Windows paths', () => {
	assert.deepEqual(clientPathToComponents('/etc/hostname'), ['etc', 'hostname']);
	assert.deepEqual(clientPathToComponents('C:\\Windows\\System32\\drivers\\etc\\hosts'), [
		'C:',
		'Windows',
		'System32',
		'drivers',
		'etc',
		'hosts',
	]);
	assert.deepEqual(clientPathToComponents('//double//slash/'), ['double', 'slash']);
	assert.deepEqual(clientPathToComponents(''), []);
});

test('vfsPathToComponents strips the fs: prefix', () => {
	assert.deepEqual(vfsPathToComponents('fs:/clients/C.1/collections/F.1/uploads/auto/etc/hostname'), [
		'clients',
		'C.1',
		'collections',
		'F.1',
		'uploads',
		'auto',
		'etc',
		'hostname',
	]);
});

test('normaliseArtifactParams serialises non-string values', () => {
	assert.deepEqual(normaliseArtifactParams({ Components: ['etc', 'hostname'], Limit: 5, Flag: true, Path: '/x', N: null }), {
		Components: '["etc","hostname"]',
		Limit: '5',
		Flag: 'true',
		Path: '/x',
	});
});

test('normalisePem leaves well-formed PEM alone and repairs flattened PEM', () => {
	assert.equal(normalisePem(PEM), PEM);
	const flattened = PEM.replace(/\n/g, ' ');
	assert.equal(normalisePem(flattened), `-----BEGIN CERTIFICATE-----\n${'A'.repeat(64)}\n${'B'.repeat(64)}\nCCCC==\n-----END CERTIFICATE-----`);
	const rsa = '-----BEGIN RSA PRIVATE KEY----- ' + 'k'.repeat(70) + ' -----END RSA PRIVATE KEY-----';
	assert.equal(normalisePem(rsa), `-----BEGIN RSA PRIVATE KEY-----\n${'k'.repeat(64)}\n${'k'.repeat(6)}\n-----END RSA PRIVATE KEY-----`);
});

test('loadConfig reads api_client.yaml', () => {
	const yamlContent = [
		'ca_certificate: |',
		...PEM.split('\n').map((l) => `  ${l}`),
		'client_cert: |',
		...PEM.split('\n').map((l) => `  ${l}`),
		'client_private_key: |',
		...PEM.split('\n').map((l) => `  ${l}`),
		'api_connection_string: 10.0.0.1:8001',
		'name: n8n',
	].join('\n');
	const cfg = loadConfig({ authType: 'yaml', yamlContent });
	assert.equal(cfg.apiConnectionString, '10.0.0.1:8001');
	assert.equal(cfg.caCert.trim(), PEM);
	assert.equal(cfg.serverName, 'VelociraptorServer');
	assert.throws(() => loadConfig({ authType: 'yaml', yamlContent: 'foo: bar' }), /api_connection_string/);
	assert.throws(() => loadConfig({ authType: 'yaml', yamlContent: '' }), /required/);
});

test('loadConfig manual mode and server name override', () => {
	const cfg = loadConfig({
		authType: 'manual',
		apiUrl: ' host:8001 ',
		caCert: PEM,
		clientCert: PEM,
		clientKey: PEM.replace(/\n/g, ''),
		serverName: 'custom.example',
	});
	assert.equal(cfg.apiConnectionString, 'host:8001');
	assert.equal(cfg.serverName, 'custom.example');
	assert.ok(cfg.clientKey.includes('\n'));
});

test('crc32 matches the reference value', () => {
	assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('buildEncryptedZip produces an archive that independent tools can decrypt', (t) => {
	const python = spawnSync('python3', ['--version']);
	if (python.status !== 0) {
		t.skip('python3 not available');
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), 'velo-zip-'));
	try {
		const payload = Buffer.concat([Buffer.from('MZ\x90\x00 malware sample\n'), Buffer.alloc(100_000, 7)]);
		const zipPath = join(dir, 'sample.zip');
		writeFileSync(zipPath, buildEncryptedZip('sämple.exe', payload, 'infected'));
		const script = `
import sys, zipfile, hashlib
z = zipfile.ZipFile(sys.argv[1])
info = z.infolist()[0]
print(info.filename)
try:
    z.read(info, pwd=b'wrong')
    print('WRONG-PASSWORD-ACCEPTED')
except RuntimeError:
    pass
print(hashlib.sha256(z.read(info, pwd=b'infected')).hexdigest())
`;
		const res = spawnSync('python3', ['-I', '-c', script, zipPath], { encoding: 'utf8' });
		assert.equal(res.status, 0, res.stderr);
		const [name, digest] = res.stdout.trim().split('\n');
		assert.equal(name, 'sämple.exe');
		const { createHash } = require('node:crypto') as typeof import('node:crypto');
		assert.equal(digest, createHash('sha256').update(payload).digest('hex'));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
