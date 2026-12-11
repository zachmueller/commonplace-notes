#!/usr/bin/env npx tsx
/**
 * Shared JWT Verifier Test (lib-jwt-verify.js hardening)
 *
 * Runs the real verifier with real RSA keys, no stubbed verification. It loads
 * the shipped AUTH_EDGE_BODY (lib-jwt-verify.js + auth-edge.js) in a Node vm
 * with a stubbed `https.get` JWKS endpoint and a controllable clock, and calls
 * the verifier directly.
 *
 * Covers:
 *   - a valid RS256 id token verifies; iss / aud / token_use / exp enforced
 *   - nbf and iat more than 5 minutes in the future are rejected
 *   - header alg other than RS256 is rejected (none, HS256)
 *   - JWKS keys that aren't RSA signing keys of >= 2048 bits are ignored
 *   - a non-200 or malformed JWKS response yields no key
 *   - an unknown kid forces at most one JWKS refetch per minute
 *   - the inline comment authorizer bundle carries the same hardened verifier
 *
 * Run: npx tsx e2e/scripts/test-jwt-verify.ts
 */

import * as vm from 'vm';
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import * as templatesModule from '../../src/infrastructure/templates';

const templates: any =
	(templatesModule as any).AUTH_EDGE_BODY !== undefined ? templatesModule : (templatesModule as any).default;

const failures: string[] = [];
let checks = 0;
function check(cond: boolean, msg: string): void {
	checks++;
	if (!cond) failures.push(msg);
}

const CFG = { domain: 'https://x.auth.us-east-1.amazoncognito.com', clientId: 'client123', region: 'us-east-1', userPoolId: 'us-east-1_pool' };
const ISS = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_pool';

function rsa(bits: number) {
	return crypto.generateKeyPairSync('rsa', { modulusLength: bits });
}
const main2048 = rsa(2048);
const short1024 = rsa(1024);
const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });

