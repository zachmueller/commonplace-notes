import { Modal, Notice, Setting } from 'obsidian';
import { PublishingProfile } from '../../types';
import { Logger, errorMessage } from '../../utils/logging';
import {
	DEFAULT_PASSWORD_SESSION_DAYS,
	MAX_PASSWORD_SESSION_DAYS,
	MIN_PASSWORD_LENGTH,
	MIN_PASSWORD_SESSION_DAYS,
	effectivePasswordSessionDays,
	hasMasterSecret,
	isPasswordGateVerifier,
	isSha256Hex,
	isValidPasswordSessionDays,
	passwordProblem,
	resolvePasswordGate,
	sha256Hex,
} from '../../utils/passwordGate';
import type { DeploymentConfig } from '../../infrastructure/types';
import { DefinitionContext } from '../context';

/**
 * Rebuild the password read-gate on the current (S3-asset) edge packaging.
 * Delete-and-recreate the cpn-password-<variant> stack (it owns only the edge
 * fn + role + version — no stateful data), then re-point the site's
 * AuthLambdaEdgeArn at the new version. Migrates sites deployed on the old
 * inline template shape and lets any site pick up new edge code.
 *
 * Also how a site moves to the PBKDF2 gate: the persisted verifier is reused,
 * or an older version's sha256 hash is converted, so the password only has to
 * be typed when neither is stored (imported sites) or to change it.
 */
