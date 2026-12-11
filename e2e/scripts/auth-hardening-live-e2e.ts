#!/usr/bin/env npx tsx
/**
 * Auth hardening — LIVE AWS end-to-end test (opt-in, creates real resources)
 *
 * The sandbox checks for the auth hardening work (PKCE + state sign-in, the
 * hardened JWT verifier, the PBKDF2 password gate, post-quantum TLS):
 *
 *   1. A password site on the PREVIOUS edge code (the unsalted-sha256 gate from
 *      PRE_HARDENING_COMMIT) behind a real CloudFront distribution; the old
 *      `cpn_pw=<sha256>` cookie unlocks it.
 *   2. Settings → Infrastructure → Password gate → Upgrade, through the real
 *      dialog with the password left blank: the stored hash becomes a PBKDF2
 *      verifier and is dropped, the session secret lands in SecretStorage, the
 *      deployed code holds neither the password nor its hash, and the old
 *      cookie no longer unlocks. In headless Chromium: a wrong password shows
 *      the error, the right one unlocks with an HttpOnly 30-day `cpn_ps`
 *      session, a forged session is refused.
 *   3. Upgrade again with the password blank: the session survives. Upgrade
 *      with a new password: the session is revoked, the old password fails,
 *      the new one works.
 *   4. A Cognito pool from PRE_HARDENING_COMMIT (inline callback, no
 *      /auth/login) upgraded with upgradeCognitoGate: the callback moves to the
 *      S3 artifact, /auth/login appears, the profile records loginPath. Then,
 *      against the deployed callback API: /auth/login sets the PKCE cookie;
 *      Cognito accepts the S256 challenge and hands Google sign-in to Google; a
 *      native-user sign-in through the PKCE flow sets cpn_id; the real token
 *      passes the shipped edge verifier and comment authorizer; a stolen code
 *      without its verifier is refused by Cognito; a mismatched state gets 400;
 *      a pre-PKCE link is restarted through /auth/login.
 *   5. A new pool the way the wizard deploys it (assets, create, phase 2), a
 *      PKCE sign-in on it, then Settings' session-length Apply (which now
 *      stages the callback artifact) keeps sign-in working.
 *   6. Post-quantum TLS: the site's *.cloudfront.net endpoint negotiates
 *      X25519MLKEM768 over TLS 1.3 (Homebrew OpenSSL >= 3.5).
 *
 * Google federation itself is not exercised (needs a real Google client and a
 * person); native Cognito users go through the same /auth/login + callback.
 *
 * Usage (sandbox account only):
 *   CPN_LIVE_AWS_PROFILE=random npx tsx e2e/scripts/auth-hardening-live-e2e.ts
 *   CPN_LIVE_AWS_PROFILE=random npx tsx e2e/scripts/auth-hardening-live-e2e.ts --teardown
 *
 * Resource names go to e2e/results/auth-hardening-live-state.json. Lambda@Edge
 * replicas take CloudFront hours to release; teardown reports functions it
 * couldn't delete yet, so re-run --teardown later. The test vault's plugin
 * data.json is snapshotted and restored.
 */

import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import * as https from 'https';
import { chromium } from 'playwright';
import { runTest, type TestContext } from '../lib/test-harness';
import { PROJECT_ROOT, VAULT_PATH, RESULTS_DIR, PLUGIN_ID } from '../lib/test-helpers';
import * as zipModule from '../../src/infrastructure/lambdaZip';
import * as templatesModule from '../../src/infrastructure/templates';

const lambdaZip: typeof import('../../src/infrastructure/lambdaZip') =
	(zipModule as any).buildLambdaZip ? zipModule : (zipModule as any).default;
const templates: any = (templatesModule as any).AUTH_EDGE_BODY ? templatesModule : (templatesModule as any).default;

const AWS_PROFILE = process.env.CPN_LIVE_AWS_PROFILE;
const REGION = 'us-east-1';
// CPN_LIVE_STATE points --teardown at an earlier run's state file.
const STATE_PATH = process.env.CPN_LIVE_STATE || path.join(RESULTS_DIR, 'auth-hardening-live-state.json');
const DATA_JSON = path.join(VAULT_PATH, '.obsidian', 'plugins', PLUGIN_ID, 'data.json');
/** The last commit before the auth hardening (old password gate, inline callback). */
const PRE_HARDENING_COMMIT = 'd2cb8f2';
const OPENSSL = ['/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl'].find((p) => fs.existsSync(p));
const SITE_PASSWORD = 'ah-live correct horse battery';
const NEW_SITE_PASSWORD = 'ah-live a brand new passphrase';
const USER_PASSWORD = 'Ah-E2e-Passw0rd!';
const GOOGLE_ID = 'ah-e2e-fake-client';
const GOOGLE_SECRET = 'ah-e2e-fake-secret';
const SITE_PROFILE = 'ah-site';
const OLD_POOL_PROFILE = 'ah-oldpool';
const NEW_POOL_PROFILE = 'ah-newpool';
const MARKER = 'AH-LIVE-INDEX-OK';

interface LiveState {
	variant: string;
	accountId: string;
	assetsBucket?: string;
	oldEdgeKey?: string;
	passwordStack?: string;
	fullStack?: string;
	siteBucket?: string;
	distributionId?: string;
	oldPoolStack?: string;
	newPoolStack?: string;
	secretId?: string;
}

// ---------------------------------------------------------------------------
// AWS + git helpers (Node side)
// ---------------------------------------------------------------------------

function aws(args: string[], opts: { json?: boolean; allowFail?: boolean } = {}): any {
	try {
		const out = execFileSync('aws', [...args, ...(opts.json === false ? [] : ['--output', 'json'])], {
			env: { ...process.env, AWS_PROFILE, AWS_REGION: REGION, AWS_PAGER: '' },
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024,
		});
		if (opts.json === false) return out;
		return out.trim() ? JSON.parse(out) : {};
	} catch (err: any) {
		if (opts.allowFail) return null;
		throw new Error(`aws ${args.slice(0, 3).join(' ')} failed: ${err.stderr || err.message}`);
	}
}

function stackOutputs(stackName: string): Record<string, string> {
	const d = aws(['cloudformation', 'describe-stacks', '--stack-name', stackName]);
	const out: Record<string, string> = {};
	for (const o of d.Stacks[0].Outputs || []) out[o.OutputKey] = o.OutputValue;
	return out;
}

function stackParam(stackName: string, key: string): string | undefined {
	const d = aws(['cloudformation', 'describe-stacks', '--stack-name', stackName]);
	return (d.Stacks[0].Parameters || []).find((p: any) => p.ParameterKey === key)?.ParameterValue;
}

function saveState(s: LiveState): void {
	fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
	fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}

