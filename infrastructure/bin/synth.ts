import * as cdk from 'aws-cdk-lib';
import * as fs from 'fs';
import * as path from 'path';
import { BootstrapStack } from '../lib/bootstrap-stack';
import { CertificateStack } from '../lib/certificate-stack';
import { CognitoAuthStack } from '../lib/cognito-auth-stack';
import { CognitoEdgeStack } from '../lib/cognito-edge-stack';
import { CommentStack } from '../lib/comment-stack';
import { ChatStack } from '../lib/chat-stack';
import { FullStackOac } from '../lib/full-stack-oac';
import { FullStackOai } from '../lib/full-stack-oai';
import { PasswordAuthStack } from '../lib/password-auth-stack';
import { compactLambdaSource } from '../lib/inline-code';

const app = new cdk.App();

// Pinned to us-east-1: owns the Lambda@Edge code assets bucket.
new BootstrapStack(app, 'CpnBootstrapStack', {
	env: { region: 'us-east-1' },
});

new CertificateStack(app, 'CpnCertificateStack', {
	env: { region: 'us-east-1' },
});

// Pinned to us-east-1: the pool lives next to the edge fn that validates its tokens.
new CognitoAuthStack(app, 'CpnCognitoAuthStack', {
	env: { region: 'us-east-1' },
});

// Pinned to us-east-1: this stack owns the Cognito viewer-request Lambda@Edge function.
new CognitoEdgeStack(app, 'CpnCognitoEdgeStack', {
	env: { region: 'us-east-1' },
});

// Pinned to us-east-1: this stack owns a viewer-request Lambda@Edge function.
new PasswordAuthStack(app, 'CpnPasswordAuthStack', {
	env: { region: 'us-east-1' },
});

new FullStackOac(app, 'CpnFullStackOac');
new FullStackOai(app, 'CpnFullStackOai');

new CommentStack(app, 'CpnCommentStack');

new ChatStack(app, 'CpnChatStack');

const assembly = app.synth();

/** The parts of a synthesized CloudFormation template this script rewrites. */
interface CfnTemplate {
	Resources?: Record<string, { Metadata?: Record<string, unknown> }>;
	Parameters?: Record<string, unknown>;
	Rules?: Record<string, unknown>;
	Conditions?: Record<string, unknown>;
}

function stripCdkMetadata(template: CfnTemplate): CfnTemplate {
	// Remove CDKMetadata resource
	if (template.Resources) {
		delete template.Resources.CDKMetadata;
	}

	// Remove BootstrapVersion parameter
	if (template.Parameters?.BootstrapVersion) {
		delete template.Parameters.BootstrapVersion;
		if (Object.keys(template.Parameters).length === 0) {
			delete template.Parameters;
		}
	}

	// Remove CheckBootstrapVersion rule
	if (template.Rules?.CheckBootstrapVersion) {
		delete template.Rules.CheckBootstrapVersion;
		if (Object.keys(template.Rules).length === 0) {
			delete template.Rules;
		}
	}

	// Remove CDK path metadata from all resources
	if (template.Resources) {
		for (const resource of Object.values(template.Resources)) {
			if (resource.Metadata) {
				delete resource.Metadata['aws:cdk:path'];
				if (Object.keys(resource.Metadata).length === 0) {
					delete resource.Metadata;
				}
			}
		}
	}

	// Remove Conditions that reference BootstrapVersion
	if (template.Conditions) {
		for (const [key, value] of Object.entries(template.Conditions)) {
			const condStr = JSON.stringify(value);
			if (condStr.includes('BootstrapVersion')) {
				delete template.Conditions[key];
			}
		}
		if (Object.keys(template.Conditions).length === 0) {
			delete template.Conditions;
		}
	}

	return template;
}

function getTemplate(stackName: string): string {
	const stackArtifact = assembly.getStackByName(stackName);
	const templatePath = path.join(assembly.directory, stackArtifact.templateFile);
	const template = JSON.parse(fs.readFileSync(templatePath, 'utf-8')) as CfnTemplate;
	const cleaned = stripCdkMetadata(template);
	return JSON.stringify(cleaned);
}

const bootstrapTemplate = getTemplate('CpnBootstrapStack');
const certTemplate = getTemplate('CpnCertificateStack');
const cognitoTemplate = getTemplate('CpnCognitoAuthStack');
const cognitoEdgeTemplate = getTemplate('CpnCognitoEdgeStack');
const passwordTemplate = getTemplate('CpnPasswordAuthStack');
const oacTemplate = getTemplate('CpnFullStackOac');
const oaiTemplate = getTemplate('CpnFullStackOai');
const commentTemplate = getTemplate('CpnCommentStack');
const chatTemplate = getTemplate('CpnChatStack');

