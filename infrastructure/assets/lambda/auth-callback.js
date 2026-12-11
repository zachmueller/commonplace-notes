// OAuth sign-in start + callback handler for built-in Cognito + Google auth.
//
// Regional Lambda (NOT Lambda@Edge), fronted by the site's CloudFront
// distribution at `/auth/*` so the cookies it sets are first-party to the site
// origin (and therefore ride along to `/comments/*` for the comment write
// path). Because it is a normal regional function, environment variables are
// available — config is read from process.env (injected by the CDK stack).
//
// Two routes:
//
//   GET /auth/login?return=<path>
//     Starts a sign-in. Mints a random `state` and a PKCE `code_verifier`,
//     keeps both (plus the return path) in a short-lived HttpOnly `cpn_oauth`
//     cookie scoped to /auth/, and 302s to the Hosted UI with the S256 code
//     challenge. `state=` is accepted in place of `return=` for SPA builds that
//     appended it to the login URL.
//
//   GET /auth/callback?code=...&state=...
//     Requires the `cpn_oauth` cookie and a `state` that matches it (constant
//     time), so a code minted for someone else's sign-in (login CSRF) is never
//     exchanged. Exchanges the code with the PKCE verifier, sets the id token as
//     the HttpOnly `cpn_id` session cookie, clears `cpn_oauth`, and 302s to the
//     saved return path. The cookie's Max-Age is the token's remaining lifetime
//     (its `exp` minus now), so it never outlives the token and the pool's
//     SessionHours is the only knob.
//
//     A callback with no `cpn_oauth` cookie whose `state` is a path came from a
//     sign-in link built before this flow (an older edge fn or SPA, where
//     `state` carried the return path). Its code is discarded and the reader is
//     sent through /auth/login, so stale links keep working without ever
//     exchanging an unverified code. A random-looking `state` with no cookie, or
//     a mismatch, gets a 400 instead of a redirect so a browser that drops the
//     cookie can't loop.
//
// env: COGNITO_DOMAIN (full https Hosted UI origin), CLIENT_ID, CLIENT_SECRET,
//      REDIRECT_URI (the exact https://<site>/auth/callback registered on the
//      app client — kept correct by the two-phase deploy's CallbackURL param).
//      Using an explicit REDIRECT_URI removes any dependency on CloudFront
//      forwarding the original Host header to API Gateway.
//
// This is an API Gateway HTTP API (payload format 2.0) integration.

const https = require('https');
const crypto = require('crypto');

const OAUTH_COOKIE = 'cpn_oauth';
const OAUTH_COOKIE_ATTRS = '; HttpOnly; Secure; SameSite=Lax; Path=/auth/';

function b64url(buf) {
	return Buffer.from(buf).toString('base64url');
}

function query(params) {
	return Object.keys(params).map((k) => k + '=' + encodeURIComponent(params[k])).join('&');
}

function tokenExchange(body) {
	return new Promise((resolve, reject) => {
		const data = new URLSearchParams(body).toString();
		const url = new URL(process.env.COGNITO_DOMAIN + '/oauth2/token');
		const auth = Buffer.from(process.env.CLIENT_ID + ':' + process.env.CLIENT_SECRET).toString('base64');
		const req = https.request(
			url,
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
					'Content-Length': Buffer.byteLength(data),
					Authorization: 'Basic ' + auth,
				},
			},
			(res) => {
				let b = '';
				res.on('data', (d) => { b += d; });
				res.on('end', () => resolve({ status: res.statusCode, body: b }));
			},
		);
		req.on('error', reject);
		req.write(data);
		req.end();
	});
}

// Only allow same-site relative redirect targets (defend against open redirect).
// `/\` is rejected too: browsers treat it like `//` (a protocol-relative URL).
function safePath(value) {
	try {
		const p = decodeURIComponent(value || '');
		if (p.startsWith('/') && !p.startsWith('//') && !p.startsWith('/\\')) return p;
	} catch (e) { /* fall through */ }
	return '/';
}

function readCookie(event, name) {
	const pairs = Array.isArray(event.cookies) ? event.cookies.slice() : [];
	const header = event.headers && (event.headers.cookie || event.headers.Cookie);
	if (header) pairs.push(...header.split(';'));
	for (const pair of pairs) {
		const i = pair.indexOf('=');
		if (i > -1 && pair.slice(0, i).trim() === name) return pair.slice(i + 1).trim();
	}
	return null;
}