/** A named export of src/infrastructure/templates.ts as of a commit. */
function oldTemplateExport(name: string): string {
	const src = execFileSync('git', ['show', `${PRE_HARDENING_COMMIT}:src/infrastructure/templates.ts`], { cwd: PROJECT_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
	const m = new RegExp(`export const ${name} = (".*");`).exec(src);
	if (!m) throw new Error(`No ${name} at ${PRE_HARDENING_COMMIT}`);
	return JSON.parse(m[1]);
}

const sha256hex = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');

/** The source of the deployed Lambda function (downloads and unzips its code). */
async function deployedSource(functionName: string): Promise<string> {
	const loc = aws(['lambda', 'get-function', '--function-name', functionName]).Code.Location;
	const zip = Buffer.from(await (await fetch(loc)).arrayBuffer());
	const tmp = path.join(os.tmpdir(), `ah-fn-${crypto.randomBytes(4).toString('hex')}.zip`);
	fs.writeFileSync(tmp, zip);
	try {
		return execFileSync('unzip', ['-p', tmp], { encoding: 'utf8' });
	} finally {
		fs.unlinkSync(tmp);
	}
}

/** Function name inside a versioned ARN (arn:aws:lambda:region:acct:function:NAME:VERSION). */
const fnName = (versionArn: string) => versionArn.split(':')[6];

function waitDistribution(id: string): void {
	aws(['cloudfront', 'wait', 'distribution-deployed', '--id', id], { json: false });
}

function viewerRequestArn(distributionId: string): string {
	const d = aws(['cloudfront', 'get-distribution-config', '--id', distributionId]);
	const items = d.DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations?.Items || [];
	return items.find((i: any) => i.EventType === 'viewer-request')?.LambdaFunctionARN ?? '';
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

interface Got { status: number; auth: string | null; body: string; setCookies: string[]; location: string | null }

async function get(url: string, opts: { cookie?: string; nav?: boolean } = {}): Promise<Got> {
	const r = await fetch(url, {
		headers: {
			...(opts.cookie ? { cookie: opts.cookie } : {}),
			'sec-fetch-mode': opts.nav ? 'navigate' : 'cors',
			'sec-fetch-dest': opts.nav ? 'document' : 'empty',
			'cache-control': 'no-cache',
		},
		redirect: 'manual',
	});
	return { status: r.status, auth: r.headers.get('x-cpn-auth'), body: await r.text(), setCookies: r.headers.getSetCookie(), location: r.headers.get('location') };
}

/** A tiny cookie jar for one origin. */
class Jar {
	private cookies = new Map<string, string>();
	take(res: Response): void {
		for (const c of res.headers.getSetCookie()) {
			const [pair] = c.split(';');
			const eq = pair.indexOf('=');
			this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
		}
	}
	header(): string {
		return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
	}
}

/** Start a sign-in at the deployed /auth/login: the redirect and the cpn_oauth cookie. */
async function startLogin(apiBase: string, ret: string): Promise<{ status: number; location: URL | null; oauth: string; rawCookie: string }> {
	const r = await fetch(`${apiBase}/auth/login?return=${encodeURIComponent(ret)}`, { redirect: 'manual' });
	const rawCookie = r.headers.getSetCookie().find((c) => c.startsWith('cpn_oauth=')) ?? '';
	const loc = r.headers.get('location');
	return { status: r.status, location: loc ? new URL(loc) : null, oauth: rawCookie.split(';')[0], rawCookie };
}

/**
 * Drive the Hosted UI login form for a native user from an authorize URL and
 * return the redirect to the callback (with code + state), unfollowed.
 */
async function hostedUiCode(authorize: URL, email: string): Promise<{ callbackUrl?: string; error?: string }> {
	const jar = new Jar();
	let auth: Response | undefined;
	for (let i = 0; i < 30; i++) {
		try {
			auth = await fetch(authorize, { redirect: 'manual' });
			break;
		} catch {
			await new Promise((r) => setTimeout(r, 10_000));
		}
	}
	if (!auth) return { error: 'Hosted UI unreachable' };
	jar.take(auth);
	const loginLoc = auth.headers.get('location');
	if (auth.status !== 302 || !loginLoc) return { error: `authorize → ${auth.status} ${await auth.text()}` };
	const loginUrl = new URL(loginLoc, authorize.origin).toString();
	const page = await fetch(loginUrl, { headers: { cookie: jar.header() }, redirect: 'manual' });
	jar.take(page);
	const html = await page.text();
	const csrf = /name="_csrf"\s+value="([^"]+)"/.exec(html)?.[1] ?? /value="([^"]+)"\s+name="_csrf"/.exec(html)?.[1];
	if (!csrf) return { error: `no _csrf on login page (${page.status})` };
	const post = await fetch(loginUrl, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: jar.header() },
		body: new URLSearchParams({ _csrf: csrf, username: email, password: USER_PASSWORD, signInSubmitButton: 'Sign in' }).toString(),
		redirect: 'manual',
	});
	const codeLoc = post.headers.get('location') || '';
	if (post.status !== 302 || !codeLoc.includes('code=')) return { error: `login POST → ${post.status} ${codeLoc.slice(0, 160)}` };
	return { callbackUrl: codeLoc };
}

/** The /auth/login redirect, switched from Google to the pool's native users (same PKCE params). */
function nativeAuthorize(location: URL): URL {
	const u = new URL(location.toString());
	u.searchParams.set('identity_provider', 'COGNITO');
	return u;
}

async function callback(url: string, cookie?: string): Promise<Got> {
	const r = await fetch(url, { headers: cookie ? { cookie } : {}, redirect: 'manual' });
	return { status: r.status, auth: null, body: await r.text(), setCookies: r.headers.getSetCookie(), location: r.headers.get('location') };
}

/** Full PKCE sign-in of a native user through the deployed /auth/login + callback. */
async function pkceSignIn(apiBase: string, email: string, ret: string): Promise<{ res?: Got; token?: string; login?: Awaited<ReturnType<typeof startLogin>>; error?: string }> {
	const login = await startLogin(apiBase, ret);
	if (login.status !== 302 || !login.location || !login.oauth) return { error: `/auth/login → ${login.status}` };
	const code = await hostedUiCode(nativeAuthorize(login.location), email);
	if (!code.callbackUrl) return { error: code.error, login };
	const res = await callback(code.callbackUrl, login.oauth);
	const id = res.setCookies.find((c) => c.startsWith('cpn_id=')) ?? '';
	return { res, token: id.slice('cpn_id='.length).split(';')[0] || undefined, login };
}

function describeClient(poolId: string, clientId: string): any {
	return aws(['cognito-idp', 'describe-user-pool-client', '--user-pool-id', poolId, '--client-id', clientId]).UserPoolClient;
}

/** Let native test users sign in on the stack's app client, keeping its token settings. */
function enableNativeSignIn(poolId: string, clientId: string): void {
	const c = describeClient(poolId, clientId);
	const providers = Array.from(new Set([...(c.SupportedIdentityProviders || []), 'COGNITO']));
	const args = ['cognito-idp', 'update-user-pool-client', '--user-pool-id', poolId, '--client-id', clientId,
		'--explicit-auth-flows', 'ALLOW_ADMIN_USER_PASSWORD_AUTH', 'ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH',
		'--supported-identity-providers', ...providers,
		'--allowed-o-auth-flows', ...c.AllowedOAuthFlows, '--allowed-o-auth-scopes', ...c.AllowedOAuthScopes,
		'--allowed-o-auth-flows-user-pool-client', '--callback-urls', ...c.CallbackURLs, '--logout-urls', ...(c.LogoutURLs || c.CallbackURLs)];
	if (c.IdTokenValidity != null) args.push('--id-token-validity', String(c.IdTokenValidity));
	if (c.AccessTokenValidity != null) args.push('--access-token-validity', String(c.AccessTokenValidity));
	if (c.RefreshTokenValidity != null) args.push('--refresh-token-validity', String(c.RefreshTokenValidity));
	if (c.TokenValidityUnits) args.push('--token-validity-units', Object.entries(c.TokenValidityUnits).map(([k, v]) => `${k}=${v}`).join(','));
	aws(args);
}

function ensureUser(poolId: string, email: string): void {
	aws(['cognito-idp', 'admin-create-user', '--user-pool-id', poolId, '--username', email, '--message-action', 'SUPPRESS',
		'--user-attributes', `Name=email,Value=${email}`, 'Name=email_verified,Value=true'], { allowFail: true });
	aws(['cognito-idp', 'admin-set-user-password', '--user-pool-id', poolId, '--username', email, '--password', USER_PASSWORD, '--permanent'], { json: false });
}

/** Run the shipped edge verifier (AUTH_EDGE_BODY) against the real pool JWKS. */
async function edgeVerify(token: string, pool: { region: string; userPoolId: string; clientId: string }): Promise<any> {
	const cfg = { domain: 'https://unused', clientId: pool.clientId, region: pool.region, userPoolId: pool.userPoolId };
	const sandbox: any = { module: { exports: {} }, exports: {}, require: (m: string) => (m === 'crypto' ? crypto : m === 'https' ? https : null), Buffer, Date };
	sandbox.module.exports = sandbox.exports;
	vm.runInNewContext(`const CFG = ${JSON.stringify(cfg)};\n` + templates.AUTH_EDGE_BODY, sandbox);
	return sandbox.verifyIdToken(token);
}

/** Run the shipped inline comment authorizer bundle against the real pool JWKS. */
async function authorizerDecision(token: string, pool: { region: string; userPoolId: string; clientId: string }): Promise<string> {
	const tpl = JSON.parse(templates.COMMENT_STACK_TEMPLATE);
	const fn: any = Object.values(tpl.Resources).find((r: any) => String(r?.Properties?.Code?.ZipFile ?? '').includes('function verifyIdToken'));
	const iss = `https://cognito-idp.${pool.region}.amazonaws.com/${pool.userPoolId}`;
	const sandbox: any = {
		module: { exports: {} }, exports: {}, require: (m: string) => (m === 'crypto' ? crypto : m === 'https' ? https : null), Buffer, Date,
		process: { env: { JWKS_URI: `${iss}/.well-known/jwks.json`, TOKEN_ISS: iss, TOKEN_AUD: pool.clientId } },
	};
	sandbox.module.exports = sandbox.exports;
	vm.runInNewContext(fn.Properties.Code.ZipFile, sandbox);
	const r = await sandbox.exports.handler({ cookies: [`cpn_id=${token}`], routeArn: 'arn:aws:execute-api:us-east-1:1:x/*/POST/api/comments' });
	return r.policyDocument.Statement[0].Effect;
}

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

function emptyVersionedBucket(bucket: string): void {
	aws(['s3', 'rm', `s3://${bucket}`, '--recursive', '--quiet'], { json: false, allowFail: true });
	for (;;) {
		const versions = aws(['s3api', 'list-object-versions', '--bucket', bucket], { allowFail: true });
		const objs = [...(versions?.Versions || []), ...(versions?.DeleteMarkers || [])].map((v: any) => ({ Key: v.Key, VersionId: v.VersionId }));
		if (objs.length === 0) break;
		for (let i = 0; i < objs.length; i += 500) {
			aws(['s3api', 'delete-objects', '--bucket', bucket, '--delete', JSON.stringify({ Objects: objs.slice(i, i + 500), Quiet: true })], { allowFail: true });
		}
	}
}

function teardown(): void {
	if (!fs.existsSync(STATE_PATH)) {
		console.log('No live state recorded; nothing to tear down.');
		return;
	}
	const s: LiveState = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
	const del = (stack?: string) => {
		if (!stack || !aws(['cloudformation', 'describe-stacks', '--stack-name', stack], { allowFail: true })) return;
		console.log(`Deleting ${stack}...`);
		aws(['cloudformation', 'delete-stack', '--stack-name', stack], { json: false });
		aws(['cloudformation', 'wait', 'stack-delete-complete', '--stack-name', stack], { json: false, allowFail: true });
		const status = aws(['cloudformation', 'describe-stacks', '--stack-name', stack], { allowFail: true })?.Stacks?.[0]?.StackStatus;
		if (status === 'DELETE_FAILED') {
			const res = aws(['cloudformation', 'list-stack-resources', '--stack-name', stack]);
			const stuck = (res.StackResourceSummaries || []).filter((r: any) => r.ResourceStatus !== 'DELETE_COMPLETE').map((r: any) => r.LogicalResourceId);
			console.log(`  ${stack} DELETE_FAILED; retaining ${stuck.join(', ')} (deleted below once CloudFront lets go)`);
			aws(['cloudformation', 'delete-stack', '--stack-name', stack, '--retain-resources', ...stuck], { json: false });
			aws(['cloudformation', 'wait', 'stack-delete-complete', '--stack-name', stack], { json: false, allowFail: true });
		}
	};
	if (s.siteBucket) {
		console.log(`Emptying ${s.siteBucket}...`);
		emptyVersionedBucket(s.siteBucket);
	}
	del(s.fullStack);
	if (s.siteBucket) aws(['s3api', 'delete-bucket', '--bucket', s.siteBucket], { json: false, allowFail: true });
	del(s.passwordStack);
	del(s.oldPoolStack);
	del(s.newPoolStack);
	// Edge functions orphaned by the upgrade dialog's force delete, or retained above.
	const leftovers: string[] = [];
	for (const f of aws(['lambda', 'list-functions'], { allowFail: true })?.Functions || []) {
		if (!String(f.FunctionName).includes(s.variant)) continue;
		if (aws(['lambda', 'delete-function', '--function-name', f.FunctionName], { json: false, allowFail: true }) === null) leftovers.push(f.FunctionName);
		else console.log(`Deleted function ${f.FunctionName}`);
	}
	for (const r of aws(['iam', 'list-roles'], { allowFail: true })?.Roles || []) {
		if (!String(r.RoleName).includes(s.variant)) continue;
		for (const p of aws(['iam', 'list-attached-role-policies', '--role-name', r.RoleName], { allowFail: true })?.AttachedPolicies || []) {
			aws(['iam', 'detach-role-policy', '--role-name', r.RoleName, '--policy-arn', p.PolicyArn], { json: false, allowFail: true });
		}
		for (const n of aws(['iam', 'list-role-policies', '--role-name', r.RoleName], { allowFail: true })?.PolicyNames || []) {
			aws(['iam', 'delete-role-policy', '--role-name', r.RoleName, '--policy-name', n], { json: false, allowFail: true });
		}
		if (aws(['iam', 'delete-role', '--role-name', r.RoleName], { json: false, allowFail: true }) !== null) console.log(`Deleted role ${r.RoleName}`);
	}
	if (s.assetsBucket) {
		if (s.oldEdgeKey) aws(['s3', 'rm', `s3://${s.assetsBucket}/${s.oldEdgeKey}`], { json: false, allowFail: true });
		for (const stack of [s.oldPoolStack, s.newPoolStack]) {
			if (stack) aws(['s3', 'rm', `s3://${s.assetsBucket}/access/${stack}/`, '--recursive', '--quiet'], { json: false, allowFail: true });
		}
	}
	if (leftovers.length) {
		console.log(`\nStill replicating (re-run --teardown in a few hours): ${leftovers.join(', ')}`);
	} else {
		fs.unlinkSync(STATE_PATH);
		console.log('\nTeardown complete.');
	}
}

// ---------------------------------------------------------------------------
// Live test
// ---------------------------------------------------------------------------

type Step = (name: string, cond: boolean, detail: string) => void;

async function putProfile(ctx: TestContext, profile: Record<string, unknown>): Promise<void> {
	await ctx.page.evaluate(async ({ pluginId, profile }) => {
		const plugin = (window as any).app.plugins.plugins[pluginId];
		const list = plugin.settings.publishingProfiles as any[];
		const base = list[0];
		const merged = {
			...base, chat: undefined, commenting: undefined, readGate: undefined, cognitoAuth: undefined,
			publicSiteAccessGroups: undefined, accessGroups: undefined, pendingEdgeCleanup: undefined,
			infrastructureState: undefined, homeNotePath: '', excludedDirsRulesVersion: 2, ...profile,
		};
		// Update an existing profile in place: settings tracks profiles by object,
		// so a replacement object would show up as a renamed page beside a tombstone.
		const existing = list.find((p) => p.id === profile.id);
		if (existing) {
			for (const k of Object.keys(existing)) delete existing[k];
			Object.assign(existing, merged);
		} else {
			list.push(merged);
		}
		await plugin.saveSettings();
		// Settings definitions are built once; rebuild so the profile's page exists.
		plugin.settingTab?.refresh?.();
	}, { pluginId: PLUGIN_ID, profile });
}

const awsSettings = (bucketName = '', distributionId = '') => ({
	awsProfile: AWS_PROFILE, region: REGION, bucketName, s3Prefix: '', awsAccountId: '',
	cloudFrontDistributionId: distributionId, cloudFrontInvalidationScheme: 'manual', credentialMode: 'sdk',
	credentialRefreshCommands: '', awsCliPath: '',
});

/**
 * Open Settings → <profile> → Infrastructure, click the Password gate row's
 * Upgrade button, fill the dialog and click Upgrade. Waits for the result
 * notice (the dialog deletes and recreates the edge stack, then re-points the
 * site: several minutes).
 */
async function upgradePasswordGateViaUi(ctx: TestContext, password: string): Promise<{ closed: boolean; notes: string[]; dialog: string[]; error?: string }> {
	return await ctx.page.evaluate(async ({ pluginId, id, password }) => {
		const app = (window as any).app;
		const plugin = app.plugins.plugins[pluginId];
		plugin.openProfileSettings(id);
		const profileName = plugin.settings.publishingProfiles.find((p: any) => p.id === id)?.name;
		for (let i = 0; i < 20; i++) {
			const nav = Array.from(document.querySelectorAll('.modal.mod-settings .setting-item.mod-navigable'))
				.find((r) => r.querySelector('.setting-item-name')?.textContent?.trim() === profileName) as HTMLElement | undefined;
			if (nav) { nav.click(); break; }
			await new Promise((r) => setTimeout(r, 250));
		}
		await new Promise((r) => setTimeout(r, 300));
		(Array.from(document.querySelectorAll('.modal.mod-settings .setting-item.mod-navigable'))
			.find((r) => r.querySelector('.setting-item-name')?.textContent?.trim() === 'Infrastructure') as HTMLElement | undefined)?.click();
		let button: HTMLButtonElement | undefined;
		for (let i = 0; i < 40 && !button; i++) {
			for (const d of Array.from(document.querySelectorAll('.modal.mod-settings details.cpn-settings-section'))) (d as HTMLDetailsElement).open = true;
			const row = Array.from(document.querySelectorAll('.modal.mod-settings .setting-item'))
				.find((s) => s.querySelector('.setting-item-name')?.textContent === 'Password gate');
			button = row?.querySelector('button') as HTMLButtonElement | undefined;
			if (!button) await new Promise((r) => setTimeout(r, 250));
		}
		if (!button) return { closed: false, notes: [], dialog: [], error: 'Password gate row not found' };
		button.click();
		let dialog: HTMLElement | undefined;
		for (let i = 0; i < 40 && !dialog; i++) {
			await new Promise((r) => setTimeout(r, 250));
			dialog = Array.from(document.querySelectorAll('.modal'))
				.find((m) => m.querySelector('.modal-title')?.textContent === 'Upgrade password gate') as HTMLElement | undefined;
		}
		if (!dialog) return { closed: false, notes: [], dialog: [], error: 'Upgrade dialog did not open' };
		// The dialog's notes render after an async SecretStorage check.
		await new Promise((r) => setTimeout(r, 750));
		const dialogText = Array.from(dialog.querySelectorAll('p, .setting-item-description')).map((e) => e.textContent ?? '');
		const pw = dialog.querySelector('input[type="password"]') as HTMLInputElement;
		pw.value = password;
		pw.dispatchEvent(new Event('input', { bubbles: true }));
		const up = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Upgrade') as HTMLButtonElement;
		// Notices from an earlier upgrade can still be on screen: only new ones count.
		const before = new Set(Array.from(document.querySelectorAll('.notice')));
		up.click();
		let notes: string[] = [];
		let closed = false;
		for (let i = 0; i < 2400; i++) {
			notes = Array.from(document.querySelectorAll('.notice')).filter((n) => !before.has(n)).map((n) => n.textContent ?? '');
			// Success closes the dialog; failure leaves it open with an "Upgrade failed" notice.
			closed = !document.body.contains(dialog);
			if (closed || notes.some((n) => n.includes('Upgrade failed'))) break;
			await new Promise((r) => setTimeout(r, 1000));
		}
		await new Promise((r) => setTimeout(r, 500));
		notes = Array.from(document.querySelectorAll('.notice')).filter((n) => !before.has(n)).map((n) => n.textContent ?? '');
		app.setting.close();
		return { closed, notes, dialog: dialogText };
	}, { pluginId: PLUGIN_ID, id: SITE_PROFILE, password }) as any;
}

async function readSiteProfile(ctx: TestContext): Promise<any> {
	return await ctx.page.evaluate(async ({ pluginId, id }) => {
		const plugin = (window as any).app.plugins.plugins[pluginId];
		const raw = await plugin.loadData();
		return raw.publishingProfiles.find((p: any) => p.id === id);
	}, { pluginId: PLUGIN_ID, id: SITE_PROFILE });
}

/** Unlock the site in headless Chromium with `password`. */
async function browserUnlock(base: string, password: string): Promise<{
	unlocked: boolean; errorShown: boolean; ms: number; session?: any; keyCookieLeft: boolean; reloadOk: boolean; dataOk: boolean;
}> {
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.goto(base + '/', { waitUntil: 'load' });
		await page.fill('#p', password);
		const t0 = Date.now();
		await page.click('#b');
		// The page derives the key, sets the cookie and reloads; the edge then
		// either serves the site (via its 302) or the unlock page with the error
		// rendered. Poll, since the reload tears down any in-page wait.
		let unlocked = false;
		let errorShown = false;
		for (let i = 0; i < 240 && !unlocked && !errorShown; i++) {
			await page.waitForTimeout(250);
			try {
				const html = await page.content();
				unlocked = html.includes(MARKER);
				errorShown = !unlocked && html.includes('#e{display:block') && (await page.locator('#e').isVisible());
			} catch {
				// Mid-navigation.
			}
		}
		await page.waitForLoadState('load');
		const ms = Date.now() - t0;
		const cookies = await context.cookies();
		const session = cookies.find((c) => c.name === 'cpn_ps');
		let reloadOk = false;
		let dataOk = false;
		if (unlocked) {
			await page.reload({ waitUntil: 'load' });
			reloadOk = (await page.content()).includes(MARKER);
			dataOk = await page.evaluate(async () => (await fetch('/notes/probe.json', { cache: 'no-store' })).status === 200);
		}
		return { unlocked, errorShown, ms, session, keyCookieLeft: cookies.some((c) => c.name === 'cpn_pwk' && c.value), reloadOk, dataOk };
	} finally {
		await browser.close();
	}
}

