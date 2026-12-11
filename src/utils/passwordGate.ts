/**
 * Password read gate: the stored verifier and the reader-session signing key.
 *
 * Pure Web Crypto (`crypto.subtle`), no Obsidian imports, so tsx tests can run
 * it under Node. See infrastructure/assets/lambda/password-edge.js for the
 * edge side of the protocol.
 *
 *   prehash  = sha256hex(password)   (also what older versions persisted)
 *   K        = PBKDF2-SHA256(prehash, salt, iterations, 256 bits)   (browser)
 *   verifier = sha256hex(K)          (baked into the edge fn, persisted here)
 *
 * Nothing persisted in settings lets anyone in: the edge accepts only K, and
 * K needs the PBKDF2 work per password guess. The session signing key comes
 * from a random secret in Obsidian's device-local SecretStorage, bound to the
 * verifier so a password change signs every reader out.
 */

/** OWASP's PBKDF2-HMAC-SHA256 recommendation. Runs in the reader's browser. */
export const PASSWORD_GATE_ITERATIONS = 600_000;
/** Minimum length for a newly chosen site password. */
export const MIN_PASSWORD_LENGTH = 12;
export const DEFAULT_PASSWORD_SESSION_DAYS = 30;
export const MIN_PASSWORD_SESSION_DAYS = 1;
export const MAX_PASSWORD_SESSION_DAYS = 90;

/** What the edge fn needs to check a password, minus any secret. Safe to persist. */
export interface PasswordGateVerifier {
	/** Lowercase hex sha256 of the PBKDF2 output K. */
	verifier: string;
	/** Base64url PBKDF2 salt (16 bytes). */
	salt: string;
	iterations: number;
}

/** The two SecretStorage methods this module uses (Obsidian's `app.secretStorage`). */
export interface SecretStore {
	getSecret(id: string): string | null;
	setSecret(id: string, secret: string): void;
}

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function toBase64Url(bytes: Uint8Array): string {
	let bin = '';
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
	let b64 = text.replace(/-/g, '+').replace(/_/g, '/');
	while (b64.length % 4) b64 += '=';
	return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function randomBytes(n: number): Uint8Array {
	const out = new Uint8Array(n);
	crypto.getRandomValues(out);
	return out;
}

/** Lowercase hex sha256 of a UTF-8 string or raw bytes. */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
	const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
	return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

/** True for a 64-char lowercase hex sha256 (the hash older versions persisted). */
export function isSha256Hex(value: unknown): value is string {
	return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function newSalt(): string {
	return toBase64Url(randomBytes(16));
}

/** K, base64url: exactly what the unlock page puts in its `cpn_pwk` cookie. */
export async function deriveBrowserKey(prehash: string, salt: string, iterations: number): Promise<string> {
	const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(prehash), 'PBKDF2', false, ['deriveBits']);
	const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: fromBase64Url(salt), iterations }, base, 256);
	return toBase64Url(new Uint8Array(bits));
}

/** Build a verifier from a password prehash (sha256hex(password)) with a fresh salt. */
export async function verifierFromPrehash(prehash: string, iterations = PASSWORD_GATE_ITERATIONS): Promise<PasswordGateVerifier> {
	if (!isSha256Hex(prehash)) throw new Error('Expected a lowercase hex sha256 password hash.');
	const salt = newSalt();
	const k = await deriveBrowserKey(prehash, salt, iterations);
	return { verifier: await sha256Hex(fromBase64Url(k)), salt, iterations };
}

export async function verifierFromPassword(password: string, iterations = PASSWORD_GATE_ITERATIONS): Promise<PasswordGateVerifier> {
	return verifierFromPrehash(await sha256Hex(password), iterations);
}

export function isPasswordGateVerifier(value: unknown): value is PasswordGateVerifier {
	const v = value as PasswordGateVerifier | undefined;
	return !!v && isSha256Hex(v.verifier) && typeof v.salt === 'string' && /^[A-Za-z0-9_-]{16,}$/.test(v.salt)
		&& Number.isInteger(v.iterations) && v.iterations >= 100_000;
}

