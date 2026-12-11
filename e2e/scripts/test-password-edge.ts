#!/usr/bin/env npx tsx
/**
 * Password Edge Function Test (PBKDF2 verifier + signed reader sessions)
 *
 * Loads the shipped PASSWORD_EDGE_BODY (the exact code the plugin bakes a CFG
 * line onto, zips, and deploys to Lambda@Edge) into a Node vm, with the CFG
 * line built by the plugin's own passwordEdgeCfgLine/verifierFromPassword
 * (src/utils/passwordGate.ts). Then:
 *
 *   - runs the unlock page's own <script> against a fake DOM with Node's Web
 *     Crypto, so the browser derivation, the plugin's verifier and the edge
 *     check are proven to agree end to end;
 *   - correct key cookie on a navigation -> 302 to the same URL with an HttpOnly
 *     `cpn_ps` session and `cpn_pwk` cleared; the session then passes;
 *   - expired, tampered, wrong-key and malformed sessions are rejected;
 *   - a wrong key -> the unlock page with the error shown (navigation) or a 401
 *     JSON (data), both clearing `cpn_pwk`;
 *   - the old `cpn_pw` cookie (sha256 of the password) no longer unlocks and is
 *     cleared by the unlock page;
 *   - navigation vs data responses, no-store, no Basic Auth challenge;
 *   - the baked CFG holds neither the plaintext nor sha256(password);
 *   - plugin helpers: legacy-hash migration equals deriving from the plaintext,
 *     session key stable for the same secret + password and different after a
 *     password change, SecretStorage id format, length rule, resolve order.
 *
 * Pure unit test of the shipped runtime — no AWS.
 *
 * Run: npx tsx e2e/scripts/test-password-edge.ts
 */

import * as vm from 'vm';
import * as crypto from 'crypto';
import * as templatesModule from '../../src/infrastructure/templates';
import * as gateModule from '../../src/utils/passwordGate';

const templates: any =
	(templatesModule as any).PASSWORD_EDGE_BODY !== undefined ? templatesModule : (templatesModule as any).default;
const gate: typeof import('../../src/utils/passwordGate') =
	(gateModule as any).verifierFromPassword ? gateModule : (gateModule as any).default;
const PASSWORD_EDGE_BODY: string = templates.PASSWORD_EDGE_BODY;

const failures: string[] = [];
let checks = 0;
function check(cond: unknown, msg: string) {
	checks++;
	if (!cond) failures.push(msg);
}

const PASSWORD = 'correct horse battery staple';
const LEGACY_HASH = crypto.createHash('sha256').update(PASSWORD, 'utf8').digest('hex');
const MASTER = crypto.randomBytes(32).toString('hex');
const SESSION_DAYS = 30;

// CloudFront viewer-request event.
function event(cookie?: string, uri = '/', extraHeaders: Record<string, string> = {}, querystring = '') {
	const headers: any = {};
	if (cookie !== undefined) headers.cookie = [{ key: 'Cookie', value: cookie }];
	for (const [k, v] of Object.entries(extraHeaders)) headers[k] = [{ key: k, value: v }];
	return { Records: [{ cf: { request: { uri, querystring, headers } } }] };
}

function loadHandler(cfgLine: string, clock = { now: Date.now() }) {
	const sandbox: any = {
		module: { exports: {} },
		exports: {},
		require: (m: string) => {
			if (m === 'crypto') return crypto;
			throw new Error(`unexpected require(${m})`);
		},
		Buffer,
		Date: { now: () => clock.now },
	};
	sandbox.module.exports = sandbox.exports;
	vm.runInNewContext(cfgLine + PASSWORD_EDGE_BODY, sandbox, { filename: 'password-edge.baked.js' });
	return sandbox.exports.handler as (e: any) => Promise<any>;
}

/** Run the unlock page's script with `password` typed and submitted; return the cookie it set. */
async function browserUnlock(html: string, password: string): Promise<{ cookie: string; reloaded: boolean; error: string }> {
	const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? '';
	let submit: ((ev: any) => Promise<void>) | undefined;
	const el = (id: string) => ({
		id, value: id === 'p' ? password : '', disabled: false, textContent: '', style: { display: '' },
		addEventListener: (_: string, fn: any) => { submit = fn; },
	});
	const els: Record<string, any> = { f: el('f'), b: el('b'), e: el('e'), p: el('p') };
	const result = { cookie: '', reloaded: false, error: '' };
	const sandbox: any = {
		document: {
			getElementById: (id: string) => els[id],
			set cookie(v: string) { result.cookie = v; },
			get cookie() { return ''; },
		},
		location: { reload: () => { result.reloaded = true; } },
		crypto: crypto.webcrypto,
		TextEncoder, Uint8Array, Array, String, atob, btoa,
	};
	vm.runInNewContext(script, sandbox, { filename: 'unlock-page.js' });
	if (!submit) throw new Error('unlock page registered no submit handler');
	await submit({ preventDefault: () => {} });
	if (els.e.style.display === 'block') result.error = els.e.textContent;
	return result;
}