async function live(ctx: TestContext): Promise<void> {
	const { page } = ctx;
	const step: Step = (name, cond, detail) => (cond ? ctx.pass(name, detail) : ctx.fail(name, detail));

	const accountId = aws(['sts', 'get-caller-identity']).Account as string;
	const variant = `ahe2e${crypto.randomBytes(3).toString('hex')}`;
	const state: LiveState = { variant, accountId };
	saveState(state);
	const boot = aws(['cloudformation', 'describe-stacks', '--stack-name', 'cpn-bootstrap'], { allowFail: true });
	if (!boot) { ctx.fail('Bootstrap stack', 'cpn-bootstrap is missing in this account; deploy any site once first'); return; }
	state.assetsBucket = stackOutputs('cpn-bootstrap').AssetsBucketNameOutput || `cpn-assets-${accountId}-us-east-1`;
	saveState(state);
	console.log(`  variant: ${variant} (account ${accountId}, assets ${state.assetsBucket})`);
	const LEGACY_HASH = sha256hex(SITE_PASSWORD);

	// --- 1. Password site on the previous edge code ---------------------------------
	console.log('\n[1] Password site on the pre-hardening edge code');
	const oldBody = oldTemplateExport('PASSWORD_EDGE_BODY');
	step('Old edge code is the unsalted-sha256 gate', oldBody.includes('cpn_pw') && !oldBody.includes('cpn_ps'), `${oldBody.length} bytes`);
	const oldZip = Buffer.from(lambdaZip.buildLambdaZip(`const CFG = { hash: ${JSON.stringify(LEGACY_HASH)}, realm: "AH Live" };\n` + oldBody));
	state.oldEdgeKey = `lambda/password-edge/${sha256hex(oldZip)}.zip`;
	saveState(state);
	const zipPath = path.join(os.tmpdir(), `ah-old-edge-${variant}.zip`);
	fs.writeFileSync(zipPath, oldZip);
	aws(['s3', 'cp', zipPath, `s3://${state.assetsBucket}/${state.oldEdgeKey}`, '--quiet'], { json: false });
	fs.unlinkSync(zipPath);
	state.passwordStack = `cpn-password-${variant}`;
	saveState(state);
	const pwTpl = path.join(os.tmpdir(), `ah-pw-${variant}.json`);
	fs.writeFileSync(pwTpl, oldTemplateExport('PASSWORD_AUTH_TEMPLATE'));
	aws(['cloudformation', 'create-stack', '--stack-name', state.passwordStack, '--template-body', `file://${pwTpl}`,
		'--capabilities', 'CAPABILITY_IAM', '--tags', 'Key=cpn:managed,Value=true', `Key=cpn:profile,Value=${SITE_PROFILE}`,
		'--parameters', `ParameterKey=AssetsBucket,ParameterValue=${state.assetsBucket}`, `ParameterKey=AssetsKey,ParameterValue=${state.oldEdgeKey}`,
		`ParameterKey=CodeSha256,ParameterValue=${crypto.createHash('sha256').update(oldZip).digest('base64')}`]);
	aws(['cloudformation', 'wait', 'stack-create-complete', '--stack-name', state.passwordStack], { json: false });
	fs.unlinkSync(pwTpl);
	const oldEdgeArn = stackOutputs(state.passwordStack).EdgeFunctionVersionArn;
	step('Old password edge stack deployed', !!oldEdgeArn, oldEdgeArn);

	await putProfile(ctx, { id: SITE_PROFILE, name: 'AH Site', publishMechanism: 'AWS', awsSettings: awsSettings() });
	const site = await page.evaluate(async ({ pluginId, id, variant, awsProfile, edgeArn }) => {
		const plugin = (window as any).app.plugins.plugins[pluginId];
		const profile = plugin.settings.publishingProfiles.find((p: any) => p.id === id);
		const cfm = plugin.cloudFormationManager;
		try {
			const stackName = await cfm.deployFullStack({
				profileId: id, variantName: variant, s3Prefix: '', customDomain: '', useRoute53: false, hostedZoneId: '',
				hostedZoneName: '', region: 'us-east-1', awsProfile, originAccessMethod: 'oac', authLambdaEdgeArn: edgeArn,
			});
			const status = await cfm.pollStackUntilComplete(stackName, profile, () => {}, 'us-east-1');
			if (status !== 'CREATE_COMPLETE') return { error: `full stack ${status}` };
			const out = await cfm.getStackOutputs(stackName, profile, 'us-east-1');
			return { stackName, ...out };
		} catch (e) {
			return { error: String(e) };
		}
	}, { pluginId: PLUGIN_ID, id: SITE_PROFILE, variant, awsProfile: AWS_PROFILE, edgeArn: oldEdgeArn }) as any;
	if (site.error) { ctx.fail('Site stack deployed', site.error); return; }
	state.fullStack = site.stackName;
	state.siteBucket = site.bucketName;
	state.distributionId = site.distributionId;
	saveState(state);
	const base = `https://${site.distributionDomainName}`;
	// Seed the profile as a pre-hardening wizard run left it: the legacy hash persisted.
	await putProfile(ctx, {
		id: SITE_PROFILE, name: 'AH Site', publishMechanism: 'AWS', awsSettings: awsSettings(site.bucketName, site.distributionId),
		baseUrl: base, readGate: { mode: 'password', passwordHash: LEGACY_HASH },
		infrastructureState: {
			status: 'deployed', fullStackName: site.stackName, useRoute53: false, region: REGION, variantName: variant,
			originAccessMethod: 'oac', authLambdaEdgeArn: oldEdgeArn, readGateMode: 'password',
			passwordAuth: { stackName: state.passwordStack, edgeFunctionVersionArn: oldEdgeArn, passwordHash: LEGACY_HASH },
		},
	});
	const put = (key: string, body: string, type: string) => {
		const f = path.join(os.tmpdir(), `ah-obj-${crypto.randomBytes(3).toString('hex')}`);
		fs.writeFileSync(f, body);
		aws(['s3', 'cp', f, `s3://${site.bucketName}/${key}`, '--content-type', type, '--quiet'], { json: false });
		fs.unlinkSync(f);
	};
	put('index.html', `<!doctype html><html><body><h1>${MARKER}</h1></body></html>`, 'text/html');
	put('notes/probe.json', '{"ok":true}', 'application/json');
	console.log('  waiting for the distribution to deploy...');
	waitDistribution(site.distributionId);
	const oldLocked = await get(`${base}/`, { nav: true });
	step('Old gate: unlock page without a cookie', oldLocked.status === 200 && oldLocked.auth === 'password', `${oldLocked.status} ${oldLocked.auth}`);
	const oldOpen = await get(`${base}/`, { nav: true, cookie: `cpn_pw=${LEGACY_HASH}` });
	step('Old gate: the sha256 cookie unlocks (the weakness being fixed)', oldOpen.status === 200 && oldOpen.body.includes(MARKER), `${oldOpen.status}`);

	// --- 2. Upgrade through the real dialog, password blank ----------------------------
	console.log('\n[2] Settings → Password gate → Upgrade, password left blank');
	const up1 = await upgradePasswordGateViaUi(ctx, '');
	if (up1.error) { ctx.fail('Upgrade dialog', up1.error); return; }
	step('Upgrade dialog explains the old-hash conversion', up1.dialog.some((t) => t.includes('old unsalted password hash')), JSON.stringify(up1.dialog.slice(0, 3)));
	step('Upgrade (blank password) succeeded', up1.closed && up1.notes.some((n) => n.includes('Password gate upgraded successfully')), JSON.stringify(up1.notes));
	const saved1 = await readSiteProfile(ctx);
	const gate1 = saved1?.readGate?.passwordGate;
	step('Upgrade: verifier saved, 600k iterations', /^[0-9a-f]{64}$/.test(gate1?.verifier ?? '') && gate1?.iterations === 600000, JSON.stringify(gate1));
	step('Upgrade: legacy hash dropped from readGate and passwordAuth',
		saved1?.readGate?.passwordHash === undefined && saved1?.infrastructureState?.passwordAuth?.passwordHash === undefined
		&& !JSON.stringify(saved1).includes(LEGACY_HASH), 'no sha256(password) anywhere in the profile');
	step('Upgrade: 30-day sessions recorded', saved1?.readGate?.passwordSessionDays === 30, String(saved1?.readGate?.passwordSessionDays));
	state.secretId = `cpn-pwgate-${sha256hex(SITE_PROFILE).slice(0, 24)}`;
	saveState(state);
	const secret = await page.evaluate((id) => (window as any).app.secretStorage.getSecret(id), state.secretId);
	step('Upgrade: session secret is in SecretStorage, not data.json', /^[0-9a-f]{64}$/.test(secret ?? '') && !fs.readFileSync(DATA_JSON, 'utf8').includes(secret),
		state.secretId);
	const queued = (saved1?.pendingEdgeCleanup ?? []).map((e: any) => e.functionName);
	step('Upgrade: the old edge fn is queued for deletion', queued.includes(fnName(oldEdgeArn)), JSON.stringify(queued));
	const newEdgeArn: string = saved1?.infrastructureState?.authLambdaEdgeArn ?? '';
	step('Upgrade: distribution re-pointed at the new edge version', viewerRequestArn(site.distributionId) === newEdgeArn && newEdgeArn !== oldEdgeArn, newEdgeArn);
	const src1 = await deployedSource(newEdgeArn.split(':').slice(0, 7).join(':'));
	step('Deployed edge code: new gate, verifier baked in, no password or hash',
		src1.includes('cpn_ps') && src1.includes(gate1?.verifier) && !src1.includes(LEGACY_HASH) && !src1.includes(SITE_PASSWORD), `${src1.length} bytes`);
	console.log('  waiting for the distribution to deploy...');
	waitDistribution(site.distributionId);

	const legacyNav = await get(`${base}/`, { nav: true, cookie: `cpn_pw=${LEGACY_HASH}` });
	step('Old sha256 cookie no longer unlocks (navigate → unlock page)', legacyNav.status === 200 && legacyNav.auth === 'password' && !legacyNav.body.includes(MARKER), `${legacyNav.status} ${legacyNav.auth}`);
	step('Unlock page clears the old cookie', legacyNav.setCookies.some((c) => c.startsWith('cpn_pw=;') && /Max-Age=0/.test(c)), JSON.stringify(legacyNav.setCookies));
	const legacyData = await get(`${base}/notes/probe.json`, { cookie: `cpn_pw=${LEGACY_HASH}` });
	step('Old sha256 cookie no longer unlocks (data → 401)', legacyData.status === 401 && legacyData.auth === 'required', `${legacyData.status} ${legacyData.auth}`);

	const wrong = await browserUnlock(base, 'definitely not the password');
	step('Browser: wrong password shows the error, stays locked', !wrong.unlocked && wrong.errorShown && !wrong.session, `${wrong.ms} ms`);
	const right = await browserUnlock(base, SITE_PASSWORD);
	const days = right.session ? (right.session.expires - Date.now() / 1000) / 86400 : 0;
	step('Browser: right password unlocks', right.unlocked && right.reloadOk && right.dataOk, `${right.ms} ms incl. PBKDF2 600k; reload ${right.reloadOk}, data ${right.dataOk}`);
	step('Browser: session cookie HttpOnly, Secure, Lax, ≈ 30 days', !!right.session && right.session.httpOnly && right.session.secure
		&& right.session.sameSite === 'Lax' && Math.abs(days - 30) < 0.1, JSON.stringify({ ...right.session, value: '<redacted>', days: days.toFixed(3) }));
	step('Browser: the short-lived key cookie is gone after unlock', !right.keyCookieLeft, '');
	if (!right.session) return;
	const session1 = `cpn_ps=${right.session.value}`;
	const sessData = await get(`${base}/notes/probe.json`, { cookie: session1 });
	step('Session works for data requests outside the browser', sessData.status === 200, String(sessData.status));
	const [p64, mac] = right.session.value.split('.');
	const claims = JSON.parse(Buffer.from(p64, 'base64url').toString());
	const forged = Buffer.from(JSON.stringify({ ...claims, exp: claims.exp + 365 * 86400 })).toString('base64url');
	const forgedRes = await get(`${base}/notes/probe.json`, { cookie: `cpn_ps=${forged}.${mac}` });
	step('Forged (extended) session refused', forgedRes.status === 401, String(forgedRes.status));

	// --- 3. Redeploy keeps sessions; a password change revokes them ----------------------
	console.log('\n[3] Upgrade again (blank), then change the password');
	const up2 = await upgradePasswordGateViaUi(ctx, '');
	step('Second upgrade (blank) succeeded', up2.closed && !up2.notes.some((n) => n.includes('Upgrade failed')), JSON.stringify(up2.notes));
	waitDistribution(site.distributionId);
	const queued2 = ((await readSiteProfile(ctx))?.pendingEdgeCleanup ?? []).map((e: any) => e.functionName);
	step('Second upgrade: the replaced edge fn is queued too', queued2.includes(fnName(newEdgeArn)) && queued2.length === 2, JSON.stringify(queued2));
	const keep = await get(`${base}/notes/probe.json`, { cookie: session1 });
	step('Redeploy with the same password keeps reader sessions', keep.status === 200, String(keep.status));
	const up3 = await upgradePasswordGateViaUi(ctx, NEW_SITE_PASSWORD);
	step('Upgrade with a new password succeeded', up3.closed && !up3.notes.some((n) => n.includes('Upgrade failed')), JSON.stringify(up3.notes));
	waitDistribution(site.distributionId);
	const revoked = await get(`${base}/notes/probe.json`, { cookie: session1 });
	step('Password change revokes existing sessions', revoked.status === 401, String(revoked.status));
	const oldPw = await browserUnlock(base, SITE_PASSWORD);
	step('Old password no longer unlocks', !oldPw.unlocked && oldPw.errorShown, '');
	const newPw = await browserUnlock(base, NEW_SITE_PASSWORD);
	step('New password unlocks', newPw.unlocked && !!newPw.session, `${newPw.ms} ms`);

	// --- 6 (early, the site is up). Post-quantum TLS on the CloudFront endpoint -----------
	console.log('\n[6] Post-quantum key exchange on the CloudFront endpoint');
	if (!OPENSSL) {
		ctx.fail('PQ probe', 'Homebrew OpenSSL 3.5+ not found');
	} else {
		const host = site.distributionDomainName;
		const probe = (args: string[]) => {
			try {
				return execFileSync(OPENSSL, ['s_client', '-connect', `${host}:443`, '-servername', host, ...args], { input: '', encoding: 'utf8', timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'] });
			} catch (e: any) {
				return String(e.stdout || '') + String(e.stderr || '');
			}
		};
		const pq = probe(['-tls1_3', '-groups', 'X25519MLKEM768:X25519']);
		const group = /Negotiated TLS1\.3 group: (\S+)/.exec(pq)?.[1];
		step('TLS 1.3 client offering ML-KEM gets X25519MLKEM768', group === 'X25519MLKEM768', String(group));
		const v12 = probe(['-tls1_2']);
		step('TLS 1.2 still accepted on the default certificate (CloudFront-managed policy)', /Protocol\s*:\s*TLSv1\.2/.test(v12),
			(/Protocol\s*:\s*\S+/.exec(v12)?.[0] ?? 'no protocol').trim());
	}

	// --- 4. Pre-hardening pool → upgradeCognitoGate → PKCE ---------------------------------
	console.log('\n[4] Pre-hardening Cognito pool, upgraded; PKCE sign-in');
	state.oldPoolStack = `cpn-cognito-${variant}`;
	saveState(state);
	const poolTpl = path.join(os.tmpdir(), `ah-pool-${variant}.json`);
	fs.writeFileSync(poolTpl, oldTemplateExport('COGNITO_AUTH_TEMPLATE'));
	aws(['cloudformation', 'create-stack', '--stack-name', state.oldPoolStack, '--template-body', `file://${poolTpl}`,
		'--capabilities', 'CAPABILITY_IAM', '--tags', 'Key=cpn:managed,Value=true', `Key=cpn:profile,Value=${OLD_POOL_PROFILE}`,
		'--parameters', `ParameterKey=VariantName,ParameterValue=${variant}`,
		`ParameterKey=GoogleClientId,ParameterValue=${GOOGLE_ID}`, `ParameterKey=GoogleClientSecret,ParameterValue=${GOOGLE_SECRET}`,
		`ParameterKey=AuthDomainPrefix,ParameterValue=ahold${crypto.randomBytes(4).toString('hex')}`,
		`ParameterKey=AssetsBucket,ParameterValue=${state.assetsBucket}`, 'ParameterKey=SessionHours,ParameterValue=12']);
	aws(['cloudformation', 'wait', 'stack-create-complete', '--stack-name', state.oldPoolStack], { json: false });
	fs.unlinkSync(poolTpl);
	const old = stackOutputs(state.oldPoolStack);
	const oldApi = `https://${old.CallbackApiDomain}`;
	const noRoute = await fetch(`${oldApi}/auth/login?return=%2F`, { redirect: 'manual' });
	step('Pre-hardening pool has no /auth/login', noRoute.status === 404 && !old.LoginPath, `${noRoute.status}`);
	await putProfile(ctx, {
		id: OLD_POOL_PROFILE, name: 'AH Old Pool', publishMechanism: 'AWS', awsSettings: awsSettings(),
		infrastructureState: {
			status: 'deployed', useRoute53: false, region: REGION, variantName: variant, originAccessMethod: 'oac', readGateMode: 'none',
			cognitoAuth: {
				stackName: state.oldPoolStack, enabled: true, commentIdentity: true, userPoolId: old.UserPoolId,
				userPoolClientId: old.UserPoolClientId, hostedUiDomain: old.HostedUiDomain, jwksUri: old.JwksUri, issuer: old.Issuer,
				edgeFunctionVersionArn: '', callbackApiDomain: old.CallbackApiDomain, sessionHours: 12,
			},
		},
	});
	const upPool = await page.evaluate(async ({ pluginId, id, stack, url }) => {
		const plugin = (window as any).app.plugins.plugins[pluginId];
		const profile = plugin.settings.publishingProfiles.find((p: any) => p.id === id);
		const cfm = plugin.cloudFormationManager;
		try {
			await cfm.upgradeCognitoGate(profile, () => {});
			// Point the app client at the callback API itself so the Hosted UI hands codes to it.
			await cfm.updateCognitoCallbackUrl(stack, url, profile);
			const s = await cfm.pollStackUntilComplete(stack, profile, () => {}, 'us-east-1');
			return { cognito: profile.infrastructureState.cognitoAuth, sync: s };
		} catch (e) {
			return { error: String(e) };
		}
	}, { pluginId: PLUGIN_ID, id: OLD_POOL_PROFILE, stack: state.oldPoolStack, url: `${oldApi}/auth/callback` }) as any;
	if (upPool.error) { ctx.fail('Upgrade Cognito gate', upPool.error); return; }
	const cbKey = stackParam(state.oldPoolStack, 'CallbackAssetsKey') ?? '';
	step('Upgrade: callback now from the S3 artifact', cbKey.startsWith('lambda/auth-callback/'), cbKey);
	step('Upgrade: LoginPath output and profile loginPath', stackOutputs(state.oldPoolStack).LoginPath === '/auth/login' && upPool.cognito.loginPath === '/auth/login',
		String(upPool.cognito.loginPath));
	const cbFn = aws(['cloudformation', 'describe-stack-resource', '--stack-name', state.oldPoolStack, '--logical-resource-id', 'AuthCallbackFn']).StackResourceDetail.PhysicalResourceId;
	const cbSrc = await deployedSource(cbFn);
	step('Deployed callback code has the PKCE route', cbSrc.includes('code_verifier') && cbSrc.includes('cpn_oauth'), `${cbSrc.length} bytes`);
	step('Upgrade: session length kept at 12', stackParam(state.oldPoolStack, 'SessionHours') === '12', String(stackParam(state.oldPoolStack, 'SessionHours')));
	await checkPkce(step, 'Upgraded pool', state.oldPoolStack, oldApi, 12);

	// --- 5. New pool as the wizard deploys it, then session-length Apply -------------------
	console.log('\n[5] New pool via the wizard path, then session-length Apply');
	await putProfile(ctx, { id: NEW_POOL_PROFILE, name: 'AH New Pool', publishMechanism: 'AWS', awsSettings: awsSettings() });
	const variant2 = `${variant}n`;
	state.newPoolStack = `cpn-cognito-${variant2}`;
	saveState(state);
	const created = await page.evaluate(async ({ pluginId, id, variant2, googleId, googleSecret, prefix }) => {
		const plugin = (window as any).app.plugins.plugins[pluginId];
		const profile = plugin.settings.publishingProfiles.find((p: any) => p.id === id);
		const cfm = plugin.cloudFormationManager;
		const config: any = {
			profileId: id, variantName: variant2, awsProfile: profile.awsSettings.awsProfile, region: 'us-east-1', s3Prefix: '',
			customDomain: '', useRoute53: false, hostedZoneId: '', hostedZoneName: '', originAccessMethod: 'oac',
			readGateMode: 'none', commentIdentityEnabled: true, googleClientId: googleId, googleClientSecret: googleSecret,
			authDomainPrefix: prefix, sessionHours: 12,
		};
		try {
			await cfm.prepareCognitoAssets(config, profile, () => {});
			const stack = await cfm.deployCognitoAuthStack(config);
			const s1 = await cfm.pollStackUntilComplete(stack, profile, () => {}, 'us-east-1');
			const out = await cfm.getCognitoAuthOutputs(stack, profile);
			await cfm.updateCognitoAuthStack({ ...config, callbackUrl: `https://${out.callbackApiDomain}/auth/callback` });
			const s2 = await cfm.pollStackUntilComplete(stack, profile, () => {}, 'us-east-1');
			profile.infrastructureState = {
				status: 'deployed', useRoute53: false, region: 'us-east-1', variantName: variant2, originAccessMethod: 'oac', readGateMode: 'none',
				cognitoAuth: {
					stackName: stack, enabled: true, commentIdentity: true, userPoolId: out.userPoolId, userPoolClientId: out.userPoolClientId,
					hostedUiDomain: out.hostedUiDomain, jwksUri: out.jwksUri, issuer: out.issuer, edgeFunctionVersionArn: '',
					callbackApiDomain: out.callbackApiDomain, accessGroupsBucket: out.accessGroupsBucket, accessGroupsKey: out.accessGroupsKey,
					sessionHours: 12, loginPath: out.loginPath || undefined,
				},
			};
			await plugin.saveSettings();
			return { stack, s1, s2, out };
		} catch (e) {
			return { error: String(e) };
		}
	}, { pluginId: PLUGIN_ID, id: NEW_POOL_PROFILE, variant2, googleId: GOOGLE_ID, googleSecret: GOOGLE_SECRET, prefix: `ahnew${crypto.randomBytes(4).toString('hex')}` }) as any;
	if (created.error) { ctx.fail('New pool deploy', created.error); return; }
	step('New pool: created, phase 2 updated, LoginPath output', created.s1 === 'CREATE_COMPLETE' && created.s2 === 'UPDATE_COMPLETE' && created.out.loginPath === '/auth/login',
		`${created.s1} → ${created.s2}, loginPath ${created.out.loginPath}`);
	const newApi = `https://${created.out.callbackApiDomain}`;
	await checkPkce(step, 'New pool', state.newPoolStack, newApi, 12, { quick: true });
	const apply = await page.evaluate(async ({ pluginId, id }) => {
		const plugin = (window as any).app.plugins.plugins[pluginId];
		const profile = plugin.settings.publishingProfiles.find((p: any) => p.id === id);
		try {
			await plugin.cloudFormationManager.updateCognitoSessionLength(profile, 2, () => {});
			return { cognito: profile.infrastructureState.cognitoAuth };
		} catch (e) {
			return { error: String(e) };
		}
	}, { pluginId: PLUGIN_ID, id: NEW_POOL_PROFILE }) as any;
	step('Session-length Apply (stages the callback artifact) succeeded', !apply.error && stackParam(state.newPoolStack, 'SessionHours') === '2'
		&& apply.cognito?.loginPath === '/auth/login', apply.error ?? `SessionHours=${stackParam(state.newPoolStack, 'SessionHours')}`);
	await checkPkce(step, 'After Apply', state.newPoolStack, newApi, 2, { quick: true });
}

/** The PKCE sign-in checks against one deployed pool's callback API. */
async function checkPkce(step: Step, label: string, stack: string, api: string, hours: number, opts: { quick?: boolean } = {}): Promise<void> {
	const out = stackOutputs(stack);
	const pool = { region: REGION, userPoolId: out.UserPoolId, clientId: out.UserPoolClientId };
	enableNativeSignIn(out.UserPoolId, out.UserPoolClientId);
	ensureUser(out.UserPoolId, 'reader@example.com');

	if (!opts.quick) {
		const login = await startLogin(api, '/ah/notes/x?y=1');
		const loc = login.location;
		step(`${label}: /auth/login → Hosted UI with an S256 challenge`, login.status === 302 && !!loc
			&& loc.origin === out.HostedUiDomain && loc.searchParams.get('code_challenge_method') === 'S256'
			&& /^[A-Za-z0-9_-]{43}$/.test(loc.searchParams.get('code_challenge') ?? '') && loc.searchParams.get('identity_provider') === 'Google',
			`${login.status} ${loc?.origin}`);
		step(`${label}: cpn_oauth cookie HttpOnly, Secure, Lax, /auth/, 10 min`,
			/; HttpOnly; Secure; SameSite=Lax; Path=\/auth\/; Max-Age=600$/.test(login.rawCookie), login.rawCookie.replace(/=[^;]+/, '=<redacted>'));
		if (loc) {
			const google = await fetch(loc, { redirect: 'manual' });
			const gl = google.headers.get('location') ?? '';
			step(`${label}: Cognito accepts the PKCE request and hands it to Google`, google.status === 302 && gl.startsWith('https://accounts.google.com/')
				&& gl.includes(`client_id=${GOOGLE_ID}`), `${google.status} ${gl.slice(0, 60)}`);
		}
	}

	const signIn = await pkceSignIn(api, 'reader@example.com', '/ah/notes/x?y=1');
	const idCookie = signIn.res?.setCookies.find((c) => c.startsWith('cpn_id=')) ?? '';
	const maxAge = Number(/;\s*Max-Age=(\d+)/.exec(idCookie)?.[1] ?? NaN);
	step(`${label}: PKCE sign-in sets cpn_id and returns to the saved path`, signIn.res?.status === 302 && signIn.res?.location === '/ah/notes/x?y=1' && !!signIn.token,
		signIn.error ?? `${signIn.res?.status} → ${signIn.res?.location}`);
	step(`${label}: cpn_id Max-Age ≈ ${hours} h`, Math.abs(maxAge - hours * 3600) <= 60, `Max-Age=${maxAge}`);
	step(`${label}: cpn_oauth cleared after sign-in`, !!signIn.res?.setCookies.some((c) => c.startsWith('cpn_oauth=;') && /Max-Age=0/.test(c)), '');
	if (!signIn.token) return;

	const claims = await edgeVerify(signIn.token, pool);
	step(`${label}: real token passes the shipped edge verifier`, claims?.email === 'reader@example.com', String(claims?.email));
	const allow = await authorizerDecision(signIn.token, pool);
	const t = signIn.token.split('.');
	const tampered = [t[0], Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(t[1], 'base64url').toString()), email: 'admin@example.com' })).toString('base64url'), t[2]].join('.');
	const deny = await authorizerDecision(tampered, pool);
	step(`${label}: comment authorizer allows the real token, denies a tampered one`, allow === 'Allow' && deny === 'Deny', `${allow}/${deny}`);
	if (opts.quick) return;

	const jwks = await (await fetch(out.JwksUri)).json() as { keys: any[] };
	const bits = jwks.keys.map((k) => crypto.createPublicKey({ key: k, format: 'jwk' }).asymmetricKeyDetails?.modulusLength);
	step(`${label}: pool JWKS keys meet the verifier's rules`, jwks.keys.every((k, i) => k.kty === 'RSA' && (!k.alg || k.alg === 'RS256') && (!k.use || k.use === 'sig') && (bits[i] ?? 0) >= 2048),
		JSON.stringify(jwks.keys.map((k, i) => ({ kid: k.kid.slice(0, 6), kty: k.kty, alg: k.alg, use: k.use, bits: bits[i] }))));

	// A code minted for sign-in A, presented with sign-in B's cookie and state.
	const a = await startLogin(api, '/a');
	const b = await startLogin(api, '/b');
	const codeA = a.location ? await hostedUiCode(nativeAuthorize(a.location), 'reader@example.com') : { error: 'no login A' };
	if (codeA.callbackUrl && b.location) {
		const u = new URL(codeA.callbackUrl);
		u.searchParams.set('state', b.location.searchParams.get('state') ?? '');
		const stolen = await callback(u.toString(), b.oauth);
		step(`${label}: stolen code without its verifier is refused by Cognito`, stolen.status === 502 && /Token exchange failed/.test(stolen.body)
			&& !stolen.setCookies.some((c) => c.startsWith('cpn_id=')), `${stolen.status} ${stolen.body}`);
		const mismatch = await callback(codeA.callbackUrl, b.oauth);
		step(`${label}: state that doesn't match the cookie → 400`, mismatch.status === 400 && !mismatch.setCookies.some((c) => c.startsWith('cpn_id=')), `${mismatch.status}`);
	} else {
		step(`${label}: stolen-code setup`, false, codeA.error ?? 'no login B');
	}
	const legacy = await callback(`${api}/auth/callback?code=whatever&state=${encodeURIComponent('/ah/legacy')}`);
	step(`${label}: pre-PKCE link is restarted through /auth/login`, legacy.status === 302 && legacy.location === '/auth/login?return=%2Fah%2Flegacy', `${legacy.status} ${legacy.location}`);
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