// `cpn_oauth` = <state>.<verifier>.<b64url(return path)>, or null if malformed.
function readOauthCookie(event) {
	const parts = (readCookie(event, OAUTH_COOKIE) || '').split('.');
	if (parts.length !== 3 || !parts[0] || !parts[1]) return null;
	let ret = '/';
	try { ret = safePath(encodeURIComponent(Buffer.from(parts[2], 'base64url').toString('utf8'))); } catch (e) { /* default */ }
	return { state: parts[0], verifier: parts[1], ret: ret };
}

function sameString(a, b) {
	const x = Buffer.from(String(a));
	const y = Buffer.from(String(b));
	return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function redirect(location, cookies) {
	return { statusCode: 302, headers: { Location: location, 'Cache-Control': 'no-store' }, cookies: cookies || [], body: '' };
}

function badRequest() {
	return {
		statusCode: 400,
		headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
		cookies: [OAUTH_COOKIE + '=' + OAUTH_COOKIE_ATTRS + '; Max-Age=0'],
		body: "Sign-in couldn't be verified. Make sure cookies are enabled for this site, then sign in again.",
	};
}

function redirectUri(event) {
	const host = (event.headers && (event.headers.host || event.headers.Host)) || '';
	return process.env.REDIRECT_URI || 'https://' + host + '/auth/callback';
}

// Seconds until the ID token's `exp`, floored at 0, else 3600. The payload is
// read without verifying it: the token came straight from Cognito's token
// endpoint over TLS, and every reader (edge function, comment authorizer)
// verifies it anyway.
function cookieMaxAge(idToken, nowMs) {
	try {
		const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
		if (typeof payload.exp !== 'number' || !isFinite(payload.exp)) return 3600;
		return Math.max(0, Math.floor(payload.exp - nowMs / 1000));
	} catch (e) {
		return 3600;
	}
}
exports.cookieMaxAge = cookieMaxAge;

function login(event, q) {
	const state = b64url(crypto.randomBytes(16));
	const verifier = b64url(crypto.randomBytes(32));
	const ret = safePath(q.return || q.state);
	const location = process.env.COGNITO_DOMAIN + '/oauth2/authorize?' + query({
		client_id: process.env.CLIENT_ID,
		response_type: 'code',
		scope: 'openid email profile',
		identity_provider: 'Google',
		redirect_uri: redirectUri(event),
		state: state,
		code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
		code_challenge_method: 'S256',
	});
	return redirect(location, [OAUTH_COOKIE + '=' + state + '.' + verifier + '.' + b64url(ret) + OAUTH_COOKIE_ATTRS + '; Max-Age=600']);
}

async function callback(event, q) {
	const saved = readOauthCookie(event);
	const clearOauth = OAUTH_COOKIE + '=' + OAUTH_COOKIE_ATTRS + '; Max-Age=0';
	if (!saved) {
		// A pre-PKCE sign-in link carries the return path as `state`.
		const legacy = !q.state || safePath(q.state) !== '/' || /^(\/|%2F)/i.test(q.state);
		return legacy ? redirect('/auth/login?return=' + encodeURIComponent(safePath(q.state))) : badRequest();
	}
	if (!q.code) return redirect(saved.ret, [clearOauth]);
	if (!q.state || !sameString(q.state, saved.state)) return badRequest();

	try {
		const res = await tokenExchange({
			grant_type: 'authorization_code',
			client_id: process.env.CLIENT_ID,
			code: q.code,
			redirect_uri: redirectUri(event),
			code_verifier: saved.verifier,
		});
		if (res.status !== 200) {
			return { statusCode: 502, body: 'Token exchange failed' };
		}
		const idToken = JSON.parse(res.body).id_token;
		if (!idToken) {
			return { statusCode: 502, body: 'No id_token in token response' };
		}
		const cookie =
			'cpn_id=' + idToken +
			'; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + cookieMaxAge(idToken, Date.now());
		return redirect(saved.ret, [cookie, clearOauth]);
	} catch (e) {
		return { statusCode: 502, body: 'Auth callback error' };
	}
}

exports.handler = async (event) => {
	const q = (event && event.queryStringParameters) || {};
	const path = event.rawPath || (event.requestContext && event.requestContext.http && event.requestContext.http.path) || '';
	return /\/auth\/login\/?$/.test(path) ? login(event, q) : callback(event, q);
};
