// Uses the non-cloud config: Velociraptor's API is gRPC with mTLS, which needs
// runtime dependencies (@grpc/grpc-js, protobufjs, js-yaml). Such packages can be
// installed on self-hosted n8n but are not eligible for n8n Cloud verification.
import { configWithoutCloudSupport } from '@n8n/node-cli/eslint';

export default [
	// Tests are not shipped; community-node rules (no console, no child_process) don't apply.
	{ ignores: ['test/**'] },
	...configWithoutCloudSupport,
	{
		files: ['package.json'],
		rules: { '@n8n/community-nodes/no-runtime-dependencies': 'off' },
	},
];
