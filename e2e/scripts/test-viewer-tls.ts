#!/usr/bin/env npx tsx
/**
 * Viewer TLS Policy Unit Test
 *
 * The plugin side of the site stack's MinimumProtocolVersion parameter:
 *   1. New sites: deployFullStack's create path passes TLSv1.3_2025 unless
 *      the wizard chose another policy.
 *   2. Existing sites never change on their own: a wizard re-run (update path)
 *      and other targeted updates inherit the deployed value, and a stack that
 *      predates the parameter gets the legacy TLSv1.2_2021, not the new default.
 *   3. updateViewerTlsPolicy (the Settings Apply button): sends the policy,
 *      inherits everything else, polls, persists; refuses imported stacks,
 *      sites on the default certificate, unknown policies and failed updates.
 *
 * No AWS calls: a fake CloudFormation client is installed in the manager's
 * client cache, and the stack has no DistributionID output, so the live-domain
 * guard has nothing to read (its logic is covered by test-domain-drift.ts).
 *
 * Run: npx tsx e2e/scripts/test-viewer-tls.ts
 */

import * as cfmModule from '../../src/infrastructure/cloudFormationManager';

const CloudFormationManager: any =
	(cfmModule as any).CloudFormationManager ?? (cfmModule as any).default?.CloudFormationManager;

const failures: string[] = [];
let checks = 0;
function check(cond: boolean, msg: string): void {
	checks++;
	if (!cond) failures.push(msg);
}

type Param = { ParameterKey: string; ParameterValue?: string; UsePreviousValue?: boolean };
const param = (list: Param[] | undefined, key: string) => list?.find(p => p.ParameterKey === key);

const AWS_PROFILE = 'fake';
const REGION = 'us-west-2';
const CERT = 'arn:aws:acm:us-east-1:111122223333:certificate/abc';

/** A site deployed before MinimumProtocolVersion existed. */
const OLD_KEYS = [
	'VariantName', 'S3Prefix', 'CustomDomain', 'CertificateArn', 'UseRoute53', 'HostedZoneId',
	'HostedZoneName', 'AuthLambdaEdgeArn', 'CallbackApiDomainName', 'CommentBucketDomainName',
	'CommentApiDomainName',
];
const NEW_KEYS = [...OLD_KEYS, 'ChatFunctionUrlDomainName', 'AdditionalAliases', 'MinimumProtocolVersion', 'NoncurrentVersionDays'];

interface FakeStack { status?: string; keys: string[]; noUpdates?: boolean }

class FakeCf {
	sent: { name: string; input: any }[] = [];
	constructor(public stack: FakeStack) {}
	async send(cmd: any): Promise<any> {
		const name: string = cmd.constructor.name;
		this.sent.push({ name, input: cmd.input });
		switch (name) {
			case 'DescribeStacksCommand':
				if (!this.stack.status) throw new Error(`Stack with id ${cmd.input.StackName} does not exist`);
				return { Stacks: [{ StackStatus: this.stack.status, Parameters: this.stack.keys.map(k => ({ ParameterKey: k, ParameterValue: 'x' })), Outputs: [] }] };
			case 'UpdateStackCommand':
				if (this.stack.noUpdates) throw new Error('No updates are to be performed.');
				return {};
			case 'CreateStackCommand':
				return {};
			default:
				throw new Error(`unexpected command ${name}`);
		}
	}
	last(name: string): any {
		return [...this.sent].reverse().find(s => s.name === name)?.input;
	}
}

function makeProfile(extra: Record<string, unknown> = {}): any {
	return {
		id: 'p1',
		name: 'P1',
		awsSettings: { awsProfile: AWS_PROFILE, region: REGION },
		infrastructureState: {
			status: 'deployed', region: REGION, variantName: '', useRoute53: false,
			originAccessMethod: 'oac', fullStackName: 'cpn-default', customDomain: 'notes.example.com',
			certificateArn: CERT, ...extra,
		},
	};
}

function makeManager(stack: FakeStack, profile: any, pollStatus = 'UPDATE_COMPLETE') {
	const saves: number[] = [];
	const plugin = {
		settings: { publishingProfiles: profile ? [profile] : [] },
		saveSettings: async () => { saves.push(Date.now()); },
	};
	const cfm = new CloudFormationManager(plugin);
	const cf = new FakeCf(stack);
	cfm.cfClients.set(`${AWS_PROFILE}:${REGION}`, cf);
	cfm.pollStackUntilComplete = async () => pollStatus;
	return { cfm, cf, saves };
}

async function rejects(fn: () => Promise<unknown>, pattern: RegExp, msg: string): Promise<void> {
	try {
		await fn();
		check(false, `${msg}: expected an error`);
	} catch (err) {
		check(pattern.test(String((err as Error)?.message ?? err)), `${msg}: wrong error ${String(err)}`);
	}
}

const siteConfig = (extra: Record<string, unknown> = {}) => ({
	profileId: 'p1', variantName: '', awsProfile: AWS_PROFILE, region: REGION, s3Prefix: '',
	customDomain: 'notes.example.com', certificateArn: CERT, useRoute53: false, hostedZoneId: '', hostedZoneName: '',
	originAccessMethod: 'oac', ...extra,
});

