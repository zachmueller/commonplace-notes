// Viewer-request Lambda@Edge for built-in password read-gating.
//
// The canonical "readable by anyone with a password" gate. Instead of the
// browser's native HTTP Basic Auth modal (which awkwardly demands a *username*
// this gate never uses), an unauthenticated navigation gets a dedicated,
// branded HTML password page served directly as the edge response.
//
// Credentials (nothing here is the password, or usable on another site):
//   * The unlock page derives  K = PBKDF2-SHA256(sha256hex(password), salt,
//     iterations, 256 bits)  in the browser (Web Crypto; the site is HTTPS so
//     `crypto.subtle` is available). The slow hash runs on the reader's device,
//     not on the edge, whose viewer-request functions get a sliver of CPU.
//   * The edge stores only  verifier = sha256hex(K).  A leaked verifier (from
//     this function's code or the plugin's settings) costs an attacker the full
//     PBKDF2 work per guess, online or offline: the edge accepts only K, and K
//     can only come from running PBKDF2 on a guess.
//   * The page puts K in a short-lived `cpn_pwk` cookie and reloads. The edge
//     checks sha256(K) against the verifier in constant time and, on a match,
//     302s back to the same URL with an HttpOnly `cpn_ps` session cookie and
//     `cpn_pwk` cleared. K is never stored.
//   * `cpn_ps` = b64url(JSON {v:1, exp}) + '.' + b64url(HMAC-SHA256(sessionKey,
//     payload)). The plugin derives sessionKey from a secret kept in Obsidian's
//     device-local secret storage AND the verifier, so changing the password
//     signs every reader out, while a redeploy with the same password doesn't.
//
// The sha256hex(password) prehash lets the plugin build this verifier from the
// hash older versions persisted, so upgrading a site needs no password
// re-entry. Older `cpn_pw` cookies (that hash, set by script) are no longer
// accepted and are cleared whenever the unlock page is served.
//
// Navigation vs. data: only a top-level document navigation gets the HTML unlock
// page. A gated *data* request (fetch of /notes/*.json, /static/**, config.json)
// gets a small `401 {x-cpn-auth: required}` JSON instead — so the SPA can tell an
// expired session apart from a missing note (and from an unrelated API 401) and
// force a re-auth reload, rather than trying to parse the unlock HTML as note
// JSON and rendering a misleading "no permission" error. Both responses carry an
// `x-cpn-auth` header the client keys on.
//
// Feeds the SAME `AuthLambdaEdgeArn` seam as the Cognito edge fn (only one
// viewer-request fn attaches to the default behavior at a time), so read-gating
// is a single interchangeable axis: cognito | password | byo | none.
//
// Constraints: Lambda@Edge forbids environment variables, so config is a
// leading `const CFG = {...};` line the plugin bakes in before zipping (see
// password-auth-stack.ts). Dependency-free (Node `crypto` only). The body
// keeps to single-quoted strings (no backticks / `${...}`) so it can be
// embedded in a template if it ever needs to be.
//
// `CFG` (baked in by the plugin):
//   { verifier, salt, iterations, sessionKey, sessionSeconds, realm }
//   verifier       = lowercase hex sha256 of K
//   salt           = base64url PBKDF2 salt (public; sent to the unlock page)
//   iterations     = PBKDF2 iteration count (public)
//   sessionKey     = lowercase hex HMAC-SHA256 key for `cpn_ps`
//   sessionSeconds = reader session lifetime
//   realm          = site name shown as the page heading

const crypto = require('crypto');

const SESSION_COOKIE = 'cpn_ps';
const KEY_COOKIE = 'cpn_pwk';
const LEGACY_COOKIE = 'cpn_pw';
const SESSION_KEY = Buffer.from(String(CFG.sessionKey || ''), 'hex');