const hdr = (r: any, name: string) => r?.headers?.[name]?.[0]?.value;
const setCookies = (r: any): string[] => (r?.headers?.['set-cookie'] || []).map((c: any) => c.value);
const authHdr = (r: any) => hdr(r, 'x-cpn-auth');
const isPage = (r: any) =>
	r && r.status === '200' && /text\/html/.test(hdr(r, 'content-type') || '') &&
	typeof r.body === 'string' && /<form/.test(r.body) && authHdr(r) === 'password';
const pageShowsError = (r: any) => /#e\{display:block/.test(r?.body || '');
const isAuthJson = (r: any) =>
	r && r.status === '401' && /application\/json/.test(hdr(r, 'content-type') || '') &&
	typeof r.body === 'string' && !/<form/.test(r.body) && r.body.includes('cpn_auth_required') && authHdr(r) === 'required';
const isPassthrough = (r: any) => r && r.uri && !r.status;
const clears = (r: any, name: string) => setCookies(r).some((c) => c.startsWith(name + '=;') && /Max-Age=0/.test(c));

const NAV = { 'sec-fetch-mode': 'navigate' };
const DATA = { 'sec-fetch-dest': 'empty' };

async function main() {
	check(typeof PASSWORD_EDGE_BODY === 'string' && PASSWORD_EDGE_BODY.length > 0, 'PASSWORD_EDGE_BODY is exported');
	check(!/`|\$\{/.test(PASSWORD_EDGE_BODY), 'edge body keeps to single-quoted strings (no backticks / ${})');

	// ---- Plugin helpers ------------------------------------------------------
	const verifier = await gate.verifierFromPassword(PASSWORD);
	check(gate.isPasswordGateVerifier(verifier), 'verifierFromPassword returns a valid verifier');
	check(verifier.iterations === 600_000, `default iterations 600k (got ${verifier.iterations})`);
	const k = await gate.deriveBrowserKey(LEGACY_HASH, verifier.salt, verifier.iterations);
	check(crypto.createHash('sha256').update(Buffer.from(k, 'base64url')).digest('hex') === verifier.verifier, 'verifier = sha256(K)');
	const nodeK = crypto.pbkdf2Sync(LEGACY_HASH, Buffer.from(verifier.salt, 'base64url'), verifier.iterations, 32, 'sha256').toString('base64url');
	check(nodeK === k, 'Web Crypto derivation matches Node pbkdf2');

	const migrated = await gate.verifierFromPrehash(LEGACY_HASH);
	const migratedK = await gate.deriveBrowserKey(await gate.sha256Hex(PASSWORD), migrated.salt, migrated.iterations);
	check(crypto.createHash('sha256').update(Buffer.from(migratedK, 'base64url')).digest('hex') === migrated.verifier,
		'legacy-hash migration verifies the same password');
	check(migrated.salt !== verifier.salt, 'each verifier gets a fresh salt');

	const keyA = await gate.deriveSessionKey(MASTER, verifier.verifier);
	check(keyA === await gate.deriveSessionKey(MASTER, verifier.verifier), 'session key stable for the same secret + verifier');
	check(keyA !== await gate.deriveSessionKey(MASTER, migrated.verifier), 'a new verifier (password change) changes the session key');
	check(keyA !== await gate.deriveSessionKey(crypto.randomBytes(32).toString('hex'), verifier.verifier), 'another device secret changes the session key');
	check(/^[0-9a-f]{64}$/.test(keyA), 'session key is 32 bytes hex');

	const store = new Map<string, string>();
	const secretStore = { getSecret: (id: string) => store.get(id) ?? null, setSecret: (id: string, v: string) => { store.set(id, v); } };
	const first = await gate.getOrCreateMasterSecret(secretStore, 'Profile 1/ÄÖ');
	const again = await gate.getOrCreateMasterSecret(secretStore, 'Profile 1/ÄÖ');
	check(first.created && !again.created && first.secret === again.secret, 'master secret created once, then reused');
	check([...store.keys()].every((id) => /^[a-z0-9-]+$/.test(id)), `SecretStorage id is lowercase/digits/dashes (${[...store.keys()]})`);
	check(await gate.hasMasterSecret(secretStore, 'Profile 1/ÄÖ') && !(await gate.hasMasterSecret(secretStore, 'other')), 'hasMasterSecret');

	check(gate.passwordProblem('short') !== null && gate.passwordProblem('twelve chars') === null, '12-character minimum');
	check((await gate.resolvePasswordGate({ passwordHash: LEGACY_HASH })).source === 'legacy', 'resolve: legacy hash converts');
	check((await gate.resolvePasswordGate({ passwordGate: verifier, passwordHash: LEGACY_HASH })).gate === verifier, 'resolve: existing verifier wins over legacy hash');
	check((await gate.resolvePasswordGate({ passwordValue: 'a brand new password', passwordGate: verifier })).source === 'typed', 'resolve: typed password wins');
	let threw = false;
	try { await gate.resolvePasswordGate({ passwordValue: 'short' }); } catch { threw = true; }
	check(threw, 'resolve: short typed password rejected');
	threw = false;
	try { await gate.resolvePasswordGate({}); } catch { threw = true; }
	check(threw, 'resolve: nothing to deploy rejected');

	// ---- Baked edge function --------------------------------------------------
	const cfgLine = gate.passwordEdgeCfgLine(verifier, keyA, SESSION_DAYS, 'My Notes');
	check(!cfgLine.includes(PASSWORD) && !cfgLine.includes(LEGACY_HASH), 'baked CFG holds neither the plaintext nor sha256(password)');
	check(!cfgLine.includes(k), 'baked CFG does not hold K');
	check(cfgLine.includes(`"sessionSeconds":${SESSION_DAYS * 86400}`), 'baked CFG carries the session length');
	const clock = { now: Date.now() };
	const handler = loadHandler(cfgLine, clock);

	// Signed-out navigation -> unlock page; run its script like a browser would.
	const page = await handler(event(undefined, '/notes/x', NAV, 'a=1'));
	check(isPage(page), 'no cookie (navigate) -> unlock page');
	check(!pageShowsError(page), 'fresh unlock page shows no error');
	check(page.body.includes('My Notes'), 'unlock page shows the site name');
	check(!page.body.includes(PASSWORD) && !page.body.includes(verifier.verifier) && !page.body.includes(keyA), 'unlock page leaks no password, verifier or session key');
	check(page.body.includes(verifier.salt), 'unlock page carries the public salt');
	check(clears(page, 'cpn_pw'), 'unlock page clears the legacy cpn_pw cookie');
	check(/no-store/.test(hdr(page, 'cache-control')), 'unlock page is not cached');
	check(!/www-authenticate/i.test(JSON.stringify(page.headers)), 'no Basic Auth challenge header');

	const unlock = await browserUnlock(page.body, PASSWORD);
	check(unlock.reloaded && !unlock.error, `unlock script derives, sets the cookie and reloads (error: ${unlock.error})`);
	check(/^cpn_pwk=[A-Za-z0-9_-]{43}; Max-Age=60; Path=\/; Secure; SameSite=Strict$/.test(unlock.cookie), `key cookie shape (${unlock.cookie})`);
	const keyCookie = unlock.cookie.split(';')[0];
	check(keyCookie === 'cpn_pwk=' + k, 'browser K equals the plugin derivation');

	// Correct key on the reload navigation -> 302 + HttpOnly session.
	const started = await handler(event('x=1; ' + keyCookie, '/notes/x', NAV, 'a=1'));
	check(started.status === '302' && hdr(started, 'location') === '/notes/x?a=1', `correct key -> 302 to the same URL (got ${started.status} ${hdr(started, 'location')})`);
	const session = setCookies(started).find((c) => c.startsWith('cpn_ps=')) || '';
	check(/; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Lax$/.test(session), `session cookie attributes (${session})`);
	check(clears(started, 'cpn_pwk'), 'session start clears cpn_pwk');
	check(/no-store/.test(hdr(started, 'cache-control')), 'session start is not cached');
	const ps = session.split(';')[0];

	check(isPassthrough(await handler(event(ps, '/', NAV))), 'valid session passes (navigate)');
	check(isPassthrough(await handler(event('a=b; ' + ps + '; c=d', '/notes/abc.json', DATA))), 'valid session passes (data, among other cookies)');
	check(isPassthrough(await handler(event(keyCookie, '/notes/abc.json', DATA))), 'correct key on a data request passes');

	// Session lifetime and integrity.
	const payload = JSON.parse(Buffer.from(ps.slice('cpn_ps='.length).split('.')[0], 'base64url').toString());
	check(payload.v === 1 && Math.abs(payload.exp - (Math.floor(clock.now / 1000) + SESSION_DAYS * 86400)) <= 2, 'session exp = now + session length');
	clock.now += (SESSION_DAYS * 86400 + 5) * 1000;
	check(isAuthJson(await handler(event(ps, '/notes/abc.json', DATA))), 'expired session -> 401 JSON');
	check(isPage(await handler(event(ps, '/', NAV))), 'expired session (navigate) -> unlock page');
	clock.now = Date.now();
	const [p64, mac] = ps.slice('cpn_ps='.length).split('.');
	const forgedPayload = Buffer.from(JSON.stringify({ v: 1, exp: payload.exp + 10 ** 6 })).toString('base64url');
	check(isAuthJson(await handler(event(`cpn_ps=${forgedPayload}.${mac}`, '/n.json', DATA))), 'extended exp with the old MAC -> rejected');
	check(isAuthJson(await handler(event(`cpn_ps=${p64}.${mac.slice(0, -2)}AA`, '/n.json', DATA))), 'tampered MAC -> rejected');
	check(isAuthJson(await handler(event(`cpn_ps=${p64}`, '/n.json', DATA))), 'session without MAC -> rejected');
	check(isAuthJson(await handler(event('cpn_ps=garbage', '/n.json', DATA))), 'malformed session -> rejected');
	const otherKey = await gate.deriveSessionKey(MASTER, migrated.verifier);
	const otherHandler = loadHandler(gate.passwordEdgeCfgLine(migrated, otherKey, SESSION_DAYS, 'My Notes'));
	check(isAuthJson(await otherHandler(event(ps, '/n.json', DATA))), 'session from before a password change -> rejected');

	// Wrong / malformed key.
	const wrongPage = await browserUnlock(page.body, 'not the password at all');
	const wrongNav = await handler(event(wrongPage.cookie.split(';')[0], '/', NAV));
	check(isPage(wrongNav) && pageShowsError(wrongNav), 'wrong password (navigate) -> unlock page with the error');
	check(clears(wrongNav, 'cpn_pwk'), 'wrong password clears cpn_pwk');
	const wrongData = await handler(event(wrongPage.cookie.split(';')[0], '/notes/abc.json', DATA));
	check(isAuthJson(wrongData) && clears(wrongData, 'cpn_pwk'), 'wrong key (data) -> 401 JSON clearing cpn_pwk');
	check(isPage(await handler(event('cpn_pwk=short', '/', NAV))), 'malformed key -> unlock page');

	// The old credential no longer works.
	check(isPage(await handler(event('cpn_pw=' + LEGACY_HASH, '/', NAV))), 'legacy cpn_pw cookie (navigate) -> unlock page');
	check(isAuthJson(await handler(event('cpn_pw=' + LEGACY_HASH, '/notes/abc.json', DATA))), 'legacy cpn_pw cookie (data) -> 401 JSON');
	check(isAuthJson(await handler(event('cpn_pwk=' + Buffer.from(LEGACY_HASH, 'hex').toString('base64url').slice(0, 43), '/n.json', DATA))),
		'the old hash as a key -> rejected');

	// Navigation vs data split.
	check(isPage(await handler(event(undefined, '/some/note', { accept: 'text/html,application/xhtml+xml' }))), 'Accept: text/html fallback -> unlock page');
	check(isAuthJson(await handler(event(undefined, '/notes/abc.json'))), '.json without Sec-Fetch -> 401 JSON');
	check(isAuthJson(await handler(event(undefined, '/config.json', DATA))), 'config.json -> 401 JSON');
	const denied = await handler(event(undefined, '/notes/abc.json', DATA));
	check(/no-store/.test(hdr(denied, 'cache-control')), '401 data response is not cached');
	check(!/www-authenticate/i.test(JSON.stringify(denied.headers)), 'no Basic Auth challenge header on 401');

	// A gate packaged without a usable session key never accepts sessions.
	const noKey = loadHandler(gate.passwordEdgeCfgLine(verifier, '', SESSION_DAYS, 'x'));
	check(isAuthJson(await noKey(event(ps, '/n.json', DATA))), 'empty session key -> sessions rejected');

	report();
}

function report() {
	if (failures.length === 0) {
		console.log(`All ${checks} password edge-fn checks passed.`);
		process.exit(0);
	}
	console.log(`${failures.length}/${checks} password edge-fn check(s) FAILED:`);
	for (const f of failures) console.log('  - ' + f);
	process.exit(1);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