/** Why a newly typed password is unacceptable, or null when it's fine. */
export function passwordProblem(password: string): string | null {
	if ([...password].length < MIN_PASSWORD_LENGTH) {
		return `Use at least ${MIN_PASSWORD_LENGTH} characters for the site password.`;
	}
	return null;
}

export function isValidPasswordSessionDays(days: unknown): days is number {
	return typeof days === 'number' && Number.isInteger(days)
		&& days >= MIN_PASSWORD_SESSION_DAYS && days <= MAX_PASSWORD_SESSION_DAYS;
}

/** The session length a site uses: the stored value, else the default. */
export function effectivePasswordSessionDays(days: unknown): number {
	return isValidPasswordSessionDays(days) ? days : DEFAULT_PASSWORD_SESSION_DAYS;
}

/**
 * Where the gate's master secret lives in SecretStorage. Derived from a hash
 * of the profile id because SecretStorage ids must be lowercase letters,
 * digits and dashes, and profile ids aren't guaranteed to be.
 */
export async function passwordGateSecretId(profileId: string): Promise<string> {
	return `cpn-pwgate-${(await sha256Hex(profileId)).slice(0, 24)}`;
}

/**
 * The profile's master secret, creating one when this device has none
 * (a fresh install, or a different device than the last deploy). `created`
 * tells the caller that readers holding sessions will be signed out.
 */
export async function getOrCreateMasterSecret(store: SecretStore, profileId: string): Promise<{ secret: string; created: boolean }> {
	const id = await passwordGateSecretId(profileId);
	const existing = store.getSecret(id);
	if (existing && /^[0-9a-f]{64}$/.test(existing)) return { secret: existing, created: false };
	const secret = toHex(randomBytes(32));
	store.setSecret(id, secret);
	return { secret, created: true };
}

/** Whether this device already holds the profile's master secret. */
export async function hasMasterSecret(store: SecretStore, profileId: string): Promise<boolean> {
	const existing = store.getSecret(await passwordGateSecretId(profileId));
	return !!existing && /^[0-9a-f]{64}$/.test(existing);
}

/** Hex HMAC-SHA256 key for `cpn_ps`, bound to both the device secret and the verifier. */
export async function deriveSessionKey(masterSecretHex: string, verifier: string): Promise<string> {
	const raw = Uint8Array.from(masterSecretHex.match(/../g) ?? [], (h) => parseInt(h, 16));
	const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('cpn-password-session:' + verifier));
	return toHex(new Uint8Array(mac));
}

/** The `const CFG = {...}` line baked ahead of the password edge fn body. */
export function passwordEdgeCfgLine(gate: PasswordGateVerifier, sessionKey: string, sessionDays: number, realm: string): string {
	const cfg = {
		verifier: gate.verifier,
		salt: gate.salt,
		iterations: gate.iterations,
		sessionKey,
		sessionSeconds: effectivePasswordSessionDays(sessionDays) * 86_400,
		realm,
	};
	return `const CFG = ${JSON.stringify(cfg)};\n`;
}

/**
 * The verifier to deploy, from whatever the author supplied this run:
 *   1. a newly typed password (validated, fresh salt),
 *   2. else the verifier already deployed (unchanged),
 *   3. else the sha256 hash an older version persisted (converted in place).
 */
export async function resolvePasswordGate(input: {
	passwordValue?: string;
	passwordGate?: PasswordGateVerifier;
	passwordHash?: string;
}): Promise<{ gate: PasswordGateVerifier; source: 'typed' | 'existing' | 'legacy' }> {
	if (input.passwordValue) {
		const problem = passwordProblem(input.passwordValue);
		if (problem) throw new Error(problem);
		return { gate: await verifierFromPassword(input.passwordValue), source: 'typed' };
	}
	if (isPasswordGateVerifier(input.passwordGate)) return { gate: input.passwordGate, source: 'existing' };
	if (isSha256Hex(input.passwordHash)) return { gate: await verifierFromPrehash(input.passwordHash), source: 'legacy' };
	throw new Error('Enter the site password.');
}