// The password edge fn is packaged as an S3 asset, not inline. The plugin bakes
// a `const CFG = {...}` line in front of this compacted body and zips the
// result, so ship the verbatim (comment-stripped) body as a constant. Uses the
// same compaction as the old inline path, so behavior is byte-for-byte identical
// once CFG is prepended.
const passwordEdgeBody = compactLambdaSource('password-edge.js');

// The chat handler is likewise an S3 asset (it exceeds the 4 KB inline cap and
// needs streaming). The plugin bakes a `const CFG = {...}` line in front of this
// compacted body and zips the result, mirroring the password edge fn.
const chatHandlerBody = compactLambdaSource('chat-handler.js');

// The Cognito edge fn is an S3 asset too (no inline cap). The plugin bakes
// `const CFG = { domain, clientId, region, userPoolId };` ahead of this body, which
// is the shared JWT verifier followed by the handler (the verifier reads the
// JWKS_URI/TOKEN_ISS/TOKEN_AUD constants the handler derives from CFG; function
// declarations hoist, so the order within the bundle is safe).
const authEdgeBody = [compactLambdaSource('lib-jwt-verify.js'), compactLambdaSource('auth-edge.js')].join('\n');

// Pre-token-generation trigger (regional, env-var config, S3 asset).
const preTokenGroupsBody = compactLambdaSource('pre-token-groups.js');

// OAuth sign-in start + callback (regional, env-var config, S3 asset: it
// outgrew the 4 KB inline cap when it gained PKCE). Zipped verbatim.
const authCallbackBody = compactLambdaSource('auth-callback.js');

const outputPath = path.resolve(__dirname, '../../src/infrastructure/templates.ts');

const output = `// Auto-generated by infrastructure/bin/synth.ts — do not edit manually.
// Regenerate with: npm run synth

export const BOOTSTRAP_TEMPLATE = ${JSON.stringify(bootstrapTemplate)};

export const CERTIFICATE_TEMPLATE = ${JSON.stringify(certTemplate)};

export const COGNITO_AUTH_TEMPLATE = ${JSON.stringify(cognitoTemplate)};

export const COGNITO_EDGE_TEMPLATE = ${JSON.stringify(cognitoEdgeTemplate)};

export const AUTH_EDGE_BODY = ${JSON.stringify(authEdgeBody)};

export const PRE_TOKEN_GROUPS_BODY = ${JSON.stringify(preTokenGroupsBody)};

export const AUTH_CALLBACK_BODY = ${JSON.stringify(authCallbackBody)};

export const PASSWORD_AUTH_TEMPLATE = ${JSON.stringify(passwordTemplate)};

export const PASSWORD_EDGE_BODY = ${JSON.stringify(passwordEdgeBody)};

export const FULL_STACK_OAC_TEMPLATE = ${JSON.stringify(oacTemplate)};

export const FULL_STACK_OAI_TEMPLATE = ${JSON.stringify(oaiTemplate)};

export const COMMENT_STACK_TEMPLATE = ${JSON.stringify(commentTemplate)};

export const CHAT_STACK_TEMPLATE = ${JSON.stringify(chatTemplate)};

export const CHAT_HANDLER_BODY = ${JSON.stringify(chatHandlerBody)};
`;

fs.writeFileSync(outputPath, output, 'utf-8');
process.stdout.write(`Templates written to ${outputPath}` + '\n');
process.stdout.write(`  Bootstrap template: ${(bootstrapTemplate.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Certificate template: ${(certTemplate.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Cognito auth template: ${(cognitoTemplate.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Cognito edge template: ${(cognitoEdgeTemplate.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Auth edge body: ${(authEdgeBody.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Pre-token groups body: ${(preTokenGroupsBody.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Auth callback body: ${(authCallbackBody.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Password auth template: ${(passwordTemplate.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Password edge body: ${(passwordEdgeBody.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Full stack (OAC): ${(oacTemplate.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Full stack (OAI): ${(oaiTemplate.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Comment stack: ${(commentTemplate.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Chat stack: ${(chatTemplate.length / 1024).toFixed(1)} KB` + '\n');
process.stdout.write(`  Chat handler body: ${(chatHandlerBody.length / 1024).toFixed(1)} KB` + '\n');