async function main(): Promise<void> {
	// 1. New sites.
	{
		const { cfm, cf } = makeManager({ status: undefined, keys: [] }, makeProfile());
		await cfm.deployFullStack(siteConfig());
		check(param(cf.last('CreateStackCommand')?.Parameters, 'MinimumProtocolVersion')?.ParameterValue === 'TLSv1.3_2025', 'new site: TLS 1.3 only');
	}
	{
		const { cfm, cf } = makeManager({ status: undefined, keys: [] }, makeProfile());
		await cfm.deployFullStack(siteConfig({ minimumProtocolVersion: 'TLSv1.2_2025' }));
		check(param(cf.last('CreateStackCommand')?.Parameters, 'MinimumProtocolVersion')?.ParameterValue === 'TLSv1.2_2025', 'new site: wizard choice');
	}

	// 2. Existing sites keep their policy.
	{
		const { cfm, cf } = makeManager({ status: 'UPDATE_COMPLETE', keys: NEW_KEYS }, makeProfile());
		await cfm.deployFullStack(siteConfig({ minimumProtocolVersion: 'TLSv1.3_2025' }));
		check(param(cf.last('UpdateStackCommand')?.Parameters, 'MinimumProtocolVersion')?.UsePreviousValue === true, 'wizard re-run: inherits the deployed policy');
	}
	{
		const { cfm, cf } = makeManager({ status: 'UPDATE_COMPLETE', keys: OLD_KEYS }, makeProfile());
		await cfm.deployFullStack(siteConfig());
		const p = param(cf.last('UpdateStackCommand')?.Parameters, 'MinimumProtocolVersion');
		check(p?.ParameterValue === 'TLSv1.2_2021', `wizard re-run on a pre-parameter stack: legacy TLSv1.2_2021, got ${JSON.stringify(p)}`);
	}
	{
		const { cfm, cf } = makeManager({ status: 'UPDATE_COMPLETE', keys: NEW_KEYS }, makeProfile());
		await cfm.updateFullStackAuthLambda('cpn-default', 'oac', 'arn:aws:lambda:us-east-1:1:function:f:1', makeProfile(), REGION);
		check(param(cf.last('UpdateStackCommand')?.Parameters, 'MinimumProtocolVersion')?.UsePreviousValue === true, 'auth-lambda update: inherits the policy');
	}

	// 3. The Apply button.
	{
		const profile = makeProfile();
		const { cfm, cf, saves } = makeManager({ status: 'UPDATE_COMPLETE', keys: NEW_KEYS }, profile);
		await cfm.updateViewerTlsPolicy(profile, 'TLSv1.3_2025');
		const input = cf.last('UpdateStackCommand');
		check(param(input?.Parameters, 'MinimumProtocolVersion')?.ParameterValue === 'TLSv1.3_2025', 'apply: sends the policy');
		const others = (input?.Parameters ?? []).filter((p: Param) => p.ParameterKey !== 'MinimumProtocolVersion');
		check(others.length === NEW_KEYS.length - 1 && others.every((p: Param) => p.UsePreviousValue === true), 'apply: everything else inherited');
		check(typeof input?.TemplateBody === 'string' && input.TemplateBody.includes('MinimumProtocolVersion'), 'apply: sends the current template');
		check(profile.infrastructureState.minimumProtocolVersion === 'TLSv1.3_2025' && saves.length === 1, 'apply: persisted');
	}
	{
		const profile = makeProfile();
		const { cfm, cf } = makeManager({ status: 'UPDATE_COMPLETE', keys: OLD_KEYS }, profile);
		await cfm.updateViewerTlsPolicy(profile, 'TLSv1.2_2025');
		check(param(cf.last('UpdateStackCommand')?.Parameters, 'MinimumProtocolVersion')?.ParameterValue === 'TLSv1.2_2025', 'apply on a pre-parameter stack: explicit policy');
		check(param(cf.last('UpdateStackCommand')?.Parameters, 'NoncurrentVersionDays')?.ParameterValue === '0', 'apply on a pre-parameter stack: cleanup rule stays off');
	}
	{
		const profile = makeProfile();
		const { cfm, saves } = makeManager({ status: 'UPDATE_COMPLETE', keys: NEW_KEYS, noUpdates: true }, profile);
		await cfm.updateViewerTlsPolicy(profile, 'TLSv1.3_2025');
		check(profile.infrastructureState.minimumProtocolVersion === 'TLSv1.3_2025' && saves.length === 1, 'apply with no changes: still persisted');
	}
	{
		const profile = makeProfile({ minimumProtocolVersion: 'TLSv1.2_2021' });
		const { cfm } = makeManager({ status: 'UPDATE_COMPLETE', keys: NEW_KEYS }, profile, 'UPDATE_ROLLBACK_COMPLETE');
		await rejects(() => cfm.updateViewerTlsPolicy(profile, 'TLSv1.3_2025'), /UPDATE_ROLLBACK_COMPLETE/, 'rolled-back apply');
		check(profile.infrastructureState.minimumProtocolVersion === 'TLSv1.2_2021', 'rolled-back apply persists nothing');
	}
	for (const [what, extra, policy, pattern] of [
		['imported stack', { imported: true }, 'TLSv1.3_2025', /CDK/],
		['default certificate', { certificateArn: undefined }, 'TLSv1.3_2025', /default certificate/],
		['no site stack', { fullStackName: undefined }, 'TLSv1.3_2025', /no deployed site stack/],
		['unknown policy', {}, 'TLSv1.2_2019', /Unsupported TLS policy/],
	] as [string, Record<string, unknown>, string, RegExp][]) {
		const profile = makeProfile(extra);
		const { cfm, cf } = makeManager({ status: 'UPDATE_COMPLETE', keys: NEW_KEYS }, profile);
		await rejects(() => cfm.updateViewerTlsPolicy(profile, policy), pattern, `apply refused: ${what}`);
		check(!cf.last('UpdateStackCommand'), `${what}: no UpdateStack sent`);
	}

	if (failures.length === 0) {
		console.log(`All ${checks} viewer-tls checks passed.`);
		process.exit(0);
	}
	console.log(`${failures.length}/${checks} viewer-tls check(s) FAILED:`);
	for (const f of failures) console.log('  - ' + f);
	process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
