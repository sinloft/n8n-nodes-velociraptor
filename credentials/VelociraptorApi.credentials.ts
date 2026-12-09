import type { ICredentialType, INodeProperties } from 'n8n-workflow';

export class VelociraptorApi implements ICredentialType {
	name = 'velociraptorApi';

	displayName = 'Velociraptor API';

	icon = {
		light: 'file:../nodes/Velociraptor/velociraptor.svg',
		dark: 'file:../nodes/Velociraptor/velociraptor.dark.svg',
	} as const;

	documentationUrl = 'https://docs.velociraptor.app/docs/server_automation/server_api/';

	properties: INodeProperties[] = [
		{
			displayName:
				'Create an API client on the server with <code>velociraptor --config server.config.yaml config api_client --name n8n --role administrator,api api_client.yaml</code>. Since Velociraptor 0.77.4 the <code>api</code> role is required to run queries.',
			name: 'notice',
			type: 'notice',
			default: '',
		},
		{
			displayName: 'Authentication',
			name: 'authType',
			type: 'options',
			options: [
				{
					name: 'YAML Content (Paste api_client.yaml)',
					value: 'yaml',
				},
				{
					name: 'Manual Configuration',
					value: 'manual',
				},
			],
			default: 'yaml',
			description: 'How to provide the Velociraptor gRPC API credentials',
		},
		// ── YAML content (paste) ───────────────────────────────────────────────────
		{
			displayName: 'API Client YAML',
			name: 'yamlContent',
			type: 'string',
			typeOptions: {
				rows: 12,
			},
			default: '',
			required: true,
			displayOptions: {
				show: {
					authType: ['yaml'],
				},
			},
			description:
				'Full contents of the api_client.yaml file (api_connection_string, ca_certificate, client_cert, client_private_key)',
		},
		// ── Manual fields ──────────────────────────────────────────────────────────
		{
			displayName: 'API Address',
			name: 'apiUrl',
			type: 'string',
			default: 'localhost:8001',
			required: true,
			displayOptions: {
				show: {
					authType: ['manual'],
				},
			},
			description: 'Velociraptor gRPC API address in host:port format',
		},
		// Certificates are public material, not secrets — masking would also strip their line breaks.
		// eslint-disable-next-line @n8n/community-nodes/credential-password-field
		{
			displayName: 'CA Certificate (PEM)',
			name: 'caCert',
			type: 'string',
			typeOptions: {
				rows: 8,
			},
			default: '',
			required: true,
			displayOptions: {
				show: {
					authType: ['manual'],
				},
			},
			description: 'PEM-encoded CA certificate (ca_certificate in api_client.yaml)',
		},
		// eslint-disable-next-line @n8n/community-nodes/credential-password-field
		{
			displayName: 'Client Certificate (PEM)',
			name: 'clientCert',
			type: 'string',
			typeOptions: {
				rows: 8,
			},
			default: '',
			required: true,
			displayOptions: {
				show: {
					authType: ['manual'],
				},
			},
			description: 'PEM-encoded client certificate (client_cert in api_client.yaml)',
		},
		// eslint-disable-next-line @n8n/community-nodes/credential-unnecessary-password
		{
			displayName: 'Client Private Key (PEM)',
			name: 'clientKey',
			type: 'string',
			typeOptions: {
				rows: 8,
				password: true,
			},
			default: '',
			required: true,
			displayOptions: {
				show: {
					authType: ['manual'],
				},
			},
			description: 'PEM-encoded client private key (client_private_key in api_client.yaml)',
		},
		{
			displayName: 'TLS Server Name',
			name: 'serverName',
			type: 'string',
			default: 'VelociraptorServer',
			description:
				'Name on the server certificate. Velociraptor issues it for "VelociraptorServer"; only change this if your deployment uses a custom certificate.',
		},
	];
}
