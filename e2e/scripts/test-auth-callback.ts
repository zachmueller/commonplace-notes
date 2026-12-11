#!/usr/bin/env npx tsx
/**
 * OAuth Sign-in + Callback Lambda Test (PKCE, state, cookie lifetime)
 *
 * Runs the shipped AUTH_CALLBACK_BODY (the S3-asset code of AuthCallbackFn in
 * COGNITO_AUTH_TEMPLATE) in a Node vm with a stubbed `https` token endpoint.
 *
 * GET /auth/login:
 *   - sets an HttpOnly `cpn_oauth` cookie (state.verifier.return) on /auth/
 *   - 302s to the Hosted UI with state, an S256 challenge of the verifier,
 *     identity_provider=Google and the registered redirect_uri
 *   - clamps open-redirect return paths to `/`; accepts `state=` for older SPAs
 *
 * GET /auth/callback:
 *   - matching state: exchanges the code WITH the PKCE verifier, sets `cpn_id`
 *     (Max-Age = token exp - now, floored at 0, 3600 fallback), clears
 *     `cpn_oauth`, 302s to the saved return path
 *   - mismatched state, or a random state with no cookie: 400, no exchange
 *   - no cookie + path-shaped state (a pre-PKCE link): 302 to /auth/login,
 *     no exchange
 *
 * Run: npx tsx e2e/scripts/test-auth-callback.ts
 */

import * as vm from 'vm';
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import * as templatesModule from '../../src/infrastructure/templates';

const templates: any =
	(templatesModule as any).AUTH_CALLBACK_BODY !== undefined ? templatesModule : (templatesModule as any).default;
const BODY: string = templates.AUTH_CALLBACK_BODY;

const failures: string[] = [];
let checks = 0;
function check(cond: boolean, msg: string): void {
	checks++;
	if (!cond) failures.push(msg);
}

const b64url = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const jwt = (payload: unknown) => `${b64url({ alg: 'RS256', kid: 'k' })}.${b64url(payload)}.sig`;

/** Token-endpoint request bodies the stub received. */
let exchanges: URLSearchParams[] = [];

/** Load the handler with a token endpoint that returns `idToken`. */
function load(idToken = jwt({ sub: 'u', exp: Math.floor(Date.now() / 1000) + 3600 })) {
	const https = {
		request: (_url: unknown, _opts: unknown, cb: (res: any) => void) => {
			const req = new EventEmitter() as any;
			let sent = '';
			req.write = (d: string) => { sent += d; };
			req.end = () => {
				exchanges.push(new URLSearchParams(sent));
				const res = new EventEmitter() as any;
				res.statusCode = 200;
				cb(res);
				res.emit('data', JSON.stringify({ id_token: idToken, access_token: 'a', expires_in: 3600 }));
				res.emit('end');
			};
			return req;
		},
	};
	const sandbox: any = {
		module: { exports: {} },
		exports: {},
		require: (m: string) => {
			if (m === 'https') return https;
			if (m === 'crypto') return crypto;
			throw new Error(`unexpected require(${m})`);
		},
		process: { env: { COGNITO_DOMAIN: 'https://auth.example', CLIENT_ID: 'c', CLIENT_SECRET: 's', REDIRECT_URI: 'https://site/auth/callback' } },
		Buffer,
		URL,
		URLSearchParams,
		Date,
		JSON,
		Math,
		console: { log: () => {}, warn: () => {} },
	};
	sandbox.module.exports = sandbox.exports;
	vm.runInNewContext(BODY, sandbox, { filename: 'auth-callback.js' });
	return sandbox.exports.handler as (e: any) => Promise<any>;
}

/** An API Gateway HTTP API (payload 2.0) event. */
function event(rawPath: string, query: Record<string, string>, cookies?: string[]) {
	return { rawPath, queryStringParameters: query, headers: { host: 'site' }, cookies };
}

const cookieNamed = (res: any, name: string): string =>
	(res.cookies || []).find((c: string) => c.startsWith(name + '=')) ?? '';
const maxAge = (cookie: string): number | null => {
	const m = /;\s*Max-Age=(-?\d+)/.exec(cookie);
	return m ? Number(m[1]) : null;
};

/** Start a sign-in and return the pieces the browser would carry back. */
async function startLogin(handler: (e: any) => Promise<any>, query: Record<string, string>) {
	const res = await handler(event('/auth/login', query));
	const cookie = cookieNamed(res, 'cpn_oauth');
	const value = cookie.slice('cpn_oauth='.length).split(';')[0];
	const [state, verifier, ret] = value.split('.');
	const location = new URL(res.headers?.Location ?? 'https://invalid/');
	return { res, cookie, value, state, verifier, ret, location };
}