if (!AWS_PROFILE) {
	console.error('Set CPN_LIVE_AWS_PROFILE to a sandbox AWS CLI profile to run this live test.');
	process.exit(2);
}
if (AWS_PROFILE === 'notes') {
	console.error('Refusing to run against the `notes` profile (the real site). Use the `random` sandbox.');
	process.exit(2);
}

if (process.argv.includes('--teardown')) {
	teardown();
} else {
	const snapshot = fs.readFileSync(DATA_JSON, 'utf8');
	runTest({ name: 'auth-hardening-live', launchTimeout: 60_000 }, async (ctx) => {
		await ctx.page.waitForTimeout(5_000);
		try {
			await live(ctx);
		} catch (err) {
			ctx.fail('Live run', `aborted: ${err instanceof Error ? err.stack || err.message : String(err)}`);
		} finally {
			const s: LiveState | undefined = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : undefined;
			await ctx.page.evaluate(async ({ pluginId, snap, secretId }) => {
				(window as any).app.setting?.close?.();
				if (secretId) (window as any).app.secretStorage.setSecret(secretId, '');
				const plugin = (window as any).app.plugins.plugins[pluginId];
				plugin.settings = JSON.parse(snap);
				await plugin.saveSettings();
			}, { pluginId: PLUGIN_ID, snap: snapshot, secretId: s?.secretId }).catch(() => {});
			fs.writeFileSync(DATA_JSON, snapshot);
			console.log(`\n  Live resources recorded in ${STATE_PATH}; run with --teardown to remove them.`);
		}
	});
}