// Constant-time compare of two strings (false on any length mismatch).
function same(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
	return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function readCookie(cookieHeader, name) {
	for (const pair of cookieHeader.split(';')) {
		const i = pair.indexOf('=');
		if (i > -1 && pair.slice(0, i).trim() === name) return pair.slice(i + 1).trim();
	}
	return null;
}

function sign(payload) {
	return crypto.createHmac('sha256', SESSION_KEY).update(payload).digest('base64url');
}

function newSession() {
	const exp = Math.floor(Date.now() / 1000) + CFG.sessionSeconds;
	const payload = Buffer.from(JSON.stringify({ v: 1, exp: exp })).toString('base64url');
	return payload + '.' + sign(payload);
}

function validSession(value) {
	if (!value || SESSION_KEY.length < 32) return false;
	const i = value.indexOf('.');
	if (i < 1) return false;
	const payload = value.slice(0, i);
	if (!same(value.slice(i + 1), sign(payload))) return false;
	try {
		const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
		return claims.v === 1 && typeof claims.exp === 'number' && claims.exp * 1000 > Date.now();
	} catch (e) {
		return false;
	}
}

// K arrives as base64url of 32 bytes; the edge holds only sha256hex(K).
function keyMatches(k) {
	if (!/^[A-Za-z0-9_-]{43}$/.test(k)) return false;
	const digest = crypto.createHash('sha256').update(Buffer.from(k, 'base64url')).digest('hex');
	return same(digest, String(CFG.verifier || ''));
}

function clearCookie(name) {
	return name + '=; Max-Age=0; Path=/; Secure; SameSite=Lax';
}

// The branded unlock page. Single-quoted concatenation only. Client JS derives
// K, sets the short-lived key cookie, and reloads; `failed` renders the error
// for an attempt the edge just rejected.
function passwordPage(failed) {
	const style =
		':root{color-scheme:light dark}' +
		'*{box-sizing:border-box}' +
		'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
		'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;' +
		'background:Canvas;color:CanvasText;padding:1rem}' +
		'.c{width:min(92vw,340px);padding:2rem;border:1px solid color-mix(in srgb,CanvasText 15%,transparent);' +
		'border-radius:14px;box-shadow:0 8px 30px color-mix(in srgb,CanvasText 8%,transparent)}' +
		'h1{margin:0 0 .35rem;font-size:1.3rem;font-weight:650}' +
		'p{margin:0 0 1.35rem;opacity:.65;font-size:.92rem}' +
		'input,button{width:100%;padding:.65rem .8rem;font-size:1rem;border-radius:9px}' +
		'input{border:1px solid color-mix(in srgb,CanvasText 28%,transparent);background:Field;color:FieldText}' +
		'input:focus{outline:2px solid AccentColor;outline-offset:1px}' +
		'button{margin-top:.85rem;border:0;background:AccentColor;color:AccentColorText;font-weight:600;cursor:pointer}' +
		'button:disabled{opacity:.6;cursor:progress}' +
		'#e{display:' + (failed ? 'block' : 'none') + ';margin-top:.85rem;font-size:.85rem;color:#d64949}';
	const script =
		'var S=' + JSON.stringify(String(CFG.salt || '')) + ',N=' + Number(CFG.iterations || 0) + ';' +
		'var f=document.getElementById("f"),b=document.getElementById("b"),e=document.getElementById("e");' +
		'function u8(s){s=s.replace(/-/g,"+").replace(/_/g,"/");while(s.length%4)s+="=";' +
		'return Uint8Array.from(atob(s),function(c){return c.charCodeAt(0)})}' +
		'function b64(a){return btoa(String.fromCharCode.apply(null,a)).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"")}' +
		'async function hex(s){var d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));' +
		'return Array.from(new Uint8Array(d)).map(function(x){return x.toString(16).padStart(2,"0")}).join("")}' +
		'async function derive(p){var k=await crypto.subtle.importKey("raw",new TextEncoder().encode(await hex(p)),"PBKDF2",false,["deriveBits"]);' +
		'return b64(new Uint8Array(await crypto.subtle.deriveBits({name:"PBKDF2",hash:"SHA-256",salt:u8(S),iterations:N},k,256)))}' +
		'f.addEventListener("submit",async function(ev){ev.preventDefault();' +
		'var v=document.getElementById("p").value;if(!v)return;b.disabled=true;b.textContent="Unlocking\\u2026";e.style.display="none";' +
		'try{var k=await derive(v);document.cookie="' + KEY_COOKIE + '="+k+"; Max-Age=60; Path=/; Secure; SameSite=Strict";location.reload()}' +
		'catch(x){b.disabled=false;b.textContent="Unlock";e.textContent="This browser can\\u2019t unlock the site.";e.style.display="block"}});';
	const heading = String(CFG.realm || 'Protected').replace(/[<>&]/g, ' ');
	const html =
		'<!doctype html><html lang="en"><head><meta charset="utf-8">' +
		'<meta name="viewport" content="width=device-width,initial-scale=1">' +
		'<title>' + heading + '</title><style>' + style + '</style></head><body>' +
		'<form class="c" id="f"><h1>' + heading + '</h1><p>Enter the password to view this site.</p>' +
		'<input id="p" type="password" autocomplete="current-password" autofocus placeholder="Password">' +
		'<button id="b" type="submit">Unlock</button><div id="e">Incorrect password. Try again.</div></form>' +
		'<script>' + script + '</script></body></html>';
	return reply('200', 'text/html; charset=UTF-8', 'password', html, [clearCookie(KEY_COOKIE), clearCookie(LEGACY_COOKIE)]);
}

// Build a no-store CloudFront response tagged with the `x-cpn-auth` header the
// SPA keys on. Shared by the unlock page and the data 401.
function reply(status, ctype, authVal, body, cookies) {
	const headers = {
		'content-type': [{ key: 'Content-Type', value: ctype }],
		'cache-control': [{ key: 'Cache-Control', value: 'no-store' }],
		'x-cpn-auth': [{ key: 'X-Cpn-Auth', value: authVal }],
	};
	if (cookies && cookies.length) {
		headers['set-cookie'] = cookies.map(function (c) { return { key: 'Set-Cookie', value: c }; });
	}
	return { status: status, headers: headers, body: body };
}

// The data-request response for a missing/invalid credential: a tiny JSON 401
// the SPA keys on (x-cpn-auth: required) to force a re-auth reload. No
// WWW-Authenticate header, so no native Basic Auth modal.
function authRequired(cookies) {
	return reply('401', 'application/json', 'required', '{"error":"cpn_auth_required"}', cookies);
}

// A correct key on a navigation: start the session and reload the same URL, so
// the page the reader asked for is served with the session cookie in place.
function startSession(request) {
	const location = (request.uri || '/') + (request.querystring ? '?' + request.querystring : '');
	return {
		status: '302',
		statusDescription: 'Found',
		headers: {
			location: [{ key: 'Location', value: location }],
			'cache-control': [{ key: 'Cache-Control', value: 'no-store' }],
			'set-cookie': [
				{ key: 'Set-Cookie', value: SESSION_COOKIE + '=' + newSession() + '; Max-Age=' + CFG.sessionSeconds + '; Path=/; HttpOnly; Secure; SameSite=Lax' },
				{ key: 'Set-Cookie', value: clearCookie(KEY_COOKIE) },
			],
		},
	};
}

// True for a top-level document navigation (gets the HTML unlock page); false
// for a data/subresource fetch (gets authRequired). Prefers the Fetch Metadata
// headers, then falls back to Accept vs. the request path for older clients.
function isNavigation(request) {
	const h = request.headers || {};
	const mode = h['sec-fetch-mode'] && h['sec-fetch-mode'][0].value;
	const dest = h['sec-fetch-dest'] && h['sec-fetch-dest'][0].value;
	if (mode === 'navigate' || dest === 'document') return true;
	if (mode || dest) return false;
	if (/\.json$/.test(request.uri || '')) return false;
	const accept = h.accept && h.accept[0].value;
	return !!accept && accept.indexOf('text/html') !== -1;
}

exports.handler = async (event) => {
	const request = event.Records[0].cf.request;
	const headers = request.headers;
	const cookieHeader = headers.cookie ? headers.cookie.map((h) => h.value).join('; ') : '';
	if (validSession(readCookie(cookieHeader, SESSION_COOKIE))) return request;

	const nav = isNavigation(request);
	const key = readCookie(cookieHeader, KEY_COOKIE);
	if (key && keyMatches(key)) {
		// A data request racing the unlock reload: let it through; the
		// navigation sets the session.
		return nav ? startSession(request) : request;
	}
	if (key) return nav ? passwordPage(true) : authRequired([clearCookie(KEY_COOKIE)]);
	return nav ? passwordPage(false) : authRequired();
};
