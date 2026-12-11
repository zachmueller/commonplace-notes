#!/usr/bin/env npx tsx
/**
 * Password Gate Rebuild Unit Test (orphaned Lambda@Edge cleanup)
 *
 * CloudFormationManager.recreatePasswordAuthStack, which the Upgrade password
 * gate dialog runs: delete cpn-password-<variant>, recreate it, return the new
 * version ARN. The old stack's edge fn is still replicated (the site uses it
 * until the dialog re-points the distribution), so the plain delete fails and
 * forceDeleteStack orphans the function and role. They must land in
 * profile.pendingEdgeCleanup (saved before the recreate, so a failed recreate
 * can't lose them), where the existing load-time sweep / Danger Zone button
 * deletes them once CloudFront releases the replicas.
 *
 *   1. Replicated old edge fn: one pending entry with the function, role,
 *      stack and region; earlier entries kept; saved before the new stack deploys.
 *   2. A clean delete (no replicas): nothing queued.
 *   3. No existing stack: nothing queued, the stack is still created.
 *   4. The recreate fails: an error, and the orphan stays queued.
 *   5. Repeated upgrades queue one entry each.
 *
 * No AWS calls: fake CloudFormation client in the manager's cache, polling and
 * the S3/packaging side of deployPasswordAuthStack stubbed.
 *
 * Run: npx tsx e2e/scripts/test-password-gate-rebuild.ts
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

const AWS_PROFILE = 'fake';
const STACK = 'cpn-password-v1';

type Scenario = 'replicated' | 'clean' | 'missing';

class FakeCf {
	sent: { name: string; input: any }[] = [];
	generation = 0;
	constructor(public scenario: Scenario) {}
	async send(cmd: any): Promise<any> {
		const name: string = cmd.constructor.name;
		this.sent.push({ name, input: cmd.input });
		switch (name) {
			case 'DeleteStackCommand':
				return {};
			case 'ListStackResourcesCommand':
				this.generation++;
				return {
					StackResourceSummaries: [
						{ LogicalResourceId: 'EdgeFnRole', PhysicalResourceId: `${STACK}-EdgeFnRole-gen${this.generation}`, ResourceType: 'AWS::IAM::Role', ResourceStatus: 'DELETE_COMPLETE' },
						{ LogicalResourceId: 'PasswordEdgeFn', PhysicalResourceId: `${STACK}-PasswordEdgeFn-gen${this.generation}`, ResourceType: 'AWS::Lambda::Function', ResourceStatus: 'DELETE_FAILED' },
						{ LogicalResourceId: 'PasswordEdgeFnVersion', PhysicalResourceId: 'arn:v', ResourceType: 'AWS::Lambda::Version', ResourceStatus: 'DELETE_FAILED' },
					],
				};
			default:
				throw new Error(`unexpected command ${name}`);
		}
	}
	deletes(): any[] {
		return this.sent.filter((s) => s.name === 'DeleteStackCommand').map((s) => s.input);
	}
}

function makeProfile(pending?: any[]): any {
	return {
		id: 'p1',
		name: 'P1',
		awsSettings: { awsProfile: AWS_PROFILE, region: 'us-west-2' },
		pendingEdgeCleanup: pending,
		infrastructureState: { status: 'deployed', region: 'us-west-2', variantName: 'v1', fullStackName: 'cpn-v1', readGateMode: 'password' },
	};
}

function makeManager(scenario: Scenario, profile: any, createStatus = 'CREATE_COMPLETE') {
	const saves: string[] = [];
	const order: string[] = [];
	const plugin = {
		settings: { publishingProfiles: [profile] },
		saveSettings: async () => { saves.push(JSON.stringify(profile.pendingEdgeCleanup ?? null)); order.push('save'); },
	};
	const cfm = new CloudFormationManager(plugin);
	const cf = new FakeCf(scenario);
	cfm.cfClients.set(`${AWS_PROFILE}:us-east-1`, cf);
	// The stack's terminal status after each DeleteStack.
	cfm.pollStackUntilCompleteByClient = async () => {
		const deletes = cf.deletes();
		const last = deletes[deletes.length - 1];
		if (cf.scenario === 'missing') throw new Error(`Stack with id ${STACK} does not exist`);
		if (cf.scenario === 'replicated' && last?.DeletionMode !== 'FORCE_DELETE_STACK') return 'DELETE_FAILED';
		throw new Error(`Stack with id ${STACK} does not exist`);
	};
	cfm.deployPasswordAuthStack = async (config: any) => { order.push('deploy'); return `cpn-password-${config.variantName}`; };
	cfm.pollStackUntilComplete = async () => createStatus;
	cfm.getPasswordAuthOutputs = async () => ({ edgeFunctionVersionArn: 'arn:aws:lambda:us-east-1:1:function:new:1' });
	return { cfm, cf, saves, order };
}

const config = { profileId: 'p1', variantName: 'v1', awsProfile: AWS_PROFILE, region: 'us-west-2', originAccessMethod: 'oac' };

async function main(): Promise<void> {
	// 1. Replicated old edge fn.
	{
		const earlier = { stackName: 'cpn-cognito-v1', region: 'us-east-1', functionName: 'older-fn', orphanedAt: 1 };
		const profile = makeProfile([earlier]);
		const { cfm, cf, saves, order } = makeManager('replicated', profile);
		const r = await cfm.recreatePasswordAuthStack(config, profile);
		check(r.stackName === STACK && r.edgeFunctionVersionArn.endsWith(':new:1') && r.orphaned === 1, `returns the new stack/version, 1 orphan (${JSON.stringify(r)})`);
		check(cf.deletes().length === 2 && cf.deletes()[1].DeletionMode === 'FORCE_DELETE_STACK', 'plain delete, then force delete');
		const pending = profile.pendingEdgeCleanup ?? [];
		check(pending.length === 2 && pending[0] === earlier, 'earlier pending entries kept');
		const entry = pending[1];
		check(entry?.stackName === STACK && entry?.region === 'us-east-1'
			&& entry?.functionName === `${STACK}-PasswordEdgeFn-gen1` && entry?.roleName === `${STACK}-EdgeFnRole-gen1`
			&& typeof entry?.orphanedAt === 'number', `orphan queued with function, role, stack, region (${JSON.stringify(entry)})`);
		check(order.indexOf('save') > -1 && order.indexOf('save') < order.indexOf('deploy'), `queued and saved before the new stack deploys (${order.join(' → ')})`);
		check(saves.length === 1 && saves[0].includes('PasswordEdgeFn-gen1'), 'the save carries the orphan');
	}

	// 2. Clean delete.
	{
		const profile = makeProfile();
		const { cfm, cf, saves } = makeManager('clean', profile);
		const r = await cfm.recreatePasswordAuthStack(config, profile);
		check(r.orphaned === 0 && profile.pendingEdgeCleanup === undefined && saves.length === 0, 'clean delete: nothing queued, nothing saved');
		check(cf.deletes().length === 1, 'clean delete: no force delete');
	}

	// 3. No existing stack.
	{
		const profile = makeProfile();
		const { cfm, order } = makeManager('missing', profile);
		const r = await cfm.recreatePasswordAuthStack(config, profile);
		check(r.orphaned === 0 && profile.pendingEdgeCleanup === undefined && order.includes('deploy'), 'missing stack: created, nothing queued');
	}

	// 4. Recreate fails after the orphaning.
	{
		const profile = makeProfile();
		const { cfm } = makeManager('replicated', profile, 'ROLLBACK_COMPLETE');
		let error = '';
		try { await cfm.recreatePasswordAuthStack(config, profile); } catch (e) { error = String(e); }
		check(/ROLLBACK_COMPLETE/.test(error), `failed recreate throws (${error})`);
		check(profile.pendingEdgeCleanup?.length === 1, 'failed recreate keeps the orphan queued');
	}

	// 5. Repeated upgrades.
	{
		const profile = makeProfile();
		const { cfm } = makeManager('replicated', profile);
		await cfm.recreatePasswordAuthStack(config, profile);
		await cfm.recreatePasswordAuthStack(config, profile);
		await cfm.recreatePasswordAuthStack(config, profile);
		const names = (profile.pendingEdgeCleanup ?? []).map((e: any) => e.functionName);
		check(names.length === 3 && new Set(names).size === 3, `three upgrades queue three functions (${names.join(', ')})`);
	}

	if (failures.length === 0) {
		console.log(`All ${checks} password-gate rebuild checks passed.`);
		process.exit(0);
	}
	console.log(`${failures.length}/${checks} password-gate rebuild check(s) FAILED:`);
	for (const f of failures) console.log('  - ' + f);
	process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
