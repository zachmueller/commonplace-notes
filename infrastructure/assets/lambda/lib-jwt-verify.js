// Shared Cognito JWT verification, inlined (concatenated) into Lambdas that
// validate the HttpOnly `cpn_id` session cookie: the viewer-request edge fn and
// the comment write API's cookie-based authorizer.
//
// Dependency-free (Node built-in crypto/https only) so it can live in an inline
// `ZipFile` (the comment authorizer bundle must stay under 4096 bytes after
// comment stripping, so keep code terse; comments are free).
// JWKS is cached in module-global scope across warm invocations.
//
// Expects these module-scope constants to be defined by the host (via env vars
// for regional Lambdas, or a baked CFG object for the edge fn):
//   JWKS_URI    — https://cognito-idp.<region>.amazonaws.com/<pool>/.well-known/jwks.json
//   TOKEN_ISS   — https://cognito-idp.<region>.amazonaws.com/<pool>
//   TOKEN_AUD   — the app client id
//
// Exposes: verifyIdToken(token) -> claims object, or null if invalid.
//
// Hardening:
//   * The header `alg` is pinned to RS256 (no `none`, no HMAC/RSA confusion).
//   * A JWKS key is used only if it is an RSA signing key (kty RSA, alg RS256
//     and use sig when present) of at least 2048 bits.
//   * The JWKS response must be a 200 with a `keys` array.
//   * An unknown `kid` forces at most one refetch per minute, so forged tokens
//     with random kids can't turn every request into a JWKS fetch.
//   * iss / aud / token_use / exp are checked, plus nbf and iat with 5 minutes
//     of clock skew.

const _crypto = require('crypto');
const _https = require('https');

let _JWKS = null;
let _JWKS_AT = 0;
let _JWKS_FORCED_AT = 0;
const _JWKS_TTL = 3600000; // 1h
const _JWKS_REFETCH_MIN = 60000; // unknown-kid refetch at most once a minute
const _SKEW = 300; // seconds

function _fetchJwks() {
	return new Promise((resolve, reject) => {
		_https.get(JWKS_URI, (res) => {
			let b = '';
			res.on('data', (d) => { b += d; });
			res.on('end', () => {
				try {
					const keys = JSON.parse(b).keys;
					if (res.statusCode !== 200 || !Array.isArray(keys)) throw new Error('bad JWKS');
					resolve(keys);
				} catch (e) { reject(e); }
			});
		}).on('error', reject);
	});
}

function _rsaKey(jwk) {
	if (!jwk || jwk.kty !== 'RSA' || (jwk.alg && jwk.alg !== 'RS256') || (jwk.use && jwk.use !== 'sig')) return null;
	const key = _crypto.createPublicKey({ key: jwk, format: 'jwk' });
	return key.asymmetricKeyDetails.modulusLength >= 2048 ? key : null;
}

async function _keyForKid(kid) {
	const now = Date.now();
	if (!_JWKS || now - _JWKS_AT > _JWKS_TTL) {
		_JWKS = await _fetchJwks();
		_JWKS_AT = now;
	}
	let jwk = _JWKS.find((k) => k.kid === kid);
	if (!jwk && now - _JWKS_FORCED_AT > _JWKS_REFETCH_MIN) {
		_JWKS_FORCED_AT = now;
		_JWKS = await _fetchJwks();
		_JWKS_AT = now;
		jwk = _JWKS.find((k) => k.kid === kid);
	}
	return _rsaKey(jwk);
}

function _b64urlJson(seg) {
	return JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
}

async function verifyIdToken(token) {
	try {
		const parts = token.split('.');
		if (parts.length !== 3) return null;
		const header = _b64urlJson(parts[0]);
		if (header.alg !== 'RS256') return null;
		const key = await _keyForKid(header.kid);
		if (!key) return null;
		const ok = _crypto.verify(
			'RSA-SHA256',
			Buffer.from(parts[0] + '.' + parts[1]),
			key,
			Buffer.from(parts[2], 'base64url'),
		);
		if (!ok) return null;
		const c = _b64urlJson(parts[1]);
		const now = Date.now() / 1000;
		if (c.iss !== TOKEN_ISS || c.aud !== TOKEN_AUD || c.token_use !== 'id') return null;
		if (!c.exp || c.exp <= now) return null;
		if ((c.nbf && c.nbf > now + _SKEW) || (c.iat && c.iat > now + _SKEW)) return null;
		return c;
	} catch (e) {
		return null;
	}
}

function readCpnCookie(cookieHeader) {
	if (!cookieHeader) return null;
	for (const pair of cookieHeader.split(';')) {
		const i = pair.indexOf('=');
		if (i > -1 && pair.slice(0, i).trim() === 'cpn_id') {
			return pair.slice(i + 1).trim();
		}
	}
	return null;
}
