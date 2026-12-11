import type { Capability, CloudFormationClient, Stack, UpdateStackCommandInput } from '@aws-sdk/client-cloudformation';
import type { ACMClient, KeyAlgorithm } from '@aws-sdk/client-acm';
import type { Route53Client } from '@aws-sdk/client-route-53';
import type { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import type { AwsCredentialIdentityProvider } from '@smithy/types';
import type { OrphanedEdgeResource, PublishingProfile } from '../types';
import type CommonplaceNotesPlugin from '../main';
import { buildProfileCredentialProvider } from '../utils/awsCredentialChain';
import { awsSdk } from '../utils/awsModules';
import {
	BOOTSTRAP_TEMPLATE,
	CERTIFICATE_TEMPLATE,
	COGNITO_AUTH_TEMPLATE,
	COGNITO_EDGE_TEMPLATE,
	AUTH_EDGE_BODY,
	AUTH_CALLBACK_BODY,
	PRE_TOKEN_GROUPS_BODY,
	COMMENT_STACK_TEMPLATE,
	CHAT_STACK_TEMPLATE,
	CHAT_HANDLER_BODY,
	FULL_STACK_OAC_TEMPLATE,
	FULL_STACK_OAI_TEMPLATE,
	PASSWORD_AUTH_TEMPLATE,
	PASSWORD_EDGE_BODY,
} from './templates';
import { buildLambdaZip, sha256HexBytes, sha256Base64Bytes } from './lambdaZip';
import type {
	CertificateMatch,
	CognitoAuthOutputs,
	CommentStackOutputs,
	ChatStackOutputs,
	DeploymentConfig,
	DiscoveredStack,
	DnsValidationRecord,
	HostedZoneInfo,
	StackEvent,
	StackOutputs,
	StackRole,
} from './types';
import { certCoversDomain } from './certMatch';
import {
	buildCognitoAuthParameters,
	buildCognitoAuthUpdateParameters,
	currentTemplateUpdateParameters,
	effectiveSessionHours,
	isValidSessionHours,
	MAX_SESSION_HOURS,
	MIN_SESSION_HOURS,
} from './cognitoParams';
import { DEFAULT_MIN_TLS, NEW_SITE_MIN_TLS, hostOf, isViewerTlsPolicy, reconcileLiveDomain, type LiveDomainConfig } from './domainDrift';
import {
	DEFAULT_NONCURRENT_VERSION_DAYS,
	deployedNoncurrentDays,
	isValidNoncurrentDays,
	MAX_NONCURRENT_VERSION_DAYS,
	MIN_NONCURRENT_VERSION_DAYS,
} from './bucketLifecycle';
import { Logger, errorMessage, errorCode } from '../utils/logging';
import {
	deriveSessionKey,
	getOrCreateMasterSecret,
	isPasswordGateVerifier,
	passwordEdgeCfgLine,
	type PasswordGateVerifier,
} from '../utils/passwordGate';

const POLL_INTERVAL_MS = 5000;

/** CloudFront-compatible ACM key algorithms. ListCertificates defaults to RSA
 * only, so ECDSA certs must be requested explicitly via Includes.keyTypes. */
const CLOUDFRONT_KEY_TYPES: KeyAlgorithm[] = ['RSA_2048', 'EC_prime256v1', 'EC_secp384r1'];

/** Light projection of an ACM ListCertificates summary (SANs may be truncated). */
interface CertSummaryLite {
	arn: string;
	domainName: string;
	sans: string[];
	hasAdditionalSans: boolean;
	notAfter?: number;
	inUse: boolean;
}

const TERMINAL_STATUSES = new Set([
	'CREATE_COMPLETE',
	'CREATE_FAILED',
	'ROLLBACK_COMPLETE',
	'ROLLBACK_FAILED',
	'DELETE_COMPLETE',
	'DELETE_FAILED',
	'UPDATE_COMPLETE',
	'UPDATE_ROLLBACK_COMPLETE',
	'UPDATE_ROLLBACK_FAILED',
]);

/**
 * Stack statuses representing a live, importable stack (a *_COMPLETE resting
 * state whose resources exist). UPDATE_ROLLBACK_COMPLETE is included — a failed
 * update that rolled back leaves the prior working resources intact.
 */
const IMPORTABLE_STATUSES = new Set([
	'CREATE_COMPLETE',
	'UPDATE_COMPLETE',
	'UPDATE_ROLLBACK_COMPLETE',
	'IMPORT_COMPLETE',
]);

/** Flatten an SDK Outputs array into an OutputKey → OutputValue record. */
export function outputsToRecord(outputs?: Array<{ OutputKey?: string; OutputValue?: string }>): Record<string, string> {
	const record: Record<string, string> = {};
	for (const o of outputs || []) {
		if (o.OutputKey) record[o.OutputKey] = o.OutputValue || '';
	}
	return record;
}

/** Flatten an SDK Parameters array into a ParameterKey → ParameterValue record. */
export function parametersToRecord(parameters?: Array<{ ParameterKey?: string; ParameterValue?: string }>): Record<string, string> {
	const record: Record<string, string> = {};
	for (const p of parameters || []) {
		if (p.ParameterKey) record[p.ParameterKey] = p.ParameterValue || '';
	}
	return record;
}

/** Map a site (full) stack's outputs into StackOutputs. Shared by getStackOutputs and the import path. */
export function mapSiteOutputs(o: Record<string, string>): StackOutputs {
	return {
		bucketName: o['BucketName'] || '',
		distributionDomainName: o['DistributionDomainName'] || '',
		distributionId: o['DistributionID'] || '',
		siteUrl: o['SiteUrl'] || '',
		originAccessIdentityId: o['OriginAccessIdentityId'] || undefined,
	};
}

/** The pool outputs the Cognito edge fn bakes into its CFG. */
type CognitoEdgePool = Pick<CognitoAuthOutputs, 'hostedUiDomain' | 'userPoolClientId' | 'userPoolId'>
	& Partial<Pick<CognitoAuthOutputs, 'loginPath'>>;

/** Map a Cognito auth stack's outputs into CognitoAuthOutputs. */
export function mapCognitoOutputs(o: Record<string, string>): CognitoAuthOutputs {
	return {
		edgeFunctionVersionArn: o['EdgeFunctionVersionArn'] || '',
		userPoolId: o['UserPoolId'] || '',
		userPoolClientId: o['UserPoolClientId'] || '',
		hostedUiDomain: o['HostedUiDomain'] || '',
		jwksUri: o['JwksUri'] || '',
		issuer: o['Issuer'] || '',
		callbackApiDomain: o['CallbackApiDomain'] || '',
		accessGroupsBucket: o['AccessGroupsBucket'] || '',
		accessGroupsKey: o['AccessGroupsKey'] || '',
		loginPath: o['LoginPath'] || '',
	};
}

/**
 * Map any S3-asset edge stack's outputs (password or Cognito): the version ARN,
 * and for the Cognito edge stack whether it runs in public-reads mode.
 */
export function mapEdgeOutputs(o: Record<string, string>): { edgeFunctionVersionArn: string; publicReads: boolean } {
	return { edgeFunctionVersionArn: o['EdgeFunctionVersionArn'] || '', publicReads: o['PublicReads'] === 'true' };
}

/** Map a password auth stack's outputs (just the edge fn version ARN). */
export function mapPasswordOutputs(o: Record<string, string>): { edgeFunctionVersionArn: string } {
	return { edgeFunctionVersionArn: o['EdgeFunctionVersionArn'] || '' };
}

/** Map the bootstrap stack's outputs (the Lambda@Edge code assets bucket name). */
export function mapBootstrapOutputs(o: Record<string, string>): { assetsBucketName: string } {
	return { assetsBucketName: o['AssetsBucketNameOutput'] || '' };
}

/** Map a comment stack's outputs into CommentStackOutputs. */
export function mapCommentOutputs(o: Record<string, string>): CommentStackOutputs {
	return {
		bucketName: o['CommentBucketName'] || '',
		bucketDomainName: o['CommentBucketDomainName'] || '',
		apiDomain: o['CommentApiDomain'] || '',
		tableName: o['CommentTableName'] || '',
	};
}

/** Map a chat stack's outputs into ChatStackOutputs. */
export function mapChatOutputs(o: Record<string, string>): ChatStackOutputs {
	return {
		functionUrlDomainName: o['ChatFunctionUrlDomainName'] || '',
		knowledgeBaseId: o['KnowledgeBaseId'] || '',
		dataSourceId: o['DataSourceId'] || '',
	};
}

/**
 * Detect a stack's role from its Output-key signatures, most-specific first,
 * falling back to the cpn-<role>- name prefix. Output keys are authoritative:
 * the full stack takes CertificateArn as a *parameter* but never emits it as an
 * output, and both auth stacks emit EdgeFunctionVersionArn (so cognito must be
 * caught by its UserPoolId output before the bare-edge-ARN password case).
 */
export function detectStackRole(stackName: string, outputs: Record<string, string>): StackRole {
	if ('CommentBucketName' in outputs || 'CommentTableName' in outputs) return 'comment';
	if ('KnowledgeBaseId' in outputs) return 'chat';
	if (outputs['EdgeGateKind'] === 'cognito') return 'authedge';
	if ('UserPoolId' in outputs) return 'cognito';
	if ('BucketName' in outputs && 'DistributionID' in outputs) return 'full';
	if ('EdgeFunctionVersionArn' in outputs) return 'password';
	if ('CertificateArn' in outputs) return 'cert';

	// Fallback: infer from the naming convention when outputs are absent/ambiguous.
	if (stackName.startsWith('cpn-cert-')) return 'cert';
	if (stackName.startsWith('cpn-authedge-')) return 'authedge';
	if (stackName.startsWith('cpn-cognito-')) return 'cognito';
	if (stackName.startsWith('cpn-password-')) return 'password';
	if (stackName.startsWith('cpn-comment-')) return 'comment';
	if (stackName.startsWith('cpn-chat-')) return 'chat';
	if (stackName.startsWith('cpn-')) return 'full';
	return 'unknown';
}

/**
 * Parse the variant suffix from a stack name for a given role and confirm it
 * reconstructs the exact name via the getStackName convention. Returns undefined
 * for non-conventional names (the role is still trusted from outputs, but no
 * variant can be inferred). `unknown` has no naming convention → always undefined.
 */
export function deriveVariantSuffix(stackName: string, role: StackRole): string | undefined {
	if (role === 'unknown') return undefined;
	const prefix = role === 'full' ? 'cpn-' : `cpn-${role}-`;
	if (!stackName.startsWith(prefix)) return undefined;
	const suffix = stackName.slice(prefix.length);
	// The 'full' prefix (cpn-) is a prefix of every other role's name, so guard
	// against e.g. 'cpn-cert-default' being read as a full stack with suffix
	// 'cert-default'. A valid full suffix never begins with a known role segment.
	if (role === 'full' && /^(cert|cognito|authedge|password|comment|chat)-/.test(suffix)) return undefined;
	return suffix || 'default';
}

export class CloudFormationManager {
	private plugin: CommonplaceNotesPlugin;
	private cfClients: Map<string, CloudFormationClient> = new Map();
	private acmClients: Map<string, ACMClient> = new Map();
	private route53Clients: Map<string, Route53Client> = new Map();
	private cloudFrontClients: Map<string, CloudFrontClient> = new Map();

	constructor(plugin: CommonplaceNotesPlugin) {
		this.plugin = plugin;
	}

	/**
	 * Stack statuses a fresh CreateStack cannot overwrite — a leftover from a prior
	 * failed create/rollback or an unfinished delete. CloudFormation rejects
	 * CreateStack against these with AlreadyExistsException, so a redeploy after a
	 * partial teardown must delete them first.
	 */
	private static readonly UNUSABLE_LEFTOVER_STATUSES = new Set([
		'ROLLBACK_COMPLETE',
		'ROLLBACK_FAILED',
		'CREATE_FAILED',
		'DELETE_FAILED',
		'REVIEW_IN_PROGRESS',
	]);

	/**
	 * Before a CreateStack, clear a same-named leftover stack that would otherwise
	 * collide. Only stacks in an unusable leftover state (see
	 * UNUSABLE_LEFTOVER_STATUSES) are force-deleted; a healthy live stack
	 * (CREATE_COMPLETE/UPDATE_COMPLETE) is left untouched so CreateStack still
	 * surfaces AlreadyExistsException rather than silently clobbering a real
	 * deployment.
	 */
	private async recoverFailedStackBeforeCreate(client: CloudFormationClient, stackName: string): Promise<void> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		let status: string | undefined;
		try {
			const response = await client.send(new DescribeStacksCommand({ StackName: stackName }));
			status = response.Stacks?.[0]?.StackStatus;
		} catch (err: unknown) {
			if (/does not exist/i.test(errorMessage(err))) return; // No leftover — normal create.
			throw err;
		}

		if (status === 'DELETE_COMPLETE') return; // Name is free.
		if (status && CloudFormationManager.UNUSABLE_LEFTOVER_STATUSES.has(status)) {
			await this.forceDeleteStackByClient(client, stackName);
		}
	}

	/** True for the CloudFormation "nothing changed" error UpdateStack raises when
	 *  the resolved template+params are byte-identical to the live stack. This is a
	 *  success for an idempotent re-run, not a failure. */
	private isNoUpdatesError(err: unknown): boolean {
		return /No updates are to be performed/i.test(errorMessage(err));
	}

	/** The parameter keys the live stack was actually deployed with (empty set if
	 *  the stack doesn't exist). Used to decide UsePreviousValue vs an explicit
	 *  default for a param the current template introduces but the live stack lacks. */
	private async getDeployedParameterKeys(client: CloudFormationClient, stackName: string): Promise<Set<string>> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		try {
			const resp = await client.send(new DescribeStacksCommand({ StackName: stackName }));
			const params = resp.Stacks?.[0]?.Parameters || [];
			return new Set(params.map((p) => p.ParameterKey!).filter(Boolean));
		} catch (err: unknown) {
			if (/does not exist/i.test(errorMessage(err))) return new Set();
			throw err;
		}
	}

	/** Send an UpdateStack, swallowing the "No updates are to be performed" no-op
	 *  so an idempotent re-run (same template + params) is treated as success. */
	private async sendUpdateToleratingNoop(client: CloudFormationClient, input: UpdateStackCommandInput): Promise<void> {
		const { UpdateStackCommand } = await awsSdk.cloudFormation();
		try {
			await client.send(new UpdateStackCommand(input));
		} catch (err) {
			if (this.isNoUpdatesError(err)) return;
			throw err;
		}
	}

	/** True for a *_COMPLETE resting state that resources exist in (create OR
	 *  update). A create-or-update caller treats either as a live stack. */
	private isLiveStackStatus(status: string | undefined): boolean {
		return status === 'CREATE_COMPLETE'
			|| status === 'UPDATE_COMPLETE'
			|| status === 'UPDATE_ROLLBACK_COMPLETE'
			|| status === 'IMPORT_COMPLETE';
	}

	/**
	 * Create the stack if it doesn't exist (or its leftover is unusable), else
	 * UpdateStack in place — the single idempotent entry point every deploy*Stack
	 * routes through, so re-running the wizard on an already-deployed profile
	 * (e.g. to add chat/comments to a live cpn-<variant> site) updates rather than
	 * throwing AlreadyExistsException.
	 *
	 * create-params and update-params differ deliberately: an update must inherit
	 * values the current config can't supply (UsePreviousValue) — e.g. the full
	 * stack's comment/chat/callback origin domains (blanking them would prune those
	 * routes) or the never-persisted Cognito Google secret. Callers pass
	 * `updateParameters` when their update needs that discipline; otherwise the
	 * same params are reused.
	 *
	 * A no-op update ("No updates are to be performed") is swallowed as success. A
	 * stack mid-operation (*_IN_PROGRESS) throws a clear, actionable error rather
	 * than a raw SDK exception. Returns the stack name.
	 */
	private async createOrUpdateStack(
		client: CloudFormationClient,
		stackName: string,
		params: {
			templateBody?: string;
			usePreviousTemplate?: boolean;
			createParameters: Array<{ ParameterKey: string; ParameterValue?: string; UsePreviousValue?: boolean }>;
			updateParameters?: Array<{ ParameterKey: string; ParameterValue?: string; UsePreviousValue?: boolean }>;
			capabilities?: Capability[];
			profileId: string;
		},
	): Promise<string> {
		const { CreateStackCommand, UpdateStackCommand, DescribeStacksCommand } = await awsSdk.cloudFormation();
		// Probe the current status.
		let status: string | undefined;
		try {
			const resp = await client.send(new DescribeStacksCommand({ StackName: stackName }));
			status = resp.Stacks?.[0]?.StackStatus;
		} catch (err: unknown) {
			if (!/does not exist/i.test(errorMessage(err))) throw err;
			status = undefined; // No stack — fall through to create.
		}

		const tags = [
			{ Key: 'cpn:managed', Value: 'true' },
			{ Key: 'cpn:profile', Value: params.profileId },
		];
		const template = params.usePreviousTemplate
			? { UsePreviousTemplate: true }
			: { TemplateBody: params.templateBody };

		// A live stack → update in place.
		if (this.isLiveStackStatus(status)) {
			try {
				await client.send(new UpdateStackCommand({
					StackName: stackName,
					...template,
					Parameters: params.updateParameters ?? params.createParameters,
					Capabilities: params.capabilities,
					Tags: tags,
				}));
			} catch (err) {
				if (this.isNoUpdatesError(err)) return stackName; // Idempotent no-op.
				throw err;
			}
			return stackName;
		}

		// Mid-operation → don't race it; surface an actionable message.
		if (status && !CloudFormationManager.UNUSABLE_LEFTOVER_STATUSES.has(status) && status !== 'DELETE_COMPLETE') {
			throw new Error(
				`Stack ${stackName} is currently ${status}; wait for it to finish, then retry.`,
			);
		}

		// No stack, DELETE_COMPLETE, or an unusable leftover → clear the leftover and create.
		await this.recoverFailedStackBeforeCreate(client, stackName);
		await client.send(new CreateStackCommand({
			StackName: stackName,
			TemplateBody: params.templateBody,
			Parameters: params.createParameters,
			Capabilities: params.capabilities,
			Tags: tags,
		}));
		return stackName;
	}

	async deployCertificateStack(config: DeploymentConfig): Promise<string> {
		const stackName = this.getStackName(config.variantName, 'cert');
		const client = await this.getCloudFormationClient(config, 'us-east-1');

		return this.createOrUpdateStack(client, stackName, {
			templateBody: CERTIFICATE_TEMPLATE,
			createParameters: [
				{ ParameterKey: 'CustomDomain', ParameterValue: config.customDomain },
			],
			profileId: config.profileId,
		});
	}

	/**
	 * Session length for a pool update from a wizard config: the wizard's value,
	 * else the live pool's (1 for a pool deployed before SessionHours).
	 */
	private sessionHoursForUpdate(config: DeploymentConfig): number {
		if (config.sessionHours !== undefined) return config.sessionHours;
		const profile = this.plugin.settings.publishingProfiles.find(p => p.id === config.profileId);
		return effectiveSessionHours(profile?.infrastructureState?.cognitoAuth);
	}

	/**
	 * Phase 1 of the two-phase Cognito deploy: create the auth sub-stack (user
	 * pool + Google IdP + Hosted UI + app client + viewer-request edge fn).
	 * Pinned to us-east-1 because it owns a Lambda@Edge function; needs
	 * CAPABILITY_IAM because it creates the Lambda execution roles.
	 */
	async deployCognitoAuthStack(config: DeploymentConfig): Promise<string> {
		const stackName = this.getStackName(config.variantName, 'cognito');
		const client = await this.getCloudFormationClient(config, 'us-east-1');

		// On a re-run against a live pool, update via UsePreviousValue so the
		// never-persisted Google client secret survives — only re-pass it when the
		// user actually re-entered one this run. The other fields config reliably
		// carries are safe to re-pass.
		const updateOverrides: Partial<Record<string, string>> = {
			VariantName: config.variantName,
			GoogleClientId: config.googleClientId || '',
			CallbackURL: config.callbackUrl || 'https://placeholder.invalid/auth/callback',
			AuthDomainPrefix: config.authDomainPrefix || '',
			AssetsBucket: config.assetsBucket || '',
			TriggerAssetsKey: config.preTokenAssetsKey || '',
			CallbackAssetsKey: config.callbackAssetsKey || '',
		};
		if (config.googleClientSecret) updateOverrides.GoogleClientSecret = config.googleClientSecret;
		const deployedKeys = await this.getDeployedParameterKeys(client, stackName);

		return this.createOrUpdateStack(client, stackName, {
			templateBody: COGNITO_AUTH_TEMPLATE,
			// Only a new pool takes the wizard's value as-is (12 by default).
			createParameters: buildCognitoAuthParameters(config),
			// SessionHours is always explicit: a pool deployed before the
			// parameter would otherwise get the template default of 12.
			updateParameters: currentTemplateUpdateParameters(
				updateOverrides, deployedKeys, this.sessionHoursForUpdate(config)),
			capabilities: ['CAPABILITY_IAM'],
			profileId: config.profileId,
		});
	}

	/**
	 * Phase 2 of the two-phase Cognito deploy: re-pass all parameters with the
	 * real CallbackURL now that the site distribution domain is known. A pure
	 * parameter update — the UserPoolClient's CallbackURLs allow-list updates in
	 * place, no resource replacement. Skipped for custom-domain sites where the
	 * callback URL was already correct in phase 1.
	 */
	async updateCognitoAuthStack(config: DeploymentConfig): Promise<string> {
		const stackName = this.getStackName(config.variantName, 'cognito');
		const client = await this.getCloudFormationClient(config, 'us-east-1');

		await this.sendUpdateToleratingNoop(client, {
			StackName: stackName,
			TemplateBody: COGNITO_AUTH_TEMPLATE,
			Parameters: buildCognitoAuthParameters({ ...config, sessionHours: this.sessionHoursForUpdate(config) }),
			Capabilities: ['CAPABILITY_IAM'],
			Tags: [
				{ Key: 'cpn:managed', Value: 'true' },
				{ Key: 'cpn:profile', Value: config.profileId },
			],
		});

		return stackName;
	}

	async getCognitoAuthOutputs(stackName: string, profile: PublishingProfile): Promise<CognitoAuthOutputs> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		const client = await this.getCloudFormationClientForProfile(profile, 'us-east-1');
		const response = await client.send(new DescribeStacksCommand({ StackName: stackName }));
		const stack = response.Stacks?.[0];
		if (!stack) throw new Error(`Cognito auth stack ${stackName} not found`);

		return mapCognitoOutputs(outputsToRecord(stack.Outputs));
	}

	// ---- Bootstrap (Lambda@Edge code assets bucket) ------------------------

	/**
	 * Compute the per-account assets bucket name. Globally unique + stable per
	 * account so every variant shares one bucket. Account id comes from STS
	 * GetCallerIdentity (cached on the profile after the first deploy).
	 */
	private async resolveAssetsBucketName(profile: PublishingProfile): Promise<string> {
		const { GetCallerIdentityCommand } = await awsSdk.sts();
		let accountId = profile.awsSettings?.awsAccountId;
		if (!accountId) {
			const sts = await this.plugin.awsSdkManager.getSTSClient(profile);
			const identity = await sts.send(new GetCallerIdentityCommand({}));
			accountId = identity.Account;
		}
		if (!accountId) throw new Error('Could not resolve AWS account id for the assets bucket name');
		return `cpn-assets-${accountId}-us-east-1`;
	}

	/**
	 * Ensure the per-account bootstrap stack (the us-east-1 Lambda@Edge code
	 * assets bucket) exists, and return the bucket name. Idempotent: if the stack
	 * is already live it is left untouched. Deployed before any edge stack that
	 * references an S3-asset code artifact.
	 */
	async ensureBootstrapStack(
		config: DeploymentConfig,
		profile: PublishingProfile,
		onEvent?: (event: StackEvent) => void,
	): Promise<string> {
		const { CreateStackCommand, DescribeStacksCommand } = await awsSdk.cloudFormation();
		const stackName = this.getStackName('', 'bootstrap');
		const client = await this.getCloudFormationClient(config, 'us-east-1');
		const bucketName = await this.resolveAssetsBucketName(profile);

		// Already live? Nothing to do — return the existing bucket name.
		try {
			const existing = await client.send(new DescribeStacksCommand({ StackName: stackName }));
			const status = existing.Stacks?.[0]?.StackStatus;
			if (status && (status === 'CREATE_COMPLETE' || status === 'UPDATE_COMPLETE')) {
				return mapBootstrapOutputs(outputsToRecord(existing.Stacks?.[0]?.Outputs)).assetsBucketName || bucketName;
			}
		} catch (err: unknown) {
			if (!/does not exist/i.test(errorMessage(err))) throw err;
		}

		await this.recoverFailedStackBeforeCreate(client, stackName);
		await client.send(new CreateStackCommand({
			StackName: stackName,
			TemplateBody: BOOTSTRAP_TEMPLATE,
			Parameters: [
				{ ParameterKey: 'AssetsBucketName', ParameterValue: bucketName },
			],
			Tags: [
				{ Key: 'cpn:managed', Value: 'true' },
				{ Key: 'cpn:profile', Value: config.profileId },
			],
		}));
		const status = await this.pollStackUntilComplete(stackName, profile, onEvent || (() => {}), 'us-east-1');
		if (status !== 'CREATE_COMPLETE') {
			throw new Error(`Bootstrap stack deployment failed: ${status}`);
		}
		const out = await client.send(new DescribeStacksCommand({ StackName: stackName }));
		return mapBootstrapOutputs(outputsToRecord(out.Stacks?.[0]?.Outputs)).assetsBucketName || bucketName;
	}

	/**
	 * Zip a single-file Lambda source and upload it to the bootstrap bucket at a
	 * content-addressed key (`<keyPrefix>/<sha256hex>.zip`). Returns the location
	 * plus Lambda's base64 CodeSha256 of the zip, which the edge stacks pass to
	 * their Version resource so every artifact change publishes a new version.
	 * Upload is skipped if the identical object already exists.
	 */
	async packageLambdaAsset(
		profile: PublishingProfile,
		bucketName: string,
		keyPrefix: string,
		source: string,
	): Promise<{ bucket: string; key: string; codeSha256: string }> {
		const { PutObjectCommand, HeadObjectCommand } = await awsSdk.s3();
		const zip = buildLambdaZip(source);
		const hash = await sha256HexBytes(zip);
		const codeSha256 = await sha256Base64Bytes(zip);
		const key = `${keyPrefix}/${hash}.zip`;

		const s3 = await this.plugin.awsSdkManager.getS3ClientForRegion(profile, 'us-east-1');
		let exists = false;
		try {
			await s3.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
			exists = true;
		} catch {
			exists = false;
		}
		if (!exists) {
			await s3.send(new PutObjectCommand({
				Bucket: bucketName,
				Key: key,
				Body: zip,
				ContentType: 'application/zip',
			}));
		}
		return { bucket: bucketName, key, codeSha256 };
	}

	/**
	 * Compose the password edge fn source (baking a `const CFG = {...}` line
	 * ahead of the shipped body), zip it, and upload it to the bootstrap bucket.
	 * Baked in: the PBKDF2 verifier (public salt + iterations, and sha256 of the
	 * browser-derived key) and the reader-session HMAC key, derived from this
	 * device's SecretStorage secret and the verifier. Never the plaintext.
	 * `secretCreated` is true when this device had no secret yet, so readers'
	 * existing sessions stop working once the new version is live.
	 */
	async packagePasswordEdge(
		profile: PublishingProfile,
		bucketName: string,
		gate: PasswordGateVerifier | undefined,
		sessionDays: number | undefined,
		realm: string,
	): Promise<{ bucket: string; key: string; codeSha256: string; secretCreated: boolean }> {
		if (!isPasswordGateVerifier(gate)) throw new Error('No password verifier to deploy. Enter the site password.');
		const { secret, created } = await getOrCreateMasterSecret(this.plugin.app.secretStorage, profile.id);
		const sessionKey = await deriveSessionKey(secret, gate.verifier);
		const cfgLine = passwordEdgeCfgLine(gate, sessionKey, sessionDays ?? 0, realm);
		const asset = await this.packageLambdaAsset(profile, bucketName, 'lambda/password-edge', cfgLine + PASSWORD_EDGE_BODY);
		return { ...asset, secretCreated: created };
	}

	/**
	 * Compose the Cognito viewer-request edge fn (baked CFG + shared JWT verifier +
	 * handler) from a deployed pool's outputs and upload it to the bootstrap bucket.
	 * `publicReads` builds the public-site variant: only `/restricted/*` needs a
	 * token (see auth-edge.js).
	 */
	async packageCognitoEdge(
		profile: PublishingProfile,
		bucketName: string,
		pool: CognitoEdgePool,
		opts: { publicReads?: boolean } = {},
	): Promise<{ bucket: string; key: string; codeSha256: string }> {
		// Pool ids are `<region>_<id>`; the pool always lives in us-east-1 today,
		// but derive it so the JWKS/issuer URLs can never disagree with the pool.
		const region = pool.userPoolId.split('_')[0] || 'us-east-1';
		const cfg = {
			domain: pool.hostedUiDomain,
			clientId: pool.userPoolClientId,
			region,
			userPoolId: pool.userPoolId,
			publicReads: !!opts.publicReads,
			// Only a pool with the PKCE route gets sign-ins sent through it; an
			// older pool keeps the direct Hosted UI redirect.
			...(pool.loginPath ? { loginPath: pool.loginPath } : {}),
		};
		const cfgLine = `const CFG = ${JSON.stringify(cfg)};\n`;
		return this.packageLambdaAsset(profile, bucketName, 'lambda/auth-edge', cfgLine + AUTH_EDGE_BODY);
	}

	/**
	 * Ensure the bootstrap bucket and upload the pool's Lambda assets (the
	 * sign-in/callback handler and the pre-token-generation trigger), stamping
	 * their locations onto `config` so the Cognito pool deploy (and its phase-2
	 * update) pass AssetsBucket/CallbackAssetsKey/TriggerAssetsKey. Call before
	 * anything that sends COGNITO_AUTH_TEMPLATE.
	 */
	async prepareCognitoAssets(
		config: DeploymentConfig,
		profile: PublishingProfile,
		onEvent?: (event: StackEvent) => void,
	): Promise<void> {
		const bucketName = await this.ensureBootstrapStack(config, profile, onEvent);
		const { key } = await this.packageLambdaAsset(profile, bucketName, 'lambda/pre-token-groups', PRE_TOKEN_GROUPS_BODY);
		const callback = await this.packageLambdaAsset(profile, bucketName, 'lambda/auth-callback', AUTH_CALLBACK_BODY);
		config.assetsBucket = bucketName;
		config.preTokenAssetsKey = key;
		config.callbackAssetsKey = callback.key;
	}

	/**
	 * Deploy (or update) the Cognito viewer-request edge stack
	 * (`cpn-authedge-<variant>`) from a deployed pool's outputs. Pinned to
	 * us-east-1 (Lambda@Edge). Returns the stack name; read the ARN with
	 * getEdgeStackOutputs after polling. `publicReads` deploys the public-site
	 * variant (a `none` read gate with per-note access groups).
	 */
	async deployCognitoEdgeStack(
		config: DeploymentConfig,
		profile: PublishingProfile,
		pool: CognitoEdgePool,
		onEvent?: (event: StackEvent) => void,
		opts: { publicReads?: boolean } = {},
	): Promise<string> {
		const stackName = this.getStackName(config.variantName, 'authedge');
		const client = await this.getCloudFormationClient(config, 'us-east-1');

		const bucketName = await this.ensureBootstrapStack(config, profile, onEvent);
		const { bucket, key, codeSha256 } = await this.packageCognitoEdge(profile, bucketName, pool, opts);

		// Also used for updates (createOrUpdateStack falls back to these), so a
		// stack created before PublicReads existed gets it explicitly.
		return this.createOrUpdateStack(client, stackName, {
			templateBody: COGNITO_EDGE_TEMPLATE,
			createParameters: [
				{ ParameterKey: 'AssetsBucket', ParameterValue: bucket },
				{ ParameterKey: 'AssetsKey', ParameterValue: key },
				{ ParameterKey: 'CodeSha256', ParameterValue: codeSha256 },
				{ ParameterKey: 'PublicReads', ParameterValue: opts.publicReads ? 'true' : 'false' },
			],
			capabilities: ['CAPABILITY_IAM'],
			profileId: config.profileId,
		});
	}

	/** Versioned edge fn ARN (and Cognito public-reads mode) from any S3-asset edge stack. */
	async getEdgeStackOutputs(stackName: string, profile: PublishingProfile): Promise<{ edgeFunctionVersionArn: string; publicReads: boolean }> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		const client = await this.getCloudFormationClientForProfile(profile, 'us-east-1');
		const response = await client.send(new DescribeStacksCommand({ StackName: stackName }));
		const stack = response.Stacks?.[0];
		if (!stack) throw new Error(`Edge stack ${stackName} not found`);
		return mapEdgeOutputs(outputsToRecord(stack.Outputs));
	}

	/**
	 * Deploy the built-in password read-gate sub-stack. Pinned to us-east-1
	 * (Lambda@Edge) with CAPABILITY_IAM. The edge fn code is an S3 asset: the
	 * bootstrap bucket is ensured, the config-baked zip is uploaded, and the stack
	 * is created pointing at that artifact. Only the sha256 hash is ever baked in;
	 * the plaintext password never leaves the plugin.
	 */
	async deployPasswordAuthStack(
		config: DeploymentConfig,
		profile: PublishingProfile,
		onEvent?: (event: StackEvent) => void,
	): Promise<string> {
		const stackName = this.getStackName(config.variantName, 'password');
		const client = await this.getCloudFormationClient(config, 'us-east-1');

		const bucketName = await this.ensureBootstrapStack(config, profile, onEvent);
		const { bucket, key, codeSha256 } = await this.packagePasswordEdge(
			profile, bucketName, config.passwordGate, config.passwordSessionDays, config.variantName || 'Protected',
		);

		return this.createOrUpdateStack(client, stackName, {
			templateBody: PASSWORD_AUTH_TEMPLATE,
			createParameters: [
				{ ParameterKey: 'AssetsBucket', ParameterValue: bucket },
				{ ParameterKey: 'AssetsKey', ParameterValue: key },
				{ ParameterKey: 'CodeSha256', ParameterValue: codeSha256 },
			],
			capabilities: ['CAPABILITY_IAM'],
			profileId: config.profileId,
		});
	}

	/**
	 * Update an existing password auth stack to a freshly-packaged edge artifact
	 * (new password and/or new edge code). Re-packages + uploads the zip, then
	 * UpdateStack with the new content-addressed AssetsKey, which changes the
	 * function's Code and makes CloudFormation publish a new Lambda@Edge version.
	 * The caller then re-points the site via updateFullStackAuthLambda.
	 */
	async updatePasswordAuthStack(
		config: DeploymentConfig,
		profile: PublishingProfile,
		onEvent?: (event: StackEvent) => void,
	): Promise<string> {
		const stackName = this.getStackName(config.variantName, 'password');
		const client = await this.getCloudFormationClient(config, 'us-east-1');

		const bucketName = await this.ensureBootstrapStack(config, profile, onEvent);
		const { bucket, key, codeSha256 } = await this.packagePasswordEdge(
			profile, bucketName, config.passwordGate, config.passwordSessionDays, config.variantName || 'Protected',
		);

		await this.sendUpdateToleratingNoop(client, {
			StackName: stackName,
			TemplateBody: PASSWORD_AUTH_TEMPLATE,
			Parameters: [
				{ ParameterKey: 'AssetsBucket', ParameterValue: bucket },
				{ ParameterKey: 'AssetsKey', ParameterValue: key },
				{ ParameterKey: 'CodeSha256', ParameterValue: codeSha256 },
			],
			Capabilities: ['CAPABILITY_IAM'],
			Tags: [
				{ Key: 'cpn:managed', Value: 'true' },
				{ Key: 'cpn:profile', Value: config.profileId },
			],
		});

		return stackName;
	}

	/**
	 * Rebuild the password read-gate stack (cpn-password-<variant>) on the
	 * current edge packaging: delete it, then create it afresh. It owns only the
	 * edge fn, its role and version, so there's no state to lose.
	 *
	 * The site's distribution still uses the old edge fn version, so CloudFront
	 * holds its replicas and the plain delete fails; forceDeleteStack then
	 * orphans the function and role to finish the delete. Those are parked in
	 * `profile.pendingEdgeCleanup` (saved before anything else can fail), which
	 * deletes them once CloudFront releases the replicas, after the caller has
	 * re-pointed the site at the new version. Returns the new stack and version.
	 */
	async recreatePasswordAuthStack(
		config: DeploymentConfig,
		profile: PublishingProfile,
		onEvent?: (event: StackEvent) => void,
	): Promise<{ stackName: string; edgeFunctionVersionArn: string; orphaned: number }> {
		const existing = this.getStackName(config.variantName, 'password');
		const { orphaned } = await this.forceDeleteStack(existing, profile, 'us-east-1', onEvent);
		if (orphaned.length > 0) {
			profile.pendingEdgeCleanup = [...(profile.pendingEdgeCleanup || []), ...orphaned];
			await this.plugin.saveSettings();
		}

		const stackName = await this.deployPasswordAuthStack(config, profile, onEvent);
		const status = await this.pollStackUntilComplete(stackName, profile, onEvent || (() => {}), 'us-east-1');
		if (status !== 'CREATE_COMPLETE') {
			throw new Error(`Password stack recreation ended with status: ${status}`);
		}
		const { edgeFunctionVersionArn } = await this.getPasswordAuthOutputs(stackName, profile);
		if (!edgeFunctionVersionArn) throw new Error('The recreated password stack did not report a version ARN.');
		return { stackName, edgeFunctionVersionArn, orphaned: orphaned.length };
	}

	async getPasswordAuthOutputs(stackName: string, profile: PublishingProfile): Promise<{ edgeFunctionVersionArn: string }> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		const client = await this.getCloudFormationClientForProfile(profile, 'us-east-1');
		const response = await client.send(new DescribeStacksCommand({ StackName: stackName }));
		const stack = response.Stacks?.[0];
		if (!stack) throw new Error(`Password auth stack ${stackName} not found`);

		return mapPasswordOutputs(outputsToRecord(stack.Outputs));
	}

	private buildFullStackParameters(config: DeploymentConfig) {
		return [
			{ ParameterKey: 'VariantName', ParameterValue: config.variantName },
			{ ParameterKey: 'S3Prefix', ParameterValue: config.s3Prefix },
			{ ParameterKey: 'CustomDomain', ParameterValue: config.customDomain },
			{ ParameterKey: 'CertificateArn', ParameterValue: config.certificateArn || '' },
			{ ParameterKey: 'UseRoute53', ParameterValue: config.useRoute53 ? 'true' : 'false' },
			{ ParameterKey: 'HostedZoneId', ParameterValue: config.hostedZoneId },
			{ ParameterKey: 'HostedZoneName', ParameterValue: config.hostedZoneName },
			{ ParameterKey: 'AuthLambdaEdgeArn', ParameterValue: config.authLambdaEdgeArn || '' },
			{ ParameterKey: 'CallbackApiDomainName', ParameterValue: config.callbackApiDomainName || '' },
			{ ParameterKey: 'CommentBucketDomainName', ParameterValue: config.commentBucketDomainName || '' },
			{ ParameterKey: 'CommentApiDomainName', ParameterValue: config.commentApiDomainName || '' },
			{ ParameterKey: 'ChatFunctionUrlDomainName', ParameterValue: config.chatFunctionUrlDomainName || '' },
			// A new site gets TLS 1.3 only unless the wizard chose otherwise. Only
			// applies with a custom certificate; harmless without one.
			{ ParameterKey: 'MinimumProtocolVersion', ParameterValue: config.minimumProtocolVersion || NEW_SITE_MIN_TLS },
			// A new site gets the bucket cleanup rule (bucketLifecycle.ts).
			{ ParameterKey: 'NoncurrentVersionDays', ParameterValue: String(DEFAULT_NONCURRENT_VERSION_DAYS) },
		];
	}

	/**
	 * Read the site distribution's live aliases and certificate and fold them
	 * into `overrides` when they differ from what the deployed parameters render
	 * (they were changed outside CloudFormation). CloudFormation rewrites the
	 * whole distribution config on every update, so without this an update
	 * silently drops domains attached by hand and the site stops serving HTTPS.
	 * Throws when the live setup can't be kept. Returns `overrides` unchanged
	 * for a stack that doesn't exist yet or is in sync.
	 */
	private async preserveLiveDomain(
		client: CloudFormationClient,
		stackName: string,
		awsProfile: string,
		profileId: string,
		overrides: Partial<Record<string, string>>,
	): Promise<Partial<Record<string, string>>> {
		const { GetDistributionConfigCommand } = await awsSdk.cloudFront();
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		let stack: Stack | undefined;
		try {
			stack = (await client.send(new DescribeStacksCommand({ StackName: stackName }))).Stacks?.[0];
		} catch (err: unknown) {
			if (/does not exist/i.test(errorMessage(err))) return overrides;
			throw err;
		}
		const distributionId = stack?.Outputs?.find((o) => o.OutputKey === 'DistributionID')?.OutputValue;
		if (!stack || !distributionId) return overrides;

		let live: LiveDomainConfig;
		try {
			const resp = await (await this.getCloudFrontClient(awsProfile)).send(new GetDistributionConfigCommand({ Id: distributionId }));
			const viewer = resp.DistributionConfig?.ViewerCertificate;
			live = {
				aliases: resp.DistributionConfig?.Aliases?.Items || [],
				acmCertificateArn: viewer?.ACMCertificateArn || undefined,
				iamCertificateId: viewer?.IAMCertificateId || undefined,
				minimumProtocolVersion: viewer?.MinimumProtocolVersion || undefined,
			};
		} catch (err: unknown) {
			throw new Error(`Could not read CloudFront distribution ${distributionId} to check its domains before updating ${stackName}: ${errorMessage(err)}`);
		}

		const deployed: Record<string, string | undefined> = {};
		for (const p of stack.Parameters || []) if (p.ParameterKey) deployed[p.ParameterKey] = p.ParameterValue;
		const profile = this.plugin.settings.publishingProfiles.find((p) => p.id === profileId);
		const result = reconcileLiveDomain(deployed, live, overrides, hostOf(profile?.baseUrl));
		if (result.kind === 'in-sync') return overrides;
		if (result.kind === 'conflict') throw new Error(result.reason);

		Logger.warn(`${stackName}: distribution ${distributionId} has domains set outside CloudFormation `
			+ `(${live.aliases.join(', ') || 'none'}); adopting them into the stack so this update keeps them.`
			+ (result.dropped.length ? ` No longer served (removed by hand): ${result.dropped.join(', ')}.` : ''));
		if (profile?.infrastructureState && result.params.CustomDomain) {
			profile.infrastructureState.customDomain = result.params.CustomDomain;
			await this.plugin.saveSettings();
		}
		return { ...overrides, ...result.params };
	}

	/**
	 * Every full-stack template parameter key. Used to build a targeted update
	 * that changes only a named subset and inherits the rest via UsePreviousValue.
	 */
	private static readonly FULL_STACK_PARAM_KEYS = [
		'VariantName', 'S3Prefix', 'CustomDomain', 'CertificateArn', 'UseRoute53',
		'HostedZoneId', 'HostedZoneName', 'AuthLambdaEdgeArn',
		'CallbackApiDomainName', 'CommentBucketDomainName', 'CommentApiDomainName',
		'ChatFunctionUrlDomainName', 'AdditionalAliases', 'MinimumProtocolVersion',
		'NoncurrentVersionDays',
	] as const;

	/** Values for params a live stack predates whose template default isn't ''. */
	private static readonly FULL_STACK_PARAM_DEFAULTS: Partial<Record<string, string>> = {
		UseRoute53: 'false',
		MinimumProtocolVersion: DEFAULT_MIN_TLS,
		// Not the template default (30): a site deployed before the bucket cleanup
		// rule keeps its old versions until its author applies the rule, so an
		// unrelated update never starts expiring history. The abort-incomplete-
		// uploads rule is added either way.
		NoncurrentVersionDays: '0',
	};

	/**
	 * Build UpdateStack parameters that change only the keys present in
	 * `overrides` and keep every other key at its currently-deployed value
	 * (UsePreviousValue). This is critical for partial updates: the site
	 * distribution's /auth/*, /comments/*, /api/comments and /api/chat
	 * origins+behaviors are pruned when their domain parameters resolve to '', so an
	 * update that only means to change the auth ARN must NOT re-pass those domains as
	 * empty (which `buildFullStackParameters` would, from a partial config) or it
	 * silently tears those routes off a working site. ParameterValue and
	 * UsePreviousValue are mutually exclusive per key.
	 *
	 * `deployedKeys`, when given, is the set of parameter keys the LIVE stack was
	 * created with. A key the template introduces that the deployed stack lacks
	 * (e.g. ChatFunctionUrlDomainName on a site deployed before chat existed) CANNOT
	 * use UsePreviousValue — CloudFormation rejects it ("Cannot specify
	 * usePreviousValue ... for a parameter key not in the previous template"). Such
	 * keys get an explicit value instead (the override, or '' default). Omit
	 * `deployedKeys` (or pass undefined) to assume every key exists — safe when the
	 * live stack is known to be on the current template.
	 */
	private buildFullStackUpdateParameters(
		overrides: Partial<Record<string, string>>,
		deployedKeys?: Set<string>,
	) {
		return CloudFormationManager.FULL_STACK_PARAM_KEYS.map((key) => {
			if (key in overrides) return { ParameterKey: key, ParameterValue: overrides[key] };
			// A newly-introduced param the live stack doesn't have can't inherit —
			// give it an explicit default so the template upgrade succeeds.
			if (deployedKeys && !deployedKeys.has(key)) {
				return { ParameterKey: key, ParameterValue: CloudFormationManager.FULL_STACK_PARAM_DEFAULTS[key] ?? '' };
			}
			return { ParameterKey: key, UsePreviousValue: true };
		});
	}

	/**
	 * Deploy the self-hosted comment backend (DynamoDB + stream re-export + write
	 * API with cookie authorizer). Deployed in the site region, after the full
	 * stack (it needs the site distribution/OAI id for the comment bucket's
	 * cross-stack read grant) and after the Cognito stack (it needs the pool's
	 * JWKS/issuer/client id for the authorizer). CAPABILITY_IAM for Lambda roles.
	 */
	async deployCommentStack(config: DeploymentConfig): Promise<string> {
		const stackName = this.getStackName(config.variantName, 'comment');
		const client = await this.getCloudFormationClient(config, config.region);

		return this.createOrUpdateStack(client, stackName, {
			templateBody: COMMENT_STACK_TEMPLATE,
			createParameters: [
				{ ParameterKey: 'VariantName', ParameterValue: config.variantName },
				{ ParameterKey: 'JwksUri', ParameterValue: config.commentJwksUri || '' },
				{ ParameterKey: 'TokenIssuer', ParameterValue: config.commentTokenIssuer || '' },
				{ ParameterKey: 'UserPoolClientId', ParameterValue: config.commentUserPoolClientId || '' },
				{ ParameterKey: 'OriginAccessMethod', ParameterValue: config.originAccessMethod },
				{ ParameterKey: 'SiteDistributionId', ParameterValue: config.siteDistributionId || '' },
				{ ParameterKey: 'SiteOriginAccessIdentityId', ParameterValue: config.siteOriginAccessIdentityId || '' },
			],
			capabilities: ['CAPABILITY_IAM'],
			profileId: config.profileId,
		});
	}

	async getCommentStackOutputs(stackName: string, profile: PublishingProfile, region?: string): Promise<CommentStackOutputs> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		const client = await this.getCloudFormationClientForProfile(profile, region);
		const response = await client.send(new DescribeStacksCommand({ StackName: stackName }));
		const stack = response.Stacks?.[0];
		if (!stack) throw new Error(`Comment stack ${stackName} not found`);

		return mapCommentOutputs(outputsToRecord(stack.Outputs));
	}

	/**
	 * Compose the chat handler source (baking a `const CFG = {...}` line ahead of
	 * the shipped body — the same S3-asset pattern as packagePasswordEdge), zip it,
	 * and upload to the bootstrap bucket at a content-addressed key. CFG carries the
	 * KB id and the generation model ARN. Returns the bucket + key for the stack's
	 * AssetsBucket/AssetsKey params. Upload is skipped when the identical artifact
	 * already exists.
	 */
	async packageChatLambda(
		profile: PublishingProfile,
		bucketName: string,
		cfg: { knowledgeBaseId: string; modelArn: string },
	): Promise<{ bucket: string; key: string }> {
		const { PutObjectCommand, HeadObjectCommand } = await awsSdk.s3();
		const cfgLine = `const CFG = ${JSON.stringify(cfg)};\n`;
		const source = cfgLine + CHAT_HANDLER_BODY;
		const zip = buildLambdaZip(source);
		const hash = await sha256HexBytes(zip);
		const key = `lambda/chat-handler/${hash}.zip`;

		// The chat stack deploys in the SITE region (not us-east-1), so the code zip
		// must live in a bucket the site-region Lambda can read. Reuse the site-region
		// S3 client + the same bootstrap bucket, uploading under the site region.
		const s3 = await this.plugin.awsSdkManager.getS3Client(profile);
		let exists = false;
		try {
			await s3.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
			exists = true;
		} catch {
			exists = false;
		}
		if (!exists) {
			await s3.send(new PutObjectCommand({
				Bucket: bucketName,
				Key: key,
				Body: zip,
				ContentType: 'application/zip',
			}));
		}
		return { bucket: bucketName, key };
	}

	/**
	 * Deploy the LLM chat backend (Bedrock KB over the kb/ corpus + S3 Vectors +
	 * streaming chat Lambda Function URL). Deployed in the site region, AFTER the
	 * full stack (it needs the site bucket name). The handler code is an S3 asset
	 * uploaded to the site bucket at a content-addressed key with config baked in.
	 * CAPABILITY_IAM for the KB service role + Lambda role.
	 *
	 * @param bucketName the site S3 bucket (holds both the kb/ corpus and, under
	 *   lambda/chat-handler/, the handler zip).
	 */
	async deployChatStack(
		config: DeploymentConfig,
		profile: PublishingProfile,
		bucketName: string,
		siteDistributionId: string,
	): Promise<string> {
		const stackName = this.getStackName(config.variantName, 'chat');
		const client = await this.getCloudFormationClient(config, config.region);

		const { key } = await this.packageChatLambda(profile, bucketName, {
			knowledgeBaseId: 'PLACEHOLDER', // KB id isn't known until the stack creates it.
			modelArn: config.chatModelArn || this.defaultChatModelArn(config.region, profile.awsSettings!.awsAccountId),
		});
		// NOTE: the KB id can't be known before the stack exists, so the handler
		// reads it from the baked CFG only after a follow-up repackage+update once
		// outputs are available. To avoid a two-phase code swap, the stack passes the
		// KB id to the handler via the AssetsKey→CFG only on the post-deploy update
		// (see updateChatStackWithKbId). The initial deploy uses PLACEHOLDER.

		return this.createOrUpdateStack(client, stackName, {
			templateBody: CHAT_STACK_TEMPLATE,
			createParameters: [
				{ ParameterKey: 'VariantName', ParameterValue: config.variantName },
				{ ParameterKey: 'SiteBucketName', ParameterValue: bucketName },
				{ ParameterKey: 'S3Prefix', ParameterValue: config.s3Prefix || '' },
				{ ParameterKey: 'AssetsBucket', ParameterValue: bucketName },
				{ ParameterKey: 'AssetsKey', ParameterValue: key },
				{ ParameterKey: 'SiteDistributionId', ParameterValue: siteDistributionId },
			],
			capabilities: ['CAPABILITY_IAM'],
			profileId: config.profileId,
		});
	}

	/**
	 * Re-package the chat handler with the now-known KB id baked into CFG and update
	 * the chat stack's AssetsKey so the running Lambda queries the right Knowledge
	 * Base. Called once, after deployChatStack completes and its KnowledgeBaseId
	 * output is read. The content-addressed key changes, so CloudFormation swaps the
	 * function code on update.
	 */
	async updateChatStackWithKbId(
		config: DeploymentConfig,
		profile: PublishingProfile,
		bucketName: string,
		knowledgeBaseId: string,
	): Promise<string> {
		const stackName = this.getStackName(config.variantName, 'chat');
		const client = await this.getCloudFormationClient(config, config.region);

		const { key } = await this.packageChatLambda(profile, bucketName, {
			knowledgeBaseId,
			modelArn: config.chatModelArn || this.defaultChatModelArn(config.region, profile.awsSettings!.awsAccountId),
		});

		await this.sendUpdateToleratingNoop(client, {
			StackName: stackName,
			TemplateBody: CHAT_STACK_TEMPLATE,
			Parameters: [
				{ ParameterKey: 'VariantName', UsePreviousValue: true },
				{ ParameterKey: 'SiteBucketName', UsePreviousValue: true },
				{ ParameterKey: 'S3Prefix', UsePreviousValue: true },
				{ ParameterKey: 'AssetsBucket', ParameterValue: bucketName },
				{ ParameterKey: 'AssetsKey', ParameterValue: key },
				{ ParameterKey: 'SiteDistributionId', UsePreviousValue: true },
			],
			Capabilities: ['CAPABILITY_IAM'],
			Tags: [
				{ Key: 'cpn:managed', Value: 'true' },
				{ Key: 'cpn:profile', Value: config.profileId },
			],
		});
		return stackName;
	}

	/**
	 * Default generation model: the Claude Sonnet 5 *inference profile* ARN in the
	 * site region. Sonnet 5 is INFERENCE_PROFILE-only, so a bare model id fails —
	 * the ARN uses the geo-prefixed profile id `us.anthropic.claude-sonnet-5`
	 * (Phase 0 finding). The account id is required in the inference-profile ARN.
	 */
	private defaultChatModelArn(region: string, accountId: string): string {
		return `arn:aws:bedrock:${region}:${accountId}:inference-profile/us.anthropic.claude-sonnet-5`;
	}

	async getChatStackOutputs(stackName: string, profile: PublishingProfile, region?: string): Promise<ChatStackOutputs> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		const client = await this.getCloudFormationClientForProfile(profile, region);
		const response = await client.send(new DescribeStacksCommand({ StackName: stackName }));
		const stack = response.Stacks?.[0];
		if (!stack) throw new Error(`Chat stack ${stackName} not found`);

		return mapChatOutputs(outputsToRecord(stack.Outputs));
	}

	/**
	 * Fire a Bedrock KB StartIngestionJob so freshly-published kb/{uid}.md changes
	 * become queryable. Called automatically on publish when chat.sync === 'auto',
	 * and on demand from the Settings button / command. Returns the ingestion job
	 * id, or null when chat isn't deployed for the profile. Best-effort: ingestion
	 * lag is expected, so callers don't block on completion.
	 */
	async startChatIngestion(profile: PublishingProfile): Promise<string | null> {
		const { StartIngestionJobCommand } = await awsSdk.bedrockAgent();
		const chat = profile.infrastructureState?.chat;
		if (!chat?.enabled || !chat.knowledgeBaseId || !chat.dataSourceId) {
			Logger.debug('startChatIngestion: chat not deployed for this profile, skipping');
			return null;
		}
		const client = await this.plugin.awsSdkManager.getBedrockAgentClient(profile);
		const resp = await client.send(new StartIngestionJobCommand({
			knowledgeBaseId: chat.knowledgeBaseId,
			dataSourceId: chat.dataSourceId,
		}));
		const jobId = resp.ingestionJob?.ingestionJobId || null;
		Logger.info(`Started KB ingestion job ${jobId} for profile ${profile.id}`);
		return jobId;
	}

	async deployFullStack(config: DeploymentConfig): Promise<string> {
		const stackName = this.getStackName(config.variantName, 'full');
		const client = await this.getCloudFormationClient(config, config.region);
		const template = config.originAccessMethod === 'oac'
			? FULL_STACK_OAC_TEMPLATE
			: FULL_STACK_OAI_TEMPLATE;

		// On a re-run against a live site, update via UsePreviousValue for every
		// param EXCEPT the handful this fresh deploy legitimately sets (variant /
		// prefix / domain / cert / route53 / auth ARN). This preserves the
		// comment/chat/callback origin domains that were wired in by later
		// sub-stack deploys — a full rebuild would blank them and prune those routes.
		const updateOverrides: Partial<Record<string, string>> = {
			VariantName: config.variantName,
			S3Prefix: config.s3Prefix,
			CustomDomain: config.customDomain,
			CertificateArn: config.certificateArn || '',
			UseRoute53: config.useRoute53 ? 'true' : 'false',
			HostedZoneId: config.hostedZoneId,
			HostedZoneName: config.hostedZoneName,
			AuthLambdaEdgeArn: config.authLambdaEdgeArn || '',
		};
		// A site deployed before chat existed lacks ChatFunctionUrlDomainName, so
		// UsePreviousValue would be rejected for it — pass explicit defaults for any
		// param the live stack doesn't carry (this is also the template-upgrade path).
		const deployedKeys = await this.getDeployedParameterKeys(client, stackName);
		const guarded = await this.preserveLiveDomain(client, stackName, config.awsProfile, config.profileId, updateOverrides);

		return this.createOrUpdateStack(client, stackName, {
			templateBody: template,
			createParameters: this.buildFullStackParameters(config),
			updateParameters: this.buildFullStackUpdateParameters(guarded, deployedKeys),
			capabilities: ['CAPABILITY_IAM'],
			profileId: config.profileId,
		});
	}

	/**
	 * Targeted full-stack update that carves in ONE feature's origin domain(s)
	 * while inheriting every other param via UsePreviousValue. Use this from the
	 * comment/chat attach steps instead of a full param rebuild: rebuilding
	 * from config would blank the OTHER feature's origin domain (e.g. adding
	 * comments to a site that already has chat re-passes ChatFunctionUrlDomainName=''
	 * and prunes the live /api/chat route). The overrides carry only the just-
	 * deployed feature's domains; everything else stays put.
	 */
	async updateFullStackOrigins(
		config: DeploymentConfig,
		overrides: Partial<Record<string, string>>,
	): Promise<string> {
		const stackName = this.getStackName(config.variantName, 'full');
		const client = await this.getCloudFormationClient(config, config.region);
		const template = config.originAccessMethod === 'oac'
			? FULL_STACK_OAC_TEMPLATE
			: FULL_STACK_OAI_TEMPLATE;
		const deployedKeys = await this.getDeployedParameterKeys(client, stackName);
		const guarded = await this.preserveLiveDomain(client, stackName, config.awsProfile, config.profileId, overrides);

		await this.sendUpdateToleratingNoop(client, {
			StackName: stackName,
			TemplateBody: template,
			Parameters: this.buildFullStackUpdateParameters(guarded, deployedKeys),
			Capabilities: ['CAPABILITY_IAM'],
			Tags: [
				{ Key: 'cpn:managed', Value: 'true' },
				{ Key: 'cpn:profile', Value: config.profileId },
			],
		});

		return stackName;
	}

	/**
	 * Targeted update that changes ONLY the viewer-request auth Lambda@Edge ARN and
	 * leaves every other full-stack parameter at its deployed value. Use this
	 * instead of a full param rebuild when the caller only knows the ARN (e.g. the
	 * Settings "Update Auth Lambda@Edge" modal): a full parameter rebuild from a
	 * partial config would blank CallbackApiDomainName/CommentBucketDomainName/
	 * CommentApiDomainName and prune the /auth/*, /comments/*, /api/comments routes
	 * off a working site. Pass '' to remove read-gating. `extraOverrides` sets
	 * other params in the same update (e.g. CallbackApiDomainName).
	 */
	async updateFullStackAuthLambda(
		stackName: string,
		originAccessMethod: DeploymentConfig['originAccessMethod'],
		authLambdaEdgeArn: string,
		profile: PublishingProfile,
		region?: string,
		extraOverrides: Partial<Record<string, string>> = {},
	): Promise<string> {
		const client = await this.getCloudFormationClientForProfile(profile, region);
		const template = originAccessMethod === 'oac'
			? FULL_STACK_OAC_TEMPLATE
			: FULL_STACK_OAI_TEMPLATE;
		const deployedKeys = await this.getDeployedParameterKeys(client, stackName);
		const guarded = await this.preserveLiveDomain(client, stackName, profile.awsSettings!.awsProfile, profile.id,
			{ ...extraOverrides, AuthLambdaEdgeArn: authLambdaEdgeArn });

		await this.sendUpdateToleratingNoop(client, {
			StackName: stackName,
			TemplateBody: template,
			Parameters: this.buildFullStackUpdateParameters(guarded, deployedKeys),
			Capabilities: ['CAPABILITY_IAM'],
			Tags: [
				{ Key: 'cpn:managed', Value: 'true' },
				{ Key: 'cpn:profile', Value: profile.id },
			],
		});

		return stackName;
	}

	/**
	 * The site stack's live `NoncurrentVersionDays`, or undefined when the stack
	 * predates the bucket cleanup rule. The wizard persists it after a deploy.
	 */
	async getBucketLifecycleDays(stackName: string, profile: PublishingProfile, region?: string): Promise<number | undefined> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		const client = await this.getCloudFormationClientForProfile(profile, region);
		const response = await client.send(new DescribeStacksCommand({ StackName: stackName }));
		return deployedNoncurrentDays(response.Stacks?.[0]?.Parameters);
	}

	/**
	 * Set the site bucket's cleanup rule: noncurrent versions expire `days` days
	 * after they stop being current (0 keeps them); abandoned multipart uploads
	 * are aborted after 7 days either way. The updateFullStackOrigins pattern:
	 * the current template (a stack deployed before the rule lacks the
	 * parameter, so UsePreviousTemplate can't set it), NoncurrentVersionDays
	 * overridden, every other parameter UsePreviousValue (or its default where
	 * the live stack lacks it), live domains preserved. Polls to completion and
	 * persists `bucketLifecycleDays`. Refused on imported stacks.
	 */
	async updateBucketLifecycle(
		profile: PublishingProfile,
		days: number,
		onEvent?: (event: StackEvent) => void,
	): Promise<void> {
		const { UpdateStackCommand } = await awsSdk.cloudFormation();
		if (!isValidNoncurrentDays(days)) {
			throw new Error(`Days must be a whole number from ${MIN_NONCURRENT_VERSION_DAYS} to ${MAX_NONCURRENT_VERSION_DAYS}.`);
		}
		const state = profile.infrastructureState;
		if (!state?.fullStackName) throw new Error('This profile has no deployed site stack.');
		if (state.imported) throw new Error('Imported stacks are managed outside the plugin; add a lifecycle rule in CDK.');

		const config = this.configForProfile(profile);
		const stackName = state.fullStackName;
		const client = await this.getCfClient(config.awsProfile, config.region);
		const template = config.originAccessMethod === 'oac'
			? FULL_STACK_OAC_TEMPLATE
			: FULL_STACK_OAI_TEMPLATE;
		const deployedKeys = await this.getDeployedParameterKeys(client, stackName);
		const guarded = await this.preserveLiveDomain(client, stackName, config.awsProfile, profile.id,
			{ NoncurrentVersionDays: String(days) });

		let changed = true;
		try {
			await client.send(new UpdateStackCommand({
				StackName: stackName,
				TemplateBody: template,
				Parameters: this.buildFullStackUpdateParameters(guarded, deployedKeys),
				Capabilities: ['CAPABILITY_IAM'],
				Tags: [
					{ Key: 'cpn:managed', Value: 'true' },
					{ Key: 'cpn:profile', Value: profile.id },
				],
			}));
		} catch (err) {
			if (!this.isNoUpdatesError(err)) throw err;
			changed = false;
		}
		if (changed) {
			const status = await this.pollStackUntilComplete(stackName, profile, onEvent || (() => {}), config.region);
			if (status !== 'UPDATE_COMPLETE') throw new Error(`Site stack update ended with status ${status}`);
		}

		state.bucketLifecycleDays = days;
		await this.plugin.saveSettings();
	}

	/**
	 * Change the site distribution's viewer TLS security policy (the stack's
	 * MinimumProtocolVersion), inheriting every other parameter. CloudFront only
	 * applies it with a custom certificate, so a site on the default
	 * *.cloudfront.net certificate is refused. Never runs on its own: existing
	 * sites keep their policy until the author applies one here.
	 */
	async updateViewerTlsPolicy(
		profile: PublishingProfile,
		policy: string,
		onEvent?: (event: StackEvent) => void,
	): Promise<void> {
		const { UpdateStackCommand } = await awsSdk.cloudFormation();
		if (!isViewerTlsPolicy(policy)) throw new Error(`Unsupported TLS policy ${policy}.`);
		const state = profile.infrastructureState;
		if (!state?.fullStackName) throw new Error('This profile has no deployed site stack.');
		if (state.imported) throw new Error('Imported stacks are managed outside the plugin; set MinimumProtocolVersion in CDK.');
		if (!state.certificateArn) {
			throw new Error('This site uses CloudFront\'s default certificate, whose TLS policy CloudFront sets. Add a custom domain to choose one.');
		}

		const config = this.configForProfile(profile);
		const stackName = state.fullStackName;
		const client = await this.getCfClient(config.awsProfile, config.region);
		const template = config.originAccessMethod === 'oac' ? FULL_STACK_OAC_TEMPLATE : FULL_STACK_OAI_TEMPLATE;
		const deployedKeys = await this.getDeployedParameterKeys(client, stackName);
		const guarded = await this.preserveLiveDomain(client, stackName, config.awsProfile, profile.id,
			{ MinimumProtocolVersion: policy });

		let changed = true;
		try {
			await client.send(new UpdateStackCommand({
				StackName: stackName,
				TemplateBody: template,
				Parameters: this.buildFullStackUpdateParameters(guarded, deployedKeys),
				Capabilities: ['CAPABILITY_IAM'],
				Tags: [
					{ Key: 'cpn:managed', Value: 'true' },
					{ Key: 'cpn:profile', Value: profile.id },
				],
			}));
		} catch (err) {
			if (!this.isNoUpdatesError(err)) throw err;
			changed = false;
		}
		if (changed) {
			const status = await this.pollStackUntilComplete(stackName, profile, onEvent || (() => {}), config.region);
			if (status !== 'UPDATE_COMPLETE') throw new Error(`Site stack update ended with status ${status}`);
		}

		state.minimumProtocolVersion = policy;
		await this.plugin.saveSettings();
	}

	/**
	 * Targeted update of the Cognito auth sub-stack that re-points ONLY the OAuth
	 * callback URL at the given value, inheriting every other parameter via
	 * UsePreviousValue. The stack wires both the app client's CallbackURLs and the
	 * callback Lambda's REDIRECT_URI env var off the single CallbackURL parameter,
	 * so one update fixes both sides. Use this to fix a `redirect_mismatch` after
	 * the site domain / baseUrl changes post-deploy (the wizard only sets the
	 * callback once, during the initial deploy). Pinned to us-east-1 because the
	 * auth stack owns a Lambda@Edge function; UsePreviousTemplate avoids shipping
	 * the template body just to change a parameter.
	 */
	async updateCognitoCallbackUrl(
		stackName: string,
		callbackUrl: string,
		profile: PublishingProfile,
	): Promise<string> {
		const client = await this.getCloudFormationClientForProfile(profile, 'us-east-1');
		const deployedKeys = await this.getDeployedParameterKeys(client, stackName);

		await this.sendUpdateToleratingNoop(client, {
			StackName: stackName,
			UsePreviousTemplate: true,
			// UsePreviousTemplate: a pool whose template lacks SessionHours omits
			// it, and one that has it keeps it via UsePreviousValue.
			Parameters: buildCognitoAuthUpdateParameters({ CallbackURL: callbackUrl }, deployedKeys),
			Capabilities: ['CAPABILITY_IAM'],
			Tags: [
				{ Key: 'cpn:managed', Value: 'true' },
				{ Key: 'cpn:profile', Value: profile.id },
			],
		});

		return stackName;
	}

	/** A minimal DeploymentConfig for post-deploy maintenance actions on a profile. */
	private configForProfile(profile: PublishingProfile): DeploymentConfig {
		const state = profile.infrastructureState;
		return {
			profileId: profile.id,
			variantName: state?.variantName || '',
			awsProfile: profile.awsSettings?.awsProfile || '',
			region: state?.region || profile.awsSettings?.region || 'us-east-1',
			originAccessMethod: state?.originAccessMethod || 'oac',
			s3Prefix: profile.awsSettings?.s3Prefix || '',
			customDomain: state?.customDomain || '',
			useRoute53: state?.useRoute53 || false,
			hostedZoneId: state?.hostedZoneId || '',
			hostedZoneName: state?.hostedZoneName || '',
			sessionHours: effectiveSessionHours(state?.cognitoAuth),
		};
	}

	/** Logical IDs of the edge fn resources older pool stacks carried inline. */
	private static readonly LEGACY_POOL_EDGE_IDS = ['AuthEdgeFn', 'AuthEdgeFnVersion', 'EdgeFnRole'] as const;

	/**
	 * Bring a deployed Cognito setup up to the current layout, idempotently:
	 *   1. Ensure the bootstrap bucket and upload the pre-token trigger.
	 *   2. Legacy pools only: mark the inline edge fn resources DeletionPolicy
	 *      Retain (an update of the deployed template), so step 3 can drop them
	 *      from the stack without deleting a function CloudFront may still use.
	 *   3. Update the pool stack to the current template (adds the trigger).
	 *   4. When reads are Cognito-gated, or the site is public and opted in to
	 *      per-note access groups (`publicSiteAccessGroups`): deploy/update the
	 *      separate edge stack (public-reads mode for the latter) and re-point the
	 *      site distribution at its version ARN.
	 *   5. Persist the new state; park the legacy edge fn + role in
	 *      `pendingEdgeCleanup` for deletion once CloudFront drops the replicas.
	 * Safe to re-run: on a current deployment it just refreshes the trigger and
	 * edge fn code (a new version is published only if the code changed). The
	 * site keeps serving through the old edge version until step 4 re-points it.
	 */
	async upgradeCognitoGate(
		profile: PublishingProfile,
		onEvent?: (event: StackEvent) => void,
	): Promise<{ edgeFunctionVersionArn: string; legacyOrphaned: boolean }> {
		const { UpdateStackCommand, GetTemplateCommand } = await awsSdk.cloudFormation();
		const state = profile.infrastructureState;
		const cognito = state?.cognitoAuth;
		if (!state || !cognito?.stackName) throw new Error('This profile has no deployed Cognito stack.');
		if (state.imported) throw new Error('Imported stacks are managed externally; upgrade them via CDK.');

		const config = this.configForProfile(profile);
		const client = await this.getCfClient(config.awsProfile, 'us-east-1');
		const poolStack = cognito.stackName;
		const expectComplete = async (stackName: string, region: string, what: string) => {
			const status = await this.pollStackUntilComplete(stackName, profile, onEvent || (() => {}), region);
			if (status !== 'UPDATE_COMPLETE' && status !== 'CREATE_COMPLETE') {
				throw new Error(`${what} ended with status ${status}`);
			}
		};
		const sendUpdate = async (input: UpdateStackCommandInput, what: string) => {
			try {
				await client.send(new UpdateStackCommand(input));
			} catch (err) {
				if (this.isNoUpdatesError(err)) return;
				throw err;
			}
			await expectComplete(input.StackName!, 'us-east-1', what);
		};
		const tags = [
			{ Key: 'cpn:managed', Value: 'true' },
			{ Key: 'cpn:profile', Value: profile.id },
		];

		// 1) Assets.
		await this.prepareCognitoAssets(config, profile, onEvent);

		// 2) Legacy inline edge fn: retain before removal.
		const deployedTpl = await client.send(new GetTemplateCommand({ StackName: poolStack, TemplateStage: 'Original' }));
		let tpl: { Resources?: Record<string, Record<string, unknown>>; Outputs?: Record<string, unknown> };
		try {
			tpl = JSON.parse(deployedTpl.TemplateBody || '{}') as typeof tpl;
		} catch {
			throw new Error(`Could not parse the deployed template of ${poolStack} (expected JSON).`);
		}
		const legacyIds = CloudFormationManager.LEGACY_POOL_EDGE_IDS.filter((id) => tpl.Resources?.[id]);
		let orphan: OrphanedEdgeResource | undefined;
		if (legacyIds.length > 0) {
			const resources = await this.listStackResourcesByClient(client, poolStack);
			const physical = (id: string) => resources.find((r) => r.logicalId === id)?.physicalId;
			orphan = {
				stackName: poolStack,
				region: 'us-east-1',
				functionName: physical('AuthEdgeFn'),
				roleName: physical('EdgeFnRole'),
				orphanedAt: Date.now(),
			};
			for (const id of legacyIds) {
				tpl.Resources![id].DeletionPolicy = 'Retain';
				tpl.Resources![id].UpdateReplacePolicy = 'Retain';
			}
			// A real (non-attribute) change so CloudFormation applies the update.
			tpl.Outputs = {
				...(tpl.Outputs || {}),
				LegacyEdgeRetained: { Value: 'true', Description: 'Inline edge fn retained ahead of removal' },
			};
			const keys = await this.getDeployedParameterKeys(client, poolStack);
			await sendUpdate({
				StackName: poolStack,
				TemplateBody: JSON.stringify(tpl),
				Parameters: [...keys].map((k) => ({ ParameterKey: k, UsePreviousValue: true })),
				Capabilities: ['CAPABILITY_IAM'],
				Tags: tags,
			}, 'Retaining the legacy edge function');
		}

		// 3) Pool stack -> current template (adds the pre-token trigger). The
		// session length stays what it is (1 h on a pool that predates it).
		const sessionHours = effectiveSessionHours(cognito);
		const deployedKeys = await this.getDeployedParameterKeys(client, poolStack);
		await sendUpdate({
			StackName: poolStack,
			TemplateBody: COGNITO_AUTH_TEMPLATE,
			Parameters: currentTemplateUpdateParameters({
				AssetsBucket: config.assetsBucket || '',
				TriggerAssetsKey: config.preTokenAssetsKey || '',
				CallbackAssetsKey: config.callbackAssetsKey || '',
			}, deployedKeys, sessionHours),
			Capabilities: ['CAPABILITY_IAM'],
			Tags: tags,
		}, 'Cognito pool stack update');
		const pool = await this.getCognitoAuthOutputs(poolStack, profile);

		// 4) Edge stack + re-point the site: whole-site Cognito gate, or a public
		// site that opted in to per-note access groups (public-reads build).
		const mode = state.readGateMode ?? 'none';
		const publicReads = mode === 'none';
		const wantsEdge = mode === 'cognito' || (publicReads && !!profile.publicSiteAccessGroups);
		let edgeArn = '';
		let edgeStackName: string | undefined;
		if (wantsEdge) {
			edgeStackName = await this.deployCognitoEdgeStack(config, profile, pool, onEvent, { publicReads });
			await expectComplete(edgeStackName, 'us-east-1', 'Cognito edge stack deploy');
			edgeArn = (await this.getEdgeStackOutputs(edgeStackName, profile)).edgeFunctionVersionArn;
			if (!edgeArn) throw new Error('The Cognito edge stack did not report a version ARN.');
			if (state.fullStackName && state.authLambdaEdgeArn !== edgeArn) {
				// A public site that already has comment identity has the /auth/*
				// callback origin; set it anyway (idempotent) so sign-in for gated
				// notes can never land on a site without the callback route.
				const extra = publicReads && pool.callbackApiDomain
					? { CallbackApiDomainName: pool.callbackApiDomain }
					: {};
				await this.updateFullStackAuthLambda(state.fullStackName, state.originAccessMethod, edgeArn, profile, state.region, extra);
				await expectComplete(state.fullStackName, state.region || profile.awsSettings?.region || 'us-east-1', 'Site stack re-point');
			}
			state.authLambdaEdgeArn = edgeArn;
		}

		// 5) Persist.
		state.cognitoAuth = {
			...cognito,
			edgeStackName: edgeStackName ?? cognito.edgeStackName,
			edgeFunctionVersionArn: edgeArn || (legacyIds.length > 0 ? '' : cognito.edgeFunctionVersionArn),
			accessGroupsBucket: pool.accessGroupsBucket || undefined,
			accessGroupsKey: pool.accessGroupsKey || undefined,
			// Force a membership re-upload on the next sync.
			accessGroupsSyncedHash: undefined,
			edgePublicReads: edgeStackName ? (publicReads || undefined) : cognito.edgePublicReads,
			sessionHours,
			loginPath: pool.loginPath || undefined,
		};
		if (orphan && (orphan.functionName || orphan.roleName)) {
			profile.pendingEdgeCleanup = [...(profile.pendingEdgeCleanup || []), orphan];
		}
		await this.plugin.saveSettings();
		return { edgeFunctionVersionArn: edgeArn, legacyOrphaned: !!orphan };
	}

	/**
	 * Change the sign-in session length of a deployed Cognito pool: the ID and
	 * access token lifetime, and with it the `cpn_id` cookie's Max-Age (the
	 * callback sets it from the token's `exp`). Applies at each reader's next
	 * sign-in. Sends the current template, because pools deployed before
	 * SessionHours lack the parameter, and inherits every other parameter (the
	 * never-stored Google client secret included) via UsePreviousValue.
	 *
	 * Refused on imported stacks, and on a legacy pool that still holds its
	 * inline edge function: the current template would remove that function
	 * without Upgrade Cognito gate's retain step.
	 */
	async updateCognitoSessionLength(
		profile: PublishingProfile,
		hours: number,
		onEvent?: (event: StackEvent) => void,
	): Promise<void> {
		const { UpdateStackCommand, GetTemplateCommand } = await awsSdk.cloudFormation();
		if (!isValidSessionHours(hours)) {
			throw new Error(`Session length must be a whole number of hours from ${MIN_SESSION_HOURS} to ${MAX_SESSION_HOURS}.`);
		}
		const state = profile.infrastructureState;
		const cognito = state?.cognitoAuth;
		if (!state || !cognito?.stackName) throw new Error('This profile has no deployed Cognito stack.');
		if (state.imported) throw new Error('Imported stacks are managed externally; change them via CDK.');

		const config = this.configForProfile(profile);
		const client = await this.getCfClient(config.awsProfile, 'us-east-1');
		const poolStack = cognito.stackName;

		const deployedTpl = await client.send(new GetTemplateCommand({ StackName: poolStack, TemplateStage: 'Original' }));
		let tpl: { Resources?: Record<string, unknown> };
		try {
			tpl = JSON.parse(deployedTpl.TemplateBody || '{}') as typeof tpl;
		} catch {
			throw new Error(`Could not parse the deployed template of ${poolStack} (expected JSON).`);
		}
		if (CloudFormationManager.LEGACY_POOL_EDGE_IDS.some((id) => tpl.Resources?.[id])) {
			throw new Error('This sign-in pool still holds its old edge function. Run Upgrade Cognito gate first.');
		}

		// The current template needs the sign-in/callback artifact, which a pool
		// upgraded before it became an S3 asset doesn't have yet. Stage it (and
		// the trigger) so the update always carries current code.
		await this.prepareCognitoAssets(config, profile, onEvent);
		const deployedKeys = await this.getDeployedParameterKeys(client, poolStack);
		let changed = true;
		try {
			await client.send(new UpdateStackCommand({
				StackName: poolStack,
				TemplateBody: COGNITO_AUTH_TEMPLATE,
				Parameters: currentTemplateUpdateParameters({
					AssetsBucket: config.assetsBucket || '',
					TriggerAssetsKey: config.preTokenAssetsKey || '',
					CallbackAssetsKey: config.callbackAssetsKey || '',
				}, deployedKeys, hours),
				Capabilities: ['CAPABILITY_IAM'],
				Tags: [
					{ Key: 'cpn:managed', Value: 'true' },
					{ Key: 'cpn:profile', Value: profile.id },
				],
			}));
		} catch (err) {
			if (!this.isNoUpdatesError(err)) throw err;
			changed = false;
		}
		if (changed) {
			const status = await this.pollStackUntilComplete(poolStack, profile, onEvent || (() => {}), 'us-east-1');
			if (status !== 'UPDATE_COMPLETE') throw new Error(`Cognito pool stack update ended with status ${status}`);
		}

		const pool = await this.getCognitoAuthOutputs(poolStack, profile);
		state.cognitoAuth = { ...cognito, sessionHours: hours, loginPath: pool.loginPath || undefined };
		await this.plugin.saveSettings();
	}

	/**
	 * Upload the access-group membership file the pre-token trigger reads.
	 * `body` is the serialized `{ version, groups }` JSON. Throws when the pool
	 * was deployed without access-group support (run the Cognito upgrade first).
	 */
	async putAccessGroups(profile: PublishingProfile, body: string): Promise<void> {
		const { PutObjectCommand } = await awsSdk.s3();
		const cognito = profile.infrastructureState?.cognitoAuth;
		if (!cognito?.accessGroupsBucket || !cognito.accessGroupsKey) {
			throw new Error('This profile\'s Cognito pool has no access-group support yet. Run "Upgrade Cognito gate" first.');
		}
		const s3 = await this.plugin.awsSdkManager.getS3ClientForRegion(profile, 'us-east-1');
		await s3.send(new PutObjectCommand({
			Bucket: cognito.accessGroupsBucket,
			Key: cognito.accessGroupsKey,
			Body: body,
			ContentType: 'application/json',
			CacheControl: 'no-store',
		}));
	}

	/**
	 * Delete a stack. `retainResources` (logical resource IDs) lets CloudFormation
	 * skip resources it can't delete — e.g. a Lambda@Edge function whose replicas
	 * CloudFront removes asynchronously, or a non-empty retained S3 bucket — so a
	 * DELETE_FAILED stack can be forced to DELETE_COMPLETE. RetainResources is only
	 * honored when re-issued against a stack already in DELETE_FAILED.
	 */
	async deleteStack(
		stackName: string,
		profile: PublishingProfile,
		region?: string,
		retainResources?: string[],
	): Promise<void> {
		const { DeleteStackCommand } = await awsSdk.cloudFormation();
		const client = await this.getCloudFormationClientForProfile(profile, region);
		await client.send(new DeleteStackCommand({
			StackName: stackName,
			...(retainResources && retainResources.length ? { RetainResources: retainResources } : {}),
		}));
	}

	async getStackStatus(stackName: string, profile: PublishingProfile, region?: string): Promise<string> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		const client = await this.getCloudFormationClientForProfile(profile, region);
		const response = await client.send(new DescribeStacksCommand({ StackName: stackName }));
		const stack = response.Stacks?.[0];
		if (!stack) throw new Error(`Stack ${stackName} not found`);
		return stack.StackStatus!;
	}

	/**
	 * Like getStackStatus but returns null when the stack does not exist (rather
	 * than throwing), so callers can branch on "is there a leftover here?" without
	 * a try/catch. A stack in DELETE_COMPLETE is treated as gone (returns null) —
	 * CloudFormation keeps deleted stacks queryable by name for a while.
	 */
	async getStackStatusSafe(stackName: string, profile: PublishingProfile, region?: string): Promise<string | null> {
		try {
			const status = await this.getStackStatus(stackName, profile, region);
			return status === 'DELETE_COMPLETE' ? null : status;
		} catch (err: unknown) {
			const message = errorMessage(err);
			if (/does not exist/i.test(message) || /not found/i.test(message)) return null;
			throw err;
		}
	}

	/**
	 * List a stack's resources (paginated), projecting the fields teardown needs:
	 * logical/physical IDs, type, and current status. Used to find DELETE_FAILED
	 * logical IDs to retain when forcing a stuck stack's deletion.
	 */
	private async listStackResourcesByClient(
		client: CloudFormationClient,
		stackName: string,
	): Promise<Array<{ logicalId: string; physicalId?: string; resourceType?: string; resourceStatus?: string }>> {
		const { ListStackResourcesCommand } = await awsSdk.cloudFormation();
		const resources: Array<{ logicalId: string; physicalId?: string; resourceType?: string; resourceStatus?: string }> = [];
		let nextToken: string | undefined;

		do {
			const response = await client.send(new ListStackResourcesCommand({
				StackName: stackName,
				NextToken: nextToken,
			}));
			for (const summary of response.StackResourceSummaries || []) {
				resources.push({
					logicalId: summary.LogicalResourceId!,
					physicalId: summary.PhysicalResourceId,
					resourceType: summary.ResourceType,
					resourceStatus: summary.ResourceStatus,
				});
			}
			nextToken = response.NextToken;
		} while (nextToken);

		return resources;
	}

	/**
	 * Empty a (versioned) S3 bucket: page through every object version AND
	 * delete-marker and batch-delete them (<=1000/request). Versioned buckets are
	 * only truly empty — and thus deletable — once versions and markers are gone,
	 * so ListObjectsV2 alone is insufficient. Tolerates a missing bucket.
	 */
	async emptyBucket(bucketName: string, profile: PublishingProfile): Promise<void> {
		const { ListObjectVersionsCommand, DeleteObjectsCommand } = await awsSdk.s3();
		const client = await this.plugin.awsSdkManager.getS3Client(profile);
		let keyMarker: string | undefined;
		let versionIdMarker: string | undefined;

		try {
			do {
				const listed = await client.send(new ListObjectVersionsCommand({
					Bucket: bucketName,
					KeyMarker: keyMarker,
					VersionIdMarker: versionIdMarker,
				}));

				const objects = [
					...(listed.Versions || []),
					...(listed.DeleteMarkers || []),
				]
					.filter(o => o.Key)
					.map(o => ({ Key: o.Key!, VersionId: o.VersionId }));

				for (let i = 0; i < objects.length; i += 1000) {
					const batch = objects.slice(i, i + 1000);
					if (batch.length === 0) continue;
					const response = await client.send(new DeleteObjectsCommand({
						Bucket: bucketName,
						Delete: { Objects: batch, Quiet: true },
					}));
					// Surface per-object failures rather than silently advancing the
					// markers and declaring the bucket empty (mirrors awsUpload.ts).
					if (response.Errors && response.Errors.length > 0) {
						for (const e of response.Errors) {
							Logger.error(`Failed to delete ${e.Key}: ${e.Code} - ${e.Message}`);
						}
						throw new Error(`Failed to empty bucket ${bucketName}: ${response.Errors.length} object(s) could not be deleted`);
					}
				}

				keyMarker = listed.NextKeyMarker;
				versionIdMarker = listed.NextVersionIdMarker;
			} while (keyMarker || versionIdMarker);
		} catch (err: unknown) {
			const code = errorCode(err);
			if (code === 'NoSuchBucket') return; // Already gone — nothing to empty.
			throw err;
		}
	}

	/**
	 * Empty then delete an S3 bucket. Used to remove the RETAINed, fixed-name
	 * published-content and comment buckets that survive a normal stack delete and
	 * would otherwise collide with a redeploy. Tolerates a missing bucket.
	 */
	async deleteBucket(bucketName: string, profile: PublishingProfile): Promise<void> {
		const { DeleteBucketCommand } = await awsSdk.s3();
		await this.emptyBucket(bucketName, profile);
		const client = await this.plugin.awsSdkManager.getS3Client(profile);
		try {
			await client.send(new DeleteBucketCommand({ Bucket: bucketName }));
		} catch (err: unknown) {
			const code = errorCode(err);
			if (code === 'NoSuchBucket') return; // Already gone.
			throw err;
		}
	}

	/**
	 * Delete a stack and wait for it to be fully gone, forcing past a stuck delete.
	 * First attempts a normal delete; if the stack lands in DELETE_FAILED it re-issues
	 * the delete with DeletionMode FORCE_DELETE_STACK — the API behind the console's
	 * "Force delete this entire stack", which retains every resource that can't be
	 * deleted PLUS its dependencies (so a still-replicating Lambda@Edge fn and its
	 * execution role) and drains the stack to DELETE_COMPLETE in a single call. This
	 * replaces the old single-retry-with-RetainResources approach, which never handled
	 * the auth stacks' wave failures (Version → Function → Role) and left them stuck.
	 *
	 * Returns the final status ('DELETE_COMPLETE' once the stack is gone) plus any edge
	 * resources that had to be orphaned to get there, so the caller can schedule their
	 * deferred deletion once CloudFront removes the replicas.
	 */
	async forceDeleteStack(
		stackName: string,
		profile: PublishingProfile,
		region: string | undefined,
		onEvent?: (event: StackEvent) => void,
	): Promise<{ status: string; orphaned: OrphanedEdgeResource[] }> {
		const client = await this.getCloudFormationClientForProfile(profile, region);
		const { status, orphanedFunctionName, orphanedRoleName } =
			await this.forceDeleteStackByClient(client, stackName, onEvent);

		// Only a fully-drained stack actually orphaned its resources; a stack still in
		// DELETE_FAILED keeps owning them (it will be retried as a leftover).
		if (status !== 'DELETE_COMPLETE' || (!orphanedFunctionName && !orphanedRoleName)) {
			return { status, orphaned: [] };
		}
		return {
			status,
			orphaned: [{
				stackName,
				region: region || 'us-east-1',
				functionName: orphanedFunctionName,
				roleName: orphanedRoleName,
				orphanedAt: Date.now(),
			}],
		};
	}

	/** Client-based core of forceDeleteStack, shared with the deploy-path recovery
	 * guard (which holds a config-scoped client). Returns the terminal status and the
	 * physical names of the edge fn / role that a force delete would orphan. */
	private async forceDeleteStackByClient(
		client: CloudFormationClient,
		stackName: string,
		onEvent?: (event: StackEvent) => void,
	): Promise<{ status: string; orphanedFunctionName?: string; orphanedRoleName?: string }> {
		const { DeleteStackCommand, DeletionMode } = await awsSdk.cloudFormation();
		const pollGone = async (): Promise<string> => {
			try {
				return await this.pollStackUntilCompleteByClient(client, stackName, onEvent);
			} catch (err: unknown) {
				if (/does not exist/i.test(errorMessage(err))) return 'DELETE_COMPLETE';
				throw err;
			}
		};

		await client.send(new DeleteStackCommand({ StackName: stackName }));
		let status = await pollGone();
		if (status !== 'DELETE_FAILED') return { status };

		// Stuck. Capture the edge resources a force delete will orphan NOW, while the
		// stack still exists — a DELETE_COMPLETE stack is no longer queryable by name,
		// and these physical names are what the deferred cleanup needs.
		const resources = await this.listStackResourcesByClient(client, stackName);
		const orphanedFunctionName = resources.find(r => r.resourceType === 'AWS::Lambda::Function')?.physicalId;
		const orphanedRoleName = resources.find(r => r.resourceType === 'AWS::IAM::Role')?.physicalId;

		await client.send(new DeleteStackCommand({
			StackName: stackName,
			DeletionMode: DeletionMode.FORCE_DELETE_STACK,
		}));
		status = await pollGone();

		return { status, orphanedFunctionName, orphanedRoleName };
	}

	async getStackOutputs(stackName: string, profile: PublishingProfile, region?: string): Promise<StackOutputs> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		const client = await this.getCloudFormationClientForProfile(profile, region);
		const response = await client.send(new DescribeStacksCommand({ StackName: stackName }));
		const stack = response.Stacks?.[0];
		if (!stack) throw new Error(`Stack ${stackName} not found`);

		return mapSiteOutputs(outputsToRecord(stack.Outputs));
	}

	async getCertificateArn(stackName: string, profile: PublishingProfile): Promise<string> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		const client = await this.getCloudFormationClientForProfile(profile, 'us-east-1');
		const response = await client.send(new DescribeStacksCommand({ StackName: stackName }));
		const stack = response.Stacks?.[0];
		if (!stack) throw new Error(`Certificate stack ${stackName} not found`);

		const outputs = stack.Outputs || [];
		return outputs.find(o => o.OutputKey === 'CertificateArn')?.OutputValue || '';
	}

	async getCertificateValidationRecords(certArn: string, profile: PublishingProfile): Promise<DnsValidationRecord[]> {
		const { DescribeCertificateCommand } = await awsSdk.acm();
		const client = await this.getAcmClient(profile);
		const response = await client.send(new DescribeCertificateCommand({
			CertificateArn: certArn,
		}));

		const options = response.Certificate?.DomainValidationOptions || [];
		return options
			.filter(opt => opt.ResourceRecord)
			.map(opt => ({
				name: opt.ResourceRecord!.Name!,
				value: opt.ResourceRecord!.Value!,
				type: 'CNAME' as const,
			}));
	}

	async checkCertificateStatus(certArn: string, profile: PublishingProfile): Promise<string> {
		const { DescribeCertificateCommand } = await awsSdk.acm();
		const client = await this.getAcmClient(profile);
		const response = await client.send(new DescribeCertificateCommand({
			CertificateArn: certArn,
		}));
		return response.Certificate?.Status || 'UNKNOWN';
	}

	/**
	 * List every ISSUED certificate in the account (us-east-1), paginated. Passes
	 * Includes.keyTypes so CloudFront-compatible ECDSA certs are returned too —
	 * ListCertificates otherwise defaults to RSA only. SAN summaries here may be
	 * truncated (see `hasAdditionalSans`); callers needing the full list must fall
	 * back to DescribeCertificate.
	 */
	async listIssuedCertificates(profile: PublishingProfile): Promise<CertSummaryLite[]> {
		const { ListCertificatesCommand } = await awsSdk.acm();
		const client = await this.getAcmClient(profile);
		const summaries: CertSummaryLite[] = [];
		let nextToken: string | undefined;

		do {
			const response = await client.send(new ListCertificatesCommand({
				CertificateStatuses: ['ISSUED'],
				Includes: { keyTypes: CLOUDFRONT_KEY_TYPES },
				NextToken: nextToken,
			}));
			for (const cert of response.CertificateSummaryList || []) {
				if (!cert.CertificateArn) continue;
				summaries.push({
					arn: cert.CertificateArn,
					domainName: cert.DomainName || '',
					sans: cert.SubjectAlternativeNameSummaries || [],
					hasAdditionalSans: cert.HasAdditionalSubjectAlternativeNames || false,
					notAfter: cert.NotAfter ? cert.NotAfter.getTime() : undefined,
					inUse: cert.InUse || false,
				});
			}
			nextToken = response.NextToken;
		} while (nextToken);

		return summaries;
	}

	/**
	 * Find ISSUED certificates that cover the given domain — matched against the
	 * primary DomainName and all SANs, with ACM wildcard semantics. When a
	 * summary's SANs are truncated, or a wildcard/exact hit needs confirming,
	 * DescribeCertificate resolves the full SAN list (only when needed, to avoid a
	 * DescribeCertificate call per certificate). Results are sorted best-first:
	 * exact matches before wildcard, then latest expiry. A single DescribeCertificate
	 * failure skips that cert rather than failing the whole lookup.
	 */
	async findMatchingCertificates(domain: string, profile: PublishingProfile): Promise<CertificateMatch[]> {
		const summaries = await this.listIssuedCertificates(profile);
		const matches: CertificateMatch[] = [];

		for (const summary of summaries) {
			const summaryNames = [summary.domainName, ...summary.sans].filter(Boolean);
			let matchType = certCoversDomain(summaryNames, domain);
			let sans = summary.sans;

			// Resolve the full SAN list when the summary was truncated and we have
			// not already found a match in the visible names.
			if (!matchType && summary.hasAdditionalSans) {
				try {
					const full = await this.describeCertificateFullNames(summary.arn, profile);
					sans = full.sans;
					matchType = certCoversDomain([full.domainName, ...full.sans].filter(Boolean), domain);
				} catch {
					// Skip a cert we cannot describe rather than failing the lookup.
					continue;
				}
			}

			if (matchType) {
				matches.push({
					arn: summary.arn,
					domainName: summary.domainName,
					sans,
					matchType,
					notAfter: summary.notAfter,
					inUse: summary.inUse,
				});
			}
		}

		return matches.sort((a, b) => {
			if (a.matchType !== b.matchType) return a.matchType === 'exact' ? -1 : 1;
			return (b.notAfter || 0) - (a.notAfter || 0);
		});
	}

	/**
	 * Every ISSUED certificate in the account, each annotated with how (if at all)
	 * it covers the domain — backs the wizard's "show all certificates" fallback.
	 * Annotation uses the (possibly truncated) summary SANs; it is an advisory hint
	 * only, so no per-cert DescribeCertificate is issued here.
	 */
	async listIssuedCertificatesForDomain(domain: string, profile: PublishingProfile): Promise<CertificateMatch[]> {
		const summaries = await this.listIssuedCertificates(profile);
		return summaries.map(s => ({
			arn: s.arn,
			domainName: s.domainName,
			sans: s.sans,
			matchType: certCoversDomain([s.domainName, ...s.sans].filter(Boolean), domain) || undefined,
			notAfter: s.notAfter,
			inUse: s.inUse,
		}));
	}

	/**
	 * Validate a user-supplied certificate ARN for reuse: it must exist, be
	 * ISSUED, and cover the requested domain. Throws a descriptive Error otherwise.
	 */
	async describeCertificateForReuse(arn: string, domain: string, profile: PublishingProfile): Promise<CertificateMatch> {
		const { DescribeCertificateCommand } = await awsSdk.acm();
		const client = await this.getAcmClient(profile);
		const response = await client.send(new DescribeCertificateCommand({ CertificateArn: arn }));
		const cert = response.Certificate;
		if (!cert) throw new Error(`Certificate ${arn} not found.`);
		if (cert.Status !== 'ISSUED') {
			throw new Error(`Certificate is ${cert.Status || 'in an unknown state'}, not ISSUED. Only validated certificates can be reused.`);
		}

		const domainName = cert.DomainName || '';
		const sans = cert.SubjectAlternativeNames || [];
		const matchType = certCoversDomain([domainName, ...sans].filter(Boolean), domain);
		if (!matchType) {
			throw new Error(`This certificate (${domainName}) does not cover "${domain}".`);
		}

		return {
			arn,
			domainName,
			sans,
			matchType,
			notAfter: cert.NotAfter ? cert.NotAfter.getTime() : undefined,
			// DescribeCertificate reports usage as InUseBy (list of resource ARNs),
			// unlike the list summary's boolean InUse.
			inUse: (cert.InUseBy?.length || 0) > 0,
		};
	}

	/** DescribeCertificate helper returning just the primary name + full SAN list. */
	private async describeCertificateFullNames(arn: string, profile: PublishingProfile): Promise<{ domainName: string; sans: string[] }> {
		const { DescribeCertificateCommand } = await awsSdk.acm();
		const client = await this.getAcmClient(profile);
		const response = await client.send(new DescribeCertificateCommand({ CertificateArn: arn }));
		return {
			domainName: response.Certificate?.DomainName || '',
			sans: response.Certificate?.SubjectAlternativeNames || [],
		};
	}

	async pollStackUntilComplete(
		stackName: string,
		profile: PublishingProfile,
		onEvent: (event: StackEvent) => void,
		region?: string,
	): Promise<string> {
		const client = await this.getCloudFormationClientForProfile(profile, region);
		return this.pollStackUntilCompleteByClient(client, stackName, onEvent);
	}

	/** Client-based core of pollStackUntilComplete, shared by profile- and
	 * config-scoped callers (the deploy path holds a config-scoped client). */
	private async pollStackUntilCompleteByClient(
		client: CloudFormationClient,
		stackName: string,
		onEvent?: (event: StackEvent) => void,
	): Promise<string> {
		const { DescribeStacksCommand, DescribeStackEventsCommand } = await awsSdk.cloudFormation();
		const seenEventIds = new Set<string>();
		const startTime = new Date();

		while (true) {
			const response = await client.send(new DescribeStackEventsCommand({
				StackName: stackName,
			}));

			const events = (response.StackEvents || [])
				.filter(e => e.Timestamp && e.Timestamp >= startTime)
				.sort((a, b) => a.Timestamp!.getTime() - b.Timestamp!.getTime());

			for (const event of events) {
				if (seenEventIds.has(event.EventId!)) continue;
				seenEventIds.add(event.EventId!);

				onEvent?.({
					resourceType: event.ResourceType || '',
					logicalResourceId: event.LogicalResourceId || '',
					status: event.ResourceStatus || '',
					reason: event.ResourceStatusReason,
					timestamp: event.Timestamp!,
				});
			}

			const statusResponse = await client.send(new DescribeStacksCommand({ StackName: stackName }));
			const currentStatus = statusResponse.Stacks?.[0]?.StackStatus || '';

			if (TERMINAL_STATUSES.has(currentStatus)) {
				return currentStatus;
			}

			await this.sleep(POLL_INTERVAL_MS);
		}
	}

	/**
	 * Discover this plugin's stacks across one or more regions for the import flow.
	 * Uses DescribeStacks with no StackName (one paginated call per region) — which
	 * returns Tags, Outputs AND Parameters per stack in a single round trip, so
	 * role detection and state reconstruction need no follow-up describe. Takes the
	 * awsProfile explicitly (not from profile.awsSettings) so a scan never depends
	 * on or mutates persisted settings. Regions are de-duplicated, so passing the
	 * site region and us-east-1 when they coincide scans only once. A stack is kept
	 * when it is tagged cpn:managed=true OR its name starts with `cpn-` (the tag is
	 * authoritative; the prefix is a fallback for a stack whose tags were stripped).
	 */
	async listCpnStacks(awsProfile: string, regions: string[]): Promise<DiscoveredStack[]> {
		const uniqueRegions = Array.from(new Set(regions.filter(Boolean)));
		const discovered: DiscoveredStack[] = [];

		for (const region of uniqueRegions) {
			const client = await this.getCfClient(awsProfile, region);
			const stacks = await this.describeAllStacks(client);

			for (const stack of stacks) {
				const stackName = stack.StackName;
				if (!stackName) continue;

				const tags: Record<string, string> = {};
				for (const t of stack.Tags || []) {
					if (t.Key) tags[t.Key] = t.Value || '';
				}
				const managed = tags['cpn:managed'] === 'true';
				if (!managed && !stackName.startsWith('cpn-')) continue;

				const status = stack.StackStatus || '';
				// A deleted stack lingers queryable by name for a while — never offer it.
				if (status === 'DELETE_COMPLETE') continue;

				const outputs = outputsToRecord(stack.Outputs);
				const role = detectStackRole(stackName, outputs);

				discovered.push({
					stackName,
					region,
					status,
					healthy: IMPORTABLE_STATUSES.has(status),
					managed,
					profileTag: tags['cpn:profile'] || undefined,
					outputs,
					parameters: parametersToRecord(stack.Parameters),
					role,
					variantSuffix: deriveVariantSuffix(stackName, role),
				});
			}
		}

		return discovered;
	}

	/** Page through every stack in the client's region via DescribeStacks + NextToken. */
	private async describeAllStacks(client: CloudFormationClient): Promise<Stack[]> {
		const { DescribeStacksCommand } = await awsSdk.cloudFormation();
		const stacks: Stack[] = [];
		let nextToken: string | undefined;

		do {
			const response = await client.send(new DescribeStacksCommand({ NextToken: nextToken }));
			if (response.Stacks) stacks.push(...response.Stacks);
			nextToken = response.NextToken;
		} while (nextToken);

		return stacks;
	}

	async listHostedZones(profile: PublishingProfile): Promise<HostedZoneInfo[]> {
		const { ListHostedZonesCommand } = await awsSdk.route53();
		const client = await this.getRoute53Client(profile);
		const zones: HostedZoneInfo[] = [];
		let marker: string | undefined;

		do {
			const response = await client.send(new ListHostedZonesCommand({
				Marker: marker,
			}));
			for (const zone of response.HostedZones || []) {
				zones.push({
					id: zone.Id!.replace('/hostedzone/', ''),
					name: zone.Name!.replace(/\.$/, ''),
				});
			}
			marker = response.IsTruncated ? response.NextMarker : undefined;
		} while (marker);

		return zones;
	}

	async findHostedZoneForDomain(profile: PublishingProfile, domain: string): Promise<HostedZoneInfo | null> {
		const zones = await this.listHostedZones(profile);
		const domainParts = domain.split('.');

		for (let i = 0; i < domainParts.length - 1; i++) {
			const candidate = domainParts.slice(i).join('.');
			const match = zones.find(z => z.name === candidate);
			if (match) return match;
		}
		return null;
	}

	async createHostedZone(profile: PublishingProfile, domain: string): Promise<HostedZoneInfo> {
		const { CreateHostedZoneCommand } = await awsSdk.route53();
		const client = await this.getRoute53Client(profile);
		const response = await client.send(new CreateHostedZoneCommand({
			Name: domain,
			CallerReference: `cpn-${Date.now()}`,
		}));
		return {
			id: response.HostedZone!.Id!.replace('/hostedzone/', ''),
			name: response.HostedZone!.Name!.replace(/\.$/, ''),
		};
	}

	getStackName(variantName: string, type: 'cert' | 'full' | 'cognito' | 'authedge' | 'password' | 'comment' | 'chat' | 'bootstrap'): string {
		// The bootstrap (Lambda@Edge assets) stack is one-per-account, not
		// per-variant, so it takes no suffix.
		if (type === 'bootstrap') return 'cpn-bootstrap';
		const suffix = variantName || 'default';
		switch (type) {
			case 'cert': return `cpn-cert-${suffix}`;
			case 'cognito': return `cpn-cognito-${suffix}`;
			// Not `cpn-cognito-edge-*`: that would parse as a cognito stack with a
			// variant of `edge-<suffix>` in stack discovery.
			case 'authedge': return `cpn-authedge-${suffix}`;
			case 'password': return `cpn-password-${suffix}`;
			case 'comment': return `cpn-comment-${suffix}`;
			case 'chat': return `cpn-chat-${suffix}`;
			default: return `cpn-${suffix}`;
		}
	}

	/**
	 * Drop every cached client that resolves credentials for `awsProfile`, so the
	 * next call rebuilds a client that re-resolves credentials from disk. Called by
	 * `refreshCredentials` alongside AwsSdkManager.invalidateClients — this manager
	 * keeps its OWN client caches, so a refresh that only cleared AwsSdkManager
	 * would leave a stale client here with memoized (expired) credentials.
	 *
	 * The route53/acm/cfClients maps are keyed by `awsProfile:region` (route53/acm
	 * pin us-east-1, cfClients vary by region), so match the profile as either the
	 * whole key or the `${awsProfile}:` prefix. `profileId` is accepted for a
	 * signature symmetric with AwsSdkManager but the caches are AWS-profile-keyed.
	 */
	invalidateClients(_profileId: string, awsProfile: string): void {
		const matches = (key: string) => key === awsProfile || key.startsWith(`${awsProfile}:`);
		for (const [key, client] of this.cfClients) {
			if (matches(key)) { client.destroy(); this.cfClients.delete(key); }
		}
		for (const [key, client] of this.acmClients) {
			if (matches(key)) { client.destroy(); this.acmClients.delete(key); }
		}
		for (const [key, client] of this.route53Clients) {
			if (matches(key)) { client.destroy(); this.route53Clients.delete(key); }
		}
	}

	dispose(): void {
		for (const client of this.cfClients.values()) client.destroy();
		for (const client of this.acmClients.values()) client.destroy();
		for (const client of this.route53Clients.values()) client.destroy();
		for (const client of this.cloudFrontClients.values()) client.destroy();
		this.cfClients.clear();
		this.acmClients.clear();
		this.route53Clients.clear();
		this.cloudFrontClients.clear();
	}

	/**
	 * Cache-keyed (`${awsProfile}:${region}`) CloudFormation client. The single
	 * source of client construction — the config- and profile-based accessors both
	 * delegate here, and discovery uses it directly with an explicitly-passed
	 * awsProfile (so scanning never reads or mutates profile.awsSettings).
	 */
	private async getCfClient(awsProfile: string, region: string): Promise<CloudFormationClient> {
		const key = `${awsProfile}:${region}`;
		const existing = this.cfClients.get(key);
		if (existing) return existing;

		const { CloudFormationClient } = await awsSdk.cloudFormation();
		const client = new CloudFormationClient({
			region,
			credentials: this.buildCredentialProvider(awsProfile),
		});
		this.cfClients.set(key, client);
		return client;
	}

	private getCloudFormationClient(config: DeploymentConfig, region: string): Promise<CloudFormationClient> {
		return this.getCfClient(config.awsProfile, region);
	}

	private getCloudFormationClientForProfile(profile: PublishingProfile, region?: string): Promise<CloudFormationClient> {
		const resolvedRegion = region || profile.awsSettings!.region;
		return this.getCfClient(profile.awsSettings!.awsProfile, resolvedRegion);
	}

	/** Cache-keyed (by awsProfile) CloudFront client; CloudFront is global. */
	private async getCloudFrontClient(awsProfile: string): Promise<CloudFrontClient> {
		const existing = this.cloudFrontClients.get(awsProfile);
		if (existing) return existing;

		const { CloudFrontClient } = await awsSdk.cloudFront();
		const client = new CloudFrontClient({
			region: 'us-east-1',
			credentials: this.buildCredentialProvider(awsProfile),
		});
		this.cloudFrontClients.set(awsProfile, client);
		return client;
	}

	private async getRoute53Client(profile: PublishingProfile): Promise<Route53Client> {
		const awsProfile = profile.awsSettings!.awsProfile;
		const key = awsProfile;
		const existing = this.route53Clients.get(key);
		if (existing) return existing;

		const { Route53Client } = await awsSdk.route53();
		const client = new Route53Client({
			region: 'us-east-1',
			credentials: this.buildCredentialProvider(awsProfile),
		});
		this.route53Clients.set(key, client);
		return client;
	}

	private async getAcmClient(profile: PublishingProfile): Promise<ACMClient> {
		const awsProfile = profile.awsSettings!.awsProfile;
		const key = awsProfile;
		const existing = this.acmClients.get(key);
		if (existing) return existing;

		const { ACMClient } = await awsSdk.acm();
		const client = new ACMClient({
			region: 'us-east-1',
			credentials: this.buildCredentialProvider(awsProfile),
		});
		this.acmClients.set(key, client);
		return client;
	}

	private buildCredentialProvider(awsProfile: string): AwsCredentialIdentityProvider {
		return buildProfileCredentialProvider(awsProfile);
	}

	private sleep(ms: number): Promise<void> {
		return new Promise(resolve => window.setTimeout(resolve, ms));
	}
}