async function main(): Promise<void> {
	check(typeof BODY === 'string' && BODY.length > 0, 'AUTH_CALLBACK_BODY is exported');

	// ---- /auth/login ------------------------------------------------------
	{
		exchanges = [];
		const handler = load();
		const { res, cookie, state, verifier, ret, location } = await startLogin(handler, { return: '/notes/x?y=1' });
		check(res.statusCode === 302, `login → 302 (got ${res.statusCode})`);
		check(location.origin + location.pathname === 'https://auth.example/oauth2/authorize', `login → Hosted UI authorize (got ${location})`);
		check(location.searchParams.get('state') === state && /^[A-Za-z0-9_-]{22}$/.test(state), 'login: random state in URL and cookie');
		check(/^[A-Za-z0-9_-]{43}$/.test(verifier), 'login: 32-byte base64url verifier');
		const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
		check(location.searchParams.get('code_challenge') === challenge, 'login: code_challenge = S256(verifier)');
		check(location.searchParams.get('code_challenge_method') === 'S256', 'login: S256 method');
		check(location.searchParams.get('identity_provider') === 'Google', 'login: Google IdP');
		check(location.searchParams.get('redirect_uri') === 'https://site/auth/callback', 'login: registered redirect_uri');
		check(location.searchParams.get('scope') === 'openid email profile', 'login: scope');
		check(!location.searchParams.has('code_verifier') && !location.toString().includes(verifier), 'login: verifier never leaves the cookie');
		check(/; HttpOnly; Secure; SameSite=Lax; Path=\/auth\/; Max-Age=600$/.test(cookie), `login: cookie attributes (${cookie})`);
		check(Buffer.from(ret, 'base64url').toString() === '/notes/x?y=1', 'login: return path saved in the cookie');
		check(exchanges.length === 0, 'login: no token exchange');

		const second = await startLogin(handler, { return: '/' });
		check(second.state !== state && second.verifier !== verifier, 'login: fresh state and verifier per sign-in');
	}
	for (const [what, query, expected] of [
		['protocol-relative', { return: '//evil.example' }, '/'],
		['backslash', { return: '/\\evil.example' }, '/'],
		['absolute URL', { return: 'https://evil.example' }, '/'],
		['legacy state= param', { state: encodeURIComponent('/notes/y') }, '/notes/y'],
		['no return', {}, '/'],
	] as [string, Record<string, string>, string][]) {
		const { ret } = await startLogin(load(), query);
		check(Buffer.from(ret, 'base64url').toString() === expected, `login ${what} → return ${expected}`);
	}

	// ---- /auth/callback, matching state ------------------------------------
	const now = Math.floor(Date.now() / 1000);
	async function signIn(idToken: string) {
		exchanges = [];
		const handler = load(idToken);
		const login = await startLogin(handler, { return: '/notes/x' });
		const res = await handler(event('/auth/callback', { code: 'abc', state: login.state }, ['other=1', `cpn_oauth=${login.value}`]));
		return { res, login };
	}
	for (const hours of [12, 1]) {
		const { res, login } = await signIn(jwt({ sub: 'u', exp: now + hours * 3600 }));
		const idCookie = cookieNamed(res, 'cpn_id');
		const age = maxAge(idCookie);
		check(res.statusCode === 302 && res.headers?.Location === '/notes/x', `${hours} h: 302 to the saved return path (got ${res.statusCode} ${res.headers?.Location})`);
		check(age !== null && Math.abs(age - hours * 3600) <= 2, `${hours} h token → Max-Age ≈ ${hours * 3600}, got ${age}`);
		check(/HttpOnly; Secure; SameSite=Lax; Path=\//.test(idCookie), `${hours} h: cpn_id attributes kept (${idCookie})`);
		check(maxAge(cookieNamed(res, 'cpn_oauth')) === 0, `${hours} h: cpn_oauth cleared`);
		check(exchanges.length === 1 && exchanges[0].get('code_verifier') === login.verifier, `${hours} h: exchange sends the PKCE verifier`);
		check(exchanges[0]?.get('code') === 'abc' && exchanges[0]?.get('redirect_uri') === 'https://site/auth/callback', `${hours} h: exchange code + redirect_uri`);
	}
	// Max-Age floor and fallback.
	{
		const { res } = await signIn(jwt({ sub: 'u', exp: now - 600 }));
		check(maxAge(cookieNamed(res, 'cpn_id')) === 0, 'expired token → Max-Age=0');
	}
	for (const [what, token] of [
		['no exp', jwt({ sub: 'u' })],
		['string exp', jwt({ sub: 'u', exp: String(now + 100) })],
		['non-JSON payload', `${b64url({})}.${Buffer.from('not json').toString('base64url')}.sig`],
		['no payload part', 'onlyonepart'],
	] as [string, string][]) {
		const { res } = await signIn(token);
		check(maxAge(cookieNamed(res, 'cpn_id')) === 3600, `${what} → Max-Age=3600`);
	}
	// The cookie may also arrive in a Cookie header instead of event.cookies.
	{
		exchanges = [];
		const handler = load();
		const login = await startLogin(handler, { return: '/h' });
		const res = await handler({ rawPath: '/auth/callback', queryStringParameters: { code: 'c', state: login.state }, headers: { host: 'site', cookie: `cpn_oauth=${login.value}` } });
		check(res.statusCode === 302 && res.headers?.Location === '/h' && exchanges.length === 1, 'cookie from the Cookie header works');
	}

	// ---- /auth/callback, rejected ----------------------------------------
	{
		exchanges = [];
		const handler = load();
		const a = await startLogin(handler, { return: '/a' });
		const b = await startLogin(handler, { return: '/b' });
		// Login CSRF: an attacker's code + state arrive with the victim's cookie.
		const res = await handler(event('/auth/callback', { code: 'attacker', state: b.state }, [`cpn_oauth=${a.value}`]));
		check(res.statusCode === 400 && exchanges.length === 0, `mismatched state → 400, no exchange (got ${res.statusCode}, ${exchanges.length})`);
		check(!cookieNamed(res, 'cpn_id'), 'mismatched state sets no session');
		check(maxAge(cookieNamed(res, 'cpn_oauth')) === 0, 'mismatched state clears cpn_oauth');

		const noState = await handler(event('/auth/callback', { code: 'x' }, [`cpn_oauth=${a.value}`]));
		check(noState.statusCode === 400 && exchanges.length === 0, 'missing state with a cookie → 400');

		const randomNoCookie = await handler(event('/auth/callback', { code: 'x', state: a.state }));
		check(randomNoCookie.statusCode === 400 && exchanges.length === 0, 'random state without a cookie → 400 (no loop)');

		const malformed = await handler(event('/auth/callback', { code: 'x', state: a.state }, ['cpn_oauth=garbage']));
		check(malformed.statusCode === 400 && exchanges.length === 0, 'malformed cpn_oauth → 400');
	}

	// ---- Pre-PKCE sign-in links -------------------------------------------
	for (const [what, state, expected] of [
		['decoded path', '/notes/x', '/notes/x'],
		['encoded path', encodeURIComponent('/notes/x'), '/notes/x'],
		['root', '/', '/'],
		['open redirect', '//evil.example', '/'],
	] as [string, string, string][]) {
		exchanges = [];
		const res = await load()(event('/auth/callback', { code: 'old', state }));
		check(res.statusCode === 302 && res.headers?.Location === '/auth/login?return=' + encodeURIComponent(expected),
			`legacy ${what} → /auth/login?return=${expected} (got ${res.statusCode} ${res.headers?.Location})`);
		check(exchanges.length === 0, `legacy ${what}: code never exchanged`);
	}
	{
		const res = await load()(event('/auth/callback', { code: 'old' }));
		check(res.statusCode === 302 && res.headers?.Location === '/auth/login?return=%2F', 'legacy link without state → /auth/login');
	}

	// ---- No code (cancelled sign-in) ----------------------------------------
	{
		exchanges = [];
		const handler = load();
		const login = await startLogin(handler, { return: '/back' });
		const res = await handler(event('/auth/callback', { error: 'access_denied', state: login.state }, [`cpn_oauth=${login.value}`]));
		check(res.statusCode === 302 && res.headers?.Location === '/back' && exchanges.length === 0, 'no code → back to the return path, no exchange');
	}

	if (failures.length === 0) {
		console.log(`All ${checks} auth-callback checks passed.`);
		process.exit(0);
	}
	console.log(`${failures.length}/${checks} auth-callback check(s) FAILED:`);
	for (const f of failures) console.log('  - ' + f);
	process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
