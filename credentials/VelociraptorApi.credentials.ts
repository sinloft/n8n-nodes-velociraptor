import { ICredentialType, INodeProperties } from 'n8n-workflow';

export class VelociraptorApi implements ICredentialType {
  name = 'velociraptorApi';
  displayName = 'Velociraptor API';
  documentationUrl = 'https://docs.velociraptor.app/docs/server_automation/server_api/';
  properties: INodeProperties[] = [
    {
      displayName: 'Authentication',
      name: 'authType',
      type: 'options',
      options: [
        {
          name: 'YAML Content (paste apiclient.yaml)',
          value: 'yaml',
        },
        {
          name: 'Manual Configuration',
          value: 'manual',
        },
      ],
      default: 'yaml',
      description: 'How to provide the Velociraptor gRPC credentials',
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
      displayOptions: {
        show: {
          authType: ['yaml'],
        },
      },
      description:
        'Paste the full contents of your Velociraptor apiclient.yaml file (contains api_connection_string, ca_certificate, client_cert, client_private_key)',
    },
    // ── Manual fields ──────────────────────────────────────────────────────────
    {
      displayName: 'API Address',
      name: 'apiUrl',
      type: 'string',
      default: 'localhost:8001',
      displayOptions: {
        show: {
          authType: ['manual'],
        },
      },
      description: 'Velociraptor gRPC API address in host:port format',
    },
    {
      displayName: 'CA Certificate (PEM)',
      name: 'caCert',
      type: 'string',
      typeOptions: {
        rows: 8,
      },
      default: '',
      displayOptions: {
        show: {
          authType: ['manual'],
        },
      },
      description: 'PEM-encoded CA certificate (-----BEGIN CERTIFICATE-----)',
    },
    {
      displayName: 'Client Certificate (PEM)',
      name: 'clientCert',
      type: 'string',
      typeOptions: {
        rows: 8,
      },
      default: '',
      displayOptions: {
        show: {
          authType: ['manual'],
        },
      },
      description: 'PEM-encoded client certificate for mTLS authentication',
    },
    {
      displayName: 'Client Private Key (PEM)',
      name: 'clientKey',
      type: 'string',
      typeOptions: {
        rows: 8,
        password: true,
      },
      default: '',
      displayOptions: {
        show: {
          authType: ['manual'],
        },
      },
      description: 'PEM-encoded client private key (kept secret)',
    },
    // ── HTTP REST API credentials (for downloadFlowFile) ───────────────────────
    {
      displayName: 'HTTP API Username',
      name: 'httpApiUsername',
      type: 'string',
      default: '',
      description:
        'Velociraptor GUI username for HTTP REST API access (required for downloadFlowFile). ' +
        'Ensure this user has the administrator role in Velociraptor.',
    },
    {
      displayName: 'HTTP API Password',
      name: 'httpApiPassword',
      type: 'string',
      typeOptions: {
        password: true,
      },
      default: '',
      description: 'Velociraptor GUI password for HTTP REST API Basic auth (required for downloadFlowFile)',
    },
  ];
}