export function openUpgradePasswordGateModal(ctx: DefinitionContext, profile: PublishingProfile): void {
	const { app, plugin } = ctx;
	const state = profile.infrastructureState;
	if (!state || !profile.awsSettings) return;

	const modal = new Modal(app);
	let passwordValue = '';
	const storedGate = isPasswordGateVerifier(profile.readGate?.passwordGate) ? profile.readGate?.passwordGate : undefined;
	const legacyHash = isSha256Hex(profile.readGate?.passwordHash) ? profile.readGate?.passwordHash : undefined;
	const canSkipPassword = !!storedGate || !!legacyHash;
	let sessionDays = effectivePasswordSessionDays(profile.readGate?.passwordSessionDays);

	modal.onOpen = async () => {
		modal.titleEl.setText('Upgrade password gate');

		const notes = [
			'Rebuilds the password gate on the latest edge function. The gate stays active throughout.',
		];
		if (!storedGate) {
			notes.push(legacyHash
				? 'This site still uses the old unsalted password hash. Upgrading converts it to a salted, slow-hash verifier without re-entering the password; readers enter the password once more afterwards.'
				: 'Enter the site password so a verifier can be built for it.');
		} else if (!(await hasMasterSecret(app.secretStorage, profile.id))) {
			notes.push('This device has no session key for this site yet, so readers will enter the password once more.');
		}
		for (const text of notes) modal.contentEl.createEl('p', { text, cls: 'cpn-wizard-description' });

		new Setting(modal.contentEl)
			.setName('Password')
			.setDesc(canSkipPassword
				? `Leave blank to keep the current password, or enter a new one (at least ${MIN_PASSWORD_LENGTH} characters) to change it and sign every reader out.`
				: `The shared read password for this site (at least ${MIN_PASSWORD_LENGTH} characters if you're choosing a new one).`)
			.addText(text => {
				text.inputEl.type = 'password';
				text
					.setPlaceholder(canSkipPassword ? '•••••••• (unchanged)' : 'Enter the site password')
					.onChange(v => { passwordValue = v; });
			});

		new Setting(modal.contentEl)
			.setName('Reader session length (days)')
			.setDesc(`How long an unlocked browser stays unlocked, ${MIN_PASSWORD_SESSION_DAYS}–${MAX_PASSWORD_SESSION_DAYS} days (default ${DEFAULT_PASSWORD_SESSION_DAYS}).`)
			.addText(text => {
				text.inputEl.type = 'number';
				text.inputEl.min = String(MIN_PASSWORD_SESSION_DAYS);
				text.inputEl.max = String(MAX_PASSWORD_SESSION_DAYS);
				text
					.setValue(String(sessionDays))
					.onChange(v => { sessionDays = Number(v); });
			});

		const statusEl = modal.contentEl.createDiv();

		new Setting(modal.contentEl)
			.addButton(btn => btn
				.setButtonText('Cancel')
				.onClick(() => modal.close()))
			.addButton(btn => btn
				.setButtonText('Upgrade')
				.setCta()
				.onClick(async () => {
					if (!passwordValue && !canSkipPassword) {
						new Notice('Enter the site password to continue.');
						return;
					}
					// Typed where nothing is stored (an imported site), the password is the
					// existing one re-entered, so the new minimum doesn't apply. Typed
					// where it could be left blank, it's a change and must meet it.
					const problem = passwordValue && canSkipPassword ? passwordProblem(passwordValue) : null;
					if (problem) {
						new Notice(problem);
						return;
					}
					if (!isValidPasswordSessionDays(sessionDays)) {
						new Notice(`Reader session length must be a whole number of days from ${MIN_PASSWORD_SESSION_DAYS} to ${MAX_PASSWORD_SESSION_DAYS}.`);
						return;
					}
					btn.setDisabled(true);
					btn.setButtonText('Upgrading...');
					statusEl.empty();
					const cfm = plugin.cloudFormationManager;
					const onEvent = (event: { logicalResourceId: string; status: string }) => {
						const line = statusEl.createDiv({ cls: 'cpn-wizard-event-line' });
						if (event.status.includes('FAILED') || event.status.includes('ROLLBACK')) {
							line.addClass('cpn-event-error');
						} else if (event.status.includes('COMPLETE')) {
							line.addClass('cpn-event-success');
						}
						line.setText(`${event.logicalResourceId} - ${event.status}`);
					};
					try {
						const variantName = state.variantName || '';
						const config: DeploymentConfig = {
							profileId: profile.id,
							variantName,
							s3Prefix: profile.awsSettings!.s3Prefix || '',
							customDomain: state.customDomain || '',
							useRoute53: state.useRoute53,
							hostedZoneId: state.hostedZoneId || '',
							hostedZoneName: state.hostedZoneName || '',
							region: state.region || profile.awsSettings!.region,
							awsProfile: profile.awsSettings!.awsProfile,
							originAccessMethod: state.originAccessMethod,
							readGateMode: 'password',
							passwordSessionDays: sessionDays,
						};
						// Re-entering an existing password on a site with nothing stored
						// skips the length rule (resolvePasswordGate would enforce it).
						config.passwordGate = passwordValue && !canSkipPassword
							? (await resolvePasswordGate({ passwordHash: await sha256Hex(passwordValue) })).gate
							: (await resolvePasswordGate({ passwordValue, passwordGate: storedGate, passwordHash: legacyHash })).gate;

						// Delete-and-recreate the password stack so the template-shape
						// change (PasswordHash/Realm params -> AssetsBucket/AssetsKey)
						// is unambiguous. The stack owns no stateful data.
						const pwStackName = cfm.getStackName(variantName, 'password');
						await cfm.forceDeleteStack(pwStackName, profile, 'us-east-1', onEvent);

						const recreated = await cfm.deployPasswordAuthStack(config, profile, onEvent);
						const pwStatus = await cfm.pollStackUntilComplete(recreated, profile, onEvent, 'us-east-1');
						if (pwStatus !== 'CREATE_COMPLETE') {
							throw new Error(`Password stack recreation ended with status: ${pwStatus}`);
						}
						const { edgeFunctionVersionArn } = await cfm.getPasswordAuthOutputs(recreated, profile);

						// Pre-deploy hooks (succeed-with-warning; never blocks).
						await plugin.deployHookManager.runDeployHooks('pre', { profile, outputs: null });

						// Re-point the site distribution at the new edge version.
						await cfm.updateFullStackAuthLambda(
							state.fullStackName!,
							state.originAccessMethod,
							edgeFunctionVersionArn,
							profile,
							state.region,
						);
						const fullStatus = await cfm.pollStackUntilComplete(
							state.fullStackName!, profile, onEvent, state.region,
						);
						if (fullStatus !== 'UPDATE_COMPLETE') {
							throw new Error(`Site update ended with status: ${fullStatus}`);
						}

						state.authLambdaEdgeArn = edgeFunctionVersionArn;
						// The legacy sha256 hash is dropped: the verifier replaces it.
						state.passwordAuth = {
							stackName: recreated,
							edgeFunctionVersionArn,
							passwordGate: config.passwordGate,
							passwordSessionDays: sessionDays,
						};
						profile.readGate = { mode: 'password', passwordGate: config.passwordGate, passwordSessionDays: sessionDays };
						await plugin.saveSettings();
						// Post-deploy hooks — fire once after the reconcile settles. Guarded so a
						// failed outputs fetch cannot turn a successful upgrade into a failure.
						try {
							const outputs = await cfm.getStackOutputs(state.fullStackName!, profile, state.region);
							await plugin.deployHookManager.runDeployHooks('post', { profile, outputs });
						} catch (hookErr) {
							Logger.error('Post-deploy hooks could not run (the password upgrade still succeeded):', hookErr);
							new Notice('Post-deploy hooks could not run (see console); the upgrade succeeded.');
						}
						modal.close();
						ctx.refresh();
						new Notice('Password gate upgraded successfully.');
					} catch (err: unknown) {
						Logger.error('Error upgrading password gate:', err);
						new Notice(`Upgrade failed: ${errorMessage(err)}`);
						btn.setDisabled(false);
						btn.setButtonText('Upgrade');
					}
				}));
	};

	modal.open();
}