function jwk(pub: crypto.KeyObject, kid: string, extra: Record<string, unknown> = {}) {
	return { ...(pub.export({ format: 'jwk' }) as Record<string, unknown>), kid, ...extra };
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function sign(claims: Record<string, unknown>, opts: { kid?: string; key?: crypto.KeyObject; alg?: string } = {}) {
	const head = b64({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'main' });
	const body = b64(claims);
	const sig = crypto.sign('RSA-SHA256', Buffer.from(head + '.' + body), opts.key ?? main2048.privateKey).toString('base64url');
	return `${head}.${body}.${sig}`;
}

interface Jwks { status: number; body: string }

/** Load the verifier with a JWKS endpoint that serves `jwks()` and a clock. */
function load(body: string, jwks: () => Jwks) {
	const clock = { now: Date.now() };
	let fetches = 0;
	const https = {
		get: (_url: string, cb: (res: any) => void) => {
			fetches++;
			const req = new EventEmitter();
			const { status, body: payload } = jwks();
			setImmediate(() => {
				const res = new EventEmitter() as any;
				res.statusCode = status;
				cb(res);
				res.emit('data', payload);
				res.emit('end');
			});
			return req;
		},
	};
	const sandbox: any = {
		module: { exports: {} },
		exports: {},
		require: (m: string) => {
			if (m === 'crypto') return crypto;
			if (m === 'https') return https;
			throw new Error(`unexpected require(${m})`);
		},
		Buffer,
		Date: { now: () => clock.now },
		process: { env: { JWKS_URI: 'https://jwks', TOKEN_ISS: ISS, TOKEN_AUD: CFG.clientId } },
	};
	sandbox.module.exports = sandbox.exports;
	vm.runInNewContext(body, sandbox, { filename: 'jwt-verify.js' });
	return {
		verify: sandbox.verifyIdToken as (t: string) => Promise<any>,
		clock,
		fetches: () => fetches,
	};
}

const edgeBody = `const CFG = ${JSON.stringify(CFG)};\n` + templates.AUTH_EDGE_BODY;
const goodJwks = (): Jwks => ({ status: 200, body: JSON.stringify({ keys: [jwk(main2048.publicKey, 'main', { alg: 'RS256', use: 'sig' })] }) });

async function main(): Promise<void> {
	const nowS = () => Math.floor(Date.now() / 1000);
	const claims = (extra: Record<string, unknown> = {}) => ({
		sub: 'u', iss: ISS, aud: CFG.clientId, token_use: 'id', exp: nowS() + 3600, iat: nowS(), ...extra,
	});

	// Valid token and the claim checks.
	{
		const v = load(edgeBody, goodJwks);
		check((await v.verify(sign(claims())))?.sub === 'u', 'valid RS256 id token verifies');
		const rejects: [string, string][] = [
			['wrong iss', sign(claims({ iss: 'https://evil' }))],
			['wrong aud', sign(claims({ aud: 'other' }))],
			['access token', sign(claims({ token_use: 'access' }))],
			['expired', sign(claims({ exp: nowS() - 1 }))],
			['no exp', sign(claims({ exp: undefined }))],
			['nbf 10 min ahead', sign(claims({ nbf: nowS() + 600 }))],
			['iat 10 min ahead', sign(claims({ iat: nowS() + 600 }))],
			['alg none', `${b64({ alg: 'none', kid: 'main' })}.${b64(claims())}.`],
			['alg HS256', sign(claims(), { alg: 'HS256' })],
			['bad signature', sign(claims(), { key: rsa(2048).privateKey })],
			['tampered payload', (() => { const t = sign(claims()).split('.'); t[1] = b64(claims({ sub: 'admin' })); return t.join('.'); })()],
			['two parts', 'a.b'],
		];
		for (const [what, token] of rejects) {
			check((await v.verify(token)) === null, `${what} → rejected`);
		}
		check((await v.verify(sign(claims({ nbf: nowS() + 120, iat: nowS() + 120 }))))?.sub === 'u', 'nbf/iat within 5 min skew accepted');
	}

	// Key-type checks: the token is signed correctly, but the key isn't acceptable.
	for (const [what, keys, token] of [
		['1024-bit RSA key', [jwk(short1024.publicKey, 'short')], sign(claims(), { kid: 'short', key: short1024.privateKey })],
		['key with alg RS512', [jwk(main2048.publicKey, 'main', { alg: 'RS512' })], sign(claims())],
		['key with use enc', [jwk(main2048.publicKey, 'main', { use: 'enc' })], sign(claims())],
		['EC key under an RSA kid', [jwk(ec.publicKey, 'main')], sign(claims())],
	] as [string, unknown[], string][]) {
		const v = load(edgeBody, () => ({ status: 200, body: JSON.stringify({ keys }) }));
		check((await v.verify(token)) === null, `${what} → rejected`);
	}
	{
		const v = load(edgeBody, () => ({ status: 200, body: JSON.stringify({ keys: [jwk(main2048.publicKey, 'main')] }) }));
		check((await v.verify(sign(claims())))?.sub === 'u', 'RSA key without alg/use accepted');
	}

	// JWKS response checks.
	for (const [what, res] of [
		['JWKS 500', { status: 500, body: goodJwks().body }],
		['JWKS without keys', { status: 200, body: '{"nope":[]}' }],
		['JWKS not JSON', { status: 200, body: '<html>' }],
	] as [string, Jwks][]) {
		const v = load(edgeBody, () => res);
		check((await v.verify(sign(claims()))) === null, `${what} → rejected`);
	}

	// Unknown-kid refetch throttle.
	{
		const v = load(edgeBody, goodJwks);
		check((await v.verify(sign(claims())))?.sub === 'u', 'throttle: warm the cache');
		check(v.fetches() === 1, `throttle: one initial fetch (got ${v.fetches()})`);
		for (let i = 0; i < 20; i++) await v.verify(sign(claims(), { kid: 'random-' + i }));
		check(v.fetches() === 2, `throttle: 20 unknown kids in a minute → one refetch (got ${v.fetches()})`);
		v.clock.now += 61_000;
		await v.verify(sign(claims(), { kid: 'random-late' }));
		check(v.fetches() === 3, `throttle: another refetch allowed after a minute (got ${v.fetches()})`);
		check((await v.verify(sign(claims())))?.sub === 'u', 'throttle: known kid still verifies');
		check(v.fetches() === 3, 'throttle: known kid needs no fetch');
	}
	// A rotated key still verifies within a minute when it first appears.
	{
		const next = rsa(2048);
		let rotated = false;
		const v = load(edgeBody, () => ({
			status: 200,
			body: JSON.stringify({ keys: rotated ? [jwk(main2048.publicKey, 'main'), jwk(next.publicKey, 'next')] : [jwk(main2048.publicKey, 'main')] }),
		}));
		await v.verify(sign(claims()));
		rotated = true;
		check((await v.verify(sign(claims(), { kid: 'next', key: next.privateKey })))?.sub === 'u', 'rotated key fetched on first sight');
	}

	// The inline comment authorizer carries the same verifier.
	{
		const tpl = JSON.parse(templates.COMMENT_STACK_TEMPLATE);
		const fn = Object.values<any>(tpl.Resources).find((r) => String(r?.Properties?.Code?.ZipFile ?? '').includes('function verifyIdToken'));
		const zip: string = fn?.Properties?.Code?.ZipFile ?? '';
		check(zip.includes('_JWKS_REFETCH_MIN') && zip.includes('modulusLength'), 'comment authorizer bundle has the hardened verifier');
		check(Buffer.byteLength(zip, 'utf8') <= 4096, `comment authorizer bundle within the inline cap (${Buffer.byteLength(zip, 'utf8')} bytes)`);
	}

	if (failures.length === 0) {
		console.log(`All ${checks} jwt-verify checks passed.`);
		process.exit(0);
	}
	console.log(`${failures.length}/${checks} jwt-verify check(s) FAILED:`);
	for (const f of failures) console.log('  - ' + f);
	process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
