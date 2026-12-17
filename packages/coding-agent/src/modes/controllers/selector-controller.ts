import * as path from "node:path";
import { getOAuthProviders } from "@aryee337/aery-ai/utils/oauth";
import type { OAuthProvider } from "@aryee337/aery-ai/utils/oauth/types";
import { ThinkingLevel } from "@aryee337/aery-core";
import type { Component, OverlayHandle } from "@aryee337/aery-tui";
import { Input, Loader, Spacer, Text } from "@aryee337/aery-tui";
import { getAgentDbPath, getAgentDir, getProjectDir, normalizePathForComparison } from "@aryee337/aery-utils";
import {
	CUSTOM_OPENAI_COMPATIBLE_PROVIDER_ID,
	listCustomOpenAICompatibleProviders,
	removeCustomOpenAICompatibleProvider,
	saveCustomOpenAICompatibleProvider,
	updateCustomOpenAICompatibleProvider,
} from "../../config/custom-openai-compatible";
import { getRoleInfo } from "../../config/model-registry";
import { formatModelSelectorValue } from "../../config/model-resolver";
import { settings } from "../../config/settings";
import { DebugSelectorComponent } from "../../debug";
import { disableProvider, enableProvider } from "../../discovery";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../../discovery/helpers";
import {
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	MarketplaceManager,
} from "../../extensibility/plugins/marketplace";
import {
	getAvailableThemes,
	getSymbolTheme,
	previewTheme,
	setColorBlindMode,
	setSymbolPreset,
	setTheme,
	theme,
} from "../../modes/theme/theme";
import type { InteractiveModeContext } from "../../modes/types";
import { type SessionInfo, SessionManager } from "../../session/session-manager";
import { FileSessionStorage } from "../../session/session-storage";
import { AUTO_THINKING, type ConfiguredThinkingLevel } from "../../thinking";
import {
	isImageProviderPreference,
	isSearchProviderPreference,
	setPreferredImageProvider,
	setPreferredSearchProvider,
} from "../../tools";
import { shortenPath } from "../../tools/render-utils";
import { setSessionTerminalTitle } from "../../utils/title-generator";
import { AgentDashboard } from "../components/agent-dashboard";
import { AssistantMessageComponent } from "../components/assistant-message";
import { ConnectHub } from "../components/connect/connect-hub";
import { CustomOpenAICompatibleMenuComponent } from "../components/custom-openai-menu";
import { ExtensionDashboard } from "../components/extensions";
import { HistorySearchComponent } from "../components/history-search";
import { PluginMarketplaceHub } from "../components/marketplace/plugin-marketplace-hub";
import { ModelSelectorComponent } from "../components/model-selector";
import { OAuthSelectorComponent } from "../components/oauth-selector";
import { PluginSelectorComponent } from "../components/plugin-selector";
import { SessionObserverOverlayComponent } from "../components/session-observer-overlay";
import { SessionSelectorComponent } from "../components/session-selector";
import { SettingsSelectorComponent } from "../components/settings-selector";
import { SkillsHub } from "../components/skills/skills-hub";
import { MediaStateManager } from "../components/studio/media-state";
import { DiffOverlayComponent } from "../components/diff-overlay";
import { TranscriptOverlayComponent } from "../components/transcript-overlay";
import { AeryMediaStudioOverlay } from "../components/studio/media-studio-overlay";
import { AeryStudioOverlay } from "../components/studio/studio-overlay";
import { ToolExecutionComponent } from "../components/tool-execution";
import { TreeSelectorComponent } from "../components/tree-selector";
import { UserMessageSelectorComponent } from "../components/user-message-selector";
import type { SessionObserverRegistry } from "../session-observer-registry";

const CALLBACK_SERVER_PROVIDERS = new Set<OAuthProvider>([
	"anthropic",
	"openai-codex",
	"gitlab-duo",
	"google-antigravity",
]);

const MANUAL_LOGIN_TIP = "Tip: You can complete pairing with /login <redirect URL>.";

export class SelectorController {
	constructor(private ctx: InteractiveModeContext) {}

	async #refreshOAuthProviderAuthState(): Promise<void> {
		const oauthProviders = getOAuthProviders();
		await Promise.all(
			oauthProviders.map(provider =>
				this.ctx.session.modelRegistry
					.getApiKeyForProvider(provider.id, this.ctx.session.sessionId)
					.catch(() => undefined),
			),
		);
	}
	/**
	 * Shows a selector component in place of the editor.
	 * @param create Factory that receives a `done` callback and returns the component and focus target
	 */
	showSelector(create: (done: () => void) => { component: Component; focus: Component }): void {
		this.ctx.isSelectorActive = true;
		const done = () => {
			this.ctx.isSelectorActive = false;
			this.ctx.lastSelectorDismissTime = Date.now();
			this.ctx.editorContainer.clear();
			this.ctx.editorContainer.addChild(this.ctx.editor);
			this.ctx.ui.setFocus(this.ctx.editor);
		};
		const { component, focus } = create(done);
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(component);
		this.ctx.ui.setFocus(focus);
		this.ctx.ui.requestRender();
	}

	showSettingsSelector(): void {
		getAvailableThemes().then(availableThemes => {
			this.showSelector(done => {
				const selector = new SettingsSelectorComponent(
					{
						availableThinkingLevels: [...this.ctx.session.getAvailableThinkingLevels()],
						thinkingLevel: this.ctx.session.thinkingLevel,
						availableThemes,
						cwd: getProjectDir(),
					},
					{
						onChange: (id, value) => this.handleSettingChange(id, value),
						onRequestRender: () => {
							this.ctx.ui.invalidate();
							this.ctx.ui.requestRender();
						},
						onThemePreview: async themeName => {
							const result = await previewTheme(themeName);
							if (result.success) {
								this.ctx.statusLine.invalidate();
								this.ctx.updateEditorTopBorder();
								this.ctx.ui.invalidate();
								this.ctx.ui.requestRender();
							}
						},
						onStatusLinePreview: previewSettings => {
							// Update status line with preview settings
							this.ctx.statusLine.updateSettings({
								preset: settings.get("statusLine.preset"),
								leftSegments: settings.get("statusLine.leftSegments"),
								rightSegments: settings.get("statusLine.rightSegments"),
								separator: settings.get("statusLine.separator"),
								showHookStatus: settings.get("statusLine.showHookStatus"),
								sessionAccent: settings.get("statusLine.sessionAccent"),
								transparent: settings.get("statusLine.transparent"),
								...previewSettings,
							});
							this.ctx.updateEditorTopBorder();
							this.ctx.ui.requestRender();
						},
						getStatusLinePreview: () => {
							// Return the rendered status line for inline preview
							const availableWidth = this.ctx.editor.getTopBorderAvailableWidth(this.ctx.ui.terminal.columns);
							return this.ctx.statusLine.getTopBorder(availableWidth).content;
						},
						onPluginsChanged: () => {
							this.ctx.ui.requestRender();
						},
						onCommandsChanged: () => {
							void this.ctx.refreshSlashCommandState();
							this.ctx.ui.requestRender();
						},
						onCancel: () => {
							done();
							// Restore status line to saved settings
							this.ctx.statusLine.updateSettings({
								preset: settings.get("statusLine.preset"),
								leftSegments: settings.get("statusLine.leftSegments"),
								rightSegments: settings.get("statusLine.rightSegments"),
								separator: settings.get("statusLine.separator"),
								showHookStatus: settings.get("statusLine.showHookStatus"),
								sessionAccent: settings.get("statusLine.sessionAccent"),
								transparent: settings.get("statusLine.transparent"),
							});
							this.ctx.updateEditorTopBorder();
							this.ctx.ui.requestRender();
						},
					},
				);
				return { component: selector, focus: selector };
			});
		});
	}

	showHistorySearch(): void {
		const historyStorage = this.ctx.historyStorage;
		if (!historyStorage) return;

		this.showSelector(done => {
			const component = new HistorySearchComponent(
				historyStorage,
				prompt => {
					done();
					this.ctx.editor.setText(prompt);
					this.ctx.ui.requestRender();
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
			);
			return { component, focus: component };
		});
	}

	/**
	 * Show the Extension Control Center dashboard.
	 * Fullscreen interactive overlay with 2-column inventory, live inspector, and master switches.
	 */
	async showExtensionsDashboard(): Promise<void> {
		let overlayHandle: OverlayHandle | undefined;

		const done = () => {
			overlayHandle?.hide();
			this.ctx.ui.requestRender();
		};

		const dashboard = await ExtensionDashboard.create(
			this.ctx.sessionManager.getCwd(),
			this.ctx.settings,
			this.ctx.ui.terminal.rows,
		);
		dashboard.onClose = done;
		dashboard.onRequestRender = () => this.ctx.ui.requestRender();

		overlayHandle = this.ctx.ui.showOverlay(dashboard, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		this.ctx.ui.setFocus(dashboard);
		this.ctx.ui.requestRender();
	}

	/**
	 * Handle setting changes from the settings selector.
	 * Most settings are saved directly via SettingsManager in the definitions.
	 * This handles side effects and session-specific settings.
	 */
	handleSettingChange(id: string, value: unknown): void {
		// Discovery provider toggles
		if (id.startsWith("discovery.")) {
			const providerId = id.replace("discovery.", "");
			if (value) {
				enableProvider(providerId);
			} else {
				disableProvider(providerId);
			}
			return;
		}

		switch (id) {
			// Session-managed settings (not in SettingsManager)
			case "autoCompact":
				this.ctx.session.setAutoCompactionEnabled(value as boolean);
				this.ctx.statusLine.setAutoCompactEnabled(value as boolean);
				break;
			case "steeringMode":
				this.ctx.session.setSteeringMode(value as "all" | "one-at-a-time");
				break;
			case "followUpMode":
				this.ctx.session.setFollowUpMode(value as "all" | "one-at-a-time");
				break;
			case "interruptMode":
				this.ctx.session.setInterruptMode(value as "immediate" | "wait");
				break;
			case "thinkingLevel":
			case "defaultThinkingLevel":
				this.ctx.session.setThinkingLevel(value as ConfiguredThinkingLevel, true);
				this.ctx.statusLine.invalidate();
				this.ctx.updateEditorBorderColor();
				break;

			case "clearOnShrink":
				this.ctx.ui.setClearOnShrink(value as boolean);
				break;

			case "autocompleteMaxVisible":
				this.ctx.editor.setAutocompleteMaxVisible(typeof value === "number" ? value : Number(value));
				break;

			// Settings with UI side effects
			case "showImages":
				for (const child of this.ctx.chatContainer.children) {
					if (child instanceof ToolExecutionComponent) {
						child.setShowImages(value as boolean);
					}
				}
				break;
			case "hideThinking":
				this.ctx.hideThinkingBlock = value as boolean;
				this.ctx.session.agent.hideThinkingSummary = value as boolean;
				for (const child of this.ctx.chatContainer.children) {
					if (child instanceof AssistantMessageComponent) {
						child.setHideThinkingBlock(value as boolean);
					}
				}
				this.ctx.chatContainer.clear();
				this.ctx.rebuildChatFromMessages();
				break;
			case "theme": {
				setTheme(value as string, true).then(result => {
					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorTopBorder();
					this.ctx.ui.invalidate();
					if (!result.success) {
						this.ctx.showError(`Failed to load theme "${value}": ${result.error}\nFell back to dark theme.`);
					}
				});
				break;
			}
			case "symbolPreset": {
				setSymbolPreset(value as "unicode" | "nerd" | "ascii").then(() => {
					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorTopBorder();
					this.ctx.ui.invalidate();
				});
				break;
			}
			case "colorBlindMode": {
				setColorBlindMode(value === "true" || value === true).then(() => {
					this.ctx.ui.invalidate();
				});
				break;
			}
			case "temperature": {
				const temp = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.temperature = temp >= 0 ? temp : undefined;
				break;
			}
			case "topP": {
				const topP = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.topP = topP >= 0 ? topP : undefined;
				break;
			}
			case "topK": {
				const topK = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.topK = topK >= 0 ? topK : undefined;
				break;
			}
			case "minP": {
				const minP = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.minP = minP >= 0 ? minP : undefined;
				break;
			}
			case "presencePenalty": {
				const presencePenalty = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.presencePenalty = presencePenalty >= 0 ? presencePenalty : undefined;
				break;
			}
			case "repetitionPenalty": {
				const repetitionPenalty = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.repetitionPenalty = repetitionPenalty >= 0 ? repetitionPenalty : undefined;
				break;
			}
			case "statusLinePreset":
			case "statusLine.preset":
			case "statusLineSeparator":
			case "statusLine.separator":
			case "statusLineShowHooks":
			case "statusLine.showHookStatus":
			case "statusLine.sessionAccent":
			case "statusLine.transparent":
			case "statusLineSegments":
			case "statusLineModelThinking":
			case "statusLinePathAbbreviate":
			case "statusLinePathMaxLength":
			case "statusLinePathStripWorkPrefix":
			case "statusLineGitShowBranch":
			case "statusLineGitShowStaged":
			case "statusLineGitShowUnstaged":
			case "statusLineGitShowUntracked":
			case "statusLineTimeFormat":
			case "statusLineTimeShowSeconds": {
				const statusLineSettings = {
					preset: settings.get("statusLine.preset"),
					leftSegments: settings.get("statusLine.leftSegments"),
					rightSegments: settings.get("statusLine.rightSegments"),
					separator: settings.get("statusLine.separator"),
					showHookStatus: settings.get("statusLine.showHookStatus"),
					sessionAccent: settings.get("statusLine.sessionAccent"),
					transparent: settings.get("statusLine.transparent"),
					segmentOptions: settings.get("statusLine.segmentOptions"),
				};
				this.ctx.statusLine.updateSettings(statusLineSettings);
				this.ctx.updateEditorTopBorder();
				this.ctx.ui.requestRender();
				break;
			}

			// Provider settings - update runtime preferences
			case "providers.webSearch":
				if (typeof value === "string" && isSearchProviderPreference(value)) {
					setPreferredSearchProvider(value);
				}
				break;
			case "providers.image":
				if (isImageProviderPreference(value)) {
					setPreferredImageProvider(value);
				}
				break;

			// MCP update injection - live subscribe/unsubscribe
			case "mcp.notifications":
				this.ctx.mcpManager?.setNotificationsEnabled(value as boolean);
				break;

			// All other settings are handled by the definitions (get/set on SettingsManager)
			// No additional side effects needed
		}
	}

	showModelSelector(options?: { temporaryOnly?: boolean }): void {
		this.showSelector(done => {
			const selector = new ModelSelectorComponent(
				this.ctx.ui,
				this.ctx.session.model,
				this.ctx.settings,
				this.ctx.session.modelRegistry,
				this.ctx.session.scopedModels,
				async (model, role, thinkingLevel, selector) => {
					// `auto` is session-global: never baked into a per-role model value
					// (it can't round-trip through `model:<level>`). Apply it to the session
					// separately and persist via `defaultThinkingLevel`.
					const isAuto = thinkingLevel === AUTO_THINKING;
					const concreteThinking = isAuto ? undefined : thinkingLevel;
					try {
						if (role === null) {
							// Temporary: update agent state but don't persist the model to settings
							await this.ctx.session.setModelTemporary(model);
							if (isAuto) {
								this.ctx.session.setThinkingLevel(AUTO_THINKING, true);
							}
							this.ctx.statusLine.invalidate();
							this.ctx.updateEditorBorderColor();
							this.ctx.showStatus(`Temporary model: ${selector ?? model.id}`);
							done();
							this.ctx.ui.requestRender();
						} else if (role === "default") {
							// Default: update agent state and persist
							await this.ctx.session.setModel(model, role, {
								selector,
								thinkingLevel: concreteThinking,
								persist: true,
							});
							if (isAuto) {
								this.ctx.session.setThinkingLevel(AUTO_THINKING, true);
							} else if (concreteThinking && concreteThinking !== ThinkingLevel.Inherit) {
								this.ctx.session.setThinkingLevel(concreteThinking);
							}
							this.ctx.statusLine.invalidate();
							this.ctx.updateEditorBorderColor();
							this.ctx.showStatus(`Default model: ${selector ?? model.id}`);
							// Don't call done() - selector stays open for role assignment
						} else {
							// Other roles (smol, slow): just update settings, not current model
							this.ctx.settings.setModelRole(
								role,
								formatModelSelectorValue(selector ?? `${model.provider}/${model.id}`, concreteThinking),
							);
							if (isAuto) {
								this.ctx.session.setThinkingLevel(AUTO_THINKING, true);
							}
							const roleInfo = getRoleInfo(role, settings);
							const roleLabel = roleInfo?.name ?? role;
							this.ctx.showStatus(`${roleLabel} model: ${selector ?? model.id}`);
							// Don't call done() - selector stays open
						}
					} catch (error) {
						this.ctx.showError(error instanceof Error ? error.message : String(error));
					}
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
				options,
			);
			return { component: selector, focus: selector };
		});
	}

	async showPluginSelector(mode: "install" | "uninstall" = "install"): Promise<void> {
		const mgr = new MarketplaceManager({
			marketplacesRegistryPath: getMarketplacesRegistryPath(),
			installedRegistryPath: getInstalledPluginsRegistryPath(),
			projectInstalledRegistryPath: (await resolveActiveProjectRegistryPath(getProjectDir())) ?? undefined,
			marketplacesCacheDir: getMarketplacesCacheDir(),
			pluginsCacheDir: getPluginsCacheDir(),
			clearPluginRootsCache: clearPluginRootsAndCaches,
		});

		const [marketplaces, installed] = await Promise.all([mgr.listMarketplaces(), mgr.listInstalledPlugins()]);
		const installedIds = new Set(installed.map(p => p.id));

		if (mode === "uninstall") {
			// Show only installed plugins for uninstall
			const items = installed.map(p => {
				const entry = p.entries[0];
				const atIdx = p.id.lastIndexOf("@");
				const pluginName = atIdx > 0 ? p.id.slice(0, atIdx) : p.id;
				const mkt = atIdx > 0 ? p.id.slice(atIdx + 1) : "unknown";
				return {
					plugin: { name: pluginName, version: entry?.version, description: undefined as string | undefined },
					marketplace: mkt,
					scope: p.scope,
				};
			});
			this.showSelector(done => {
				const selector = new PluginSelectorComponent(marketplaces.length, items, new Set(), {
					onSelect: async (name, marketplace, scope) => {
						done();
						const pluginId = `${name}@${marketplace}`;
						this.ctx.showStatus(`Uninstalling ${pluginId}...`);
						this.ctx.ui.requestRender();
						try {
							await mgr.uninstallPlugin(pluginId, scope);
							this.ctx.showStatus(`Uninstalled ${pluginId}`);
						} catch (err) {
							this.ctx.showStatus(`Uninstall failed: ${err}`);
						}
						this.ctx.ui.requestRender();
					},
					onCancel: () => {
						done();
						this.ctx.ui.requestRender();
					},
				});
				return { component: selector, focus: selector.getSelectList() };
			});
			return;
		}

		// Install mode: show all available plugins from all marketplaces
		const allPlugins: Array<{
			plugin: { name: string; version?: string; description?: string };
			marketplace: string;
		}> = [];
		for (const mkt of marketplaces) {
			const plugins = await mgr.listAvailablePlugins(mkt.name);
			for (const plugin of plugins) {
				allPlugins.push({ plugin, marketplace: mkt.name });
			}
		}

		this.showSelector(done => {
			const selector = new PluginSelectorComponent(marketplaces.length, allPlugins, installedIds, {
				onSelect: async (name, marketplace) => {
					done();
					this.ctx.showStatus(`Installing ${name} from ${marketplace}...`);
					this.ctx.ui.requestRender();
					try {
						const force = installedIds.has(`${name}@${marketplace}`);
						await mgr.installPlugin(name, marketplace, { force });
						this.ctx.showStatus(`Installed ${name} from ${marketplace}`);
					} catch (err) {
						this.ctx.showStatus(`Install failed: ${err}`);
					}
					this.ctx.ui.requestRender();
				},
				onCancel: () => {
					done();
					this.ctx.ui.requestRender();
				},
			});
			return { component: selector, focus: selector.getSelectList() };
		});
	}

	showUserMessageSelector(): void {
		const userMessages = this.ctx.session.getUserMessagesForBranching();

		if (userMessages.length === 0) {
			this.ctx.showStatus("No messages to branch from");
			return;
		}

		this.showSelector(done => {
			const selector = new UserMessageSelectorComponent(
				userMessages.map(m => ({ id: m.entryId, text: m.text })),
				async entryId => {
					const result = await this.ctx.session.branch(entryId);
					if (result.cancelled) {
						// Hook cancelled the branch
						done();
						this.ctx.ui.requestRender();
						return;
					}

					this.ctx.chatContainer.clear();
					this.ctx.renderInitialMessages(undefined, { clearTerminalHistory: true });
					this.ctx.editor.setText(result.selectedText);
					done();
					this.ctx.showStatus("Branched to new session");
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
			);
			return { component: selector, focus: selector.getMessageList() };
		});
	}

	showTreeSelector(): void {
		const tree = this.ctx.sessionManager.getTree();
		const realLeafId = this.ctx.sessionManager.getLeafId();

		if (tree.length === 0) {
			this.ctx.showStatus("No entries in session");
			return;
		}

		this.showSelector(done => {
			const selector = new TreeSelectorComponent(
				tree,
				realLeafId,
				this.ctx.ui.terminal.rows,
				async (entryId, options) => {
					// Selecting the current leaf is a no-op (already there)
					if (entryId === realLeafId) {
						done();
						this.ctx.showStatus("Already at this point");
						return;
					}

					// Ask about summarization
					done(); // Close selector first

					// Loop until user makes a complete choice or cancels to tree
					// Shift+Enter in the tree selector pre-answers "Summarize" and
					// skips the prompt entirely.
					let wantsSummary = options.summarize;
					let customInstructions: string | undefined;

					const branchSummariesEnabled = settings.get("branchSummary.enabled");

					while (!wantsSummary && branchSummariesEnabled) {
						const summaryChoice = await this.ctx.showHookSelector("Summarize branch?", [
							"No summary",
							"Summarize",
							"Summarize with custom prompt",
						]);

						if (summaryChoice === undefined) {
							// User pressed escape - re-show tree selector
							this.showTreeSelector();
							return;
						}

						wantsSummary = summaryChoice !== "No summary";

						if (summaryChoice === "Summarize with custom prompt") {
							customInstructions = await this.ctx.showHookEditor("Custom summarization instructions");
							if (customInstructions === undefined) {
								// User cancelled - loop back to summary selector
								continue;
							}
						}

						// User made a complete choice
						break;
					}

					// Set up escape handler and loader if summarizing
					let summaryLoader: Loader | undefined;
					const originalOnEscape = this.ctx.editor.onEscape;

					if (wantsSummary) {
						this.ctx.editor.onEscape = () => {
							this.ctx.session.abortBranchSummary();
						};
						this.ctx.chatContainer.addChild(new Spacer(1));
						summaryLoader = new Loader(
							this.ctx.ui,
							spinner => theme.fg("accent", spinner),
							text => theme.fg("muted", text),
							"Summarizing branch... (esc to cancel)",
							getSymbolTheme().spinnerFrames,
						);
						this.ctx.statusContainer.addChild(summaryLoader);
						this.ctx.ui.requestRender();
					}

					try {
						const result = await this.ctx.session.navigateTree(entryId, {
							summarize: wantsSummary,
							customInstructions,
						});

						if (result.aborted) {
							// Summarization aborted - re-show tree selector
							this.ctx.showStatus("Branch summarization cancelled");
							this.showTreeSelector();
							return;
						}
						if (result.cancelled) {
							this.ctx.showStatus("Navigation cancelled");
							return;
						}

						// Update UI — pass the context built by navigateTree to skip a second O(N) walk.
						this.ctx.chatContainer.clear();
						this.ctx.renderInitialMessages(result.sessionContext, { clearTerminalHistory: true });
						await this.ctx.reloadTodos();
						if (result.editorText && !this.ctx.editor.getText().trim()) {
							this.ctx.editor.setText(result.editorText);
						}
						this.ctx.showStatus("Navigated to selected point");
					} catch (error) {
						this.ctx.showError(error instanceof Error ? error.message : String(error));
					} finally {
						if (summaryLoader) {
							summaryLoader.stop();
							this.ctx.statusContainer.clear();
						}
						this.ctx.editor.onEscape = originalOnEscape;
					}
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
				(entryId, label) => {
					this.ctx.sessionManager.appendLabelChange(entryId, label);
					this.ctx.ui.requestRender();
				},
				settings.get("treeFilterMode"),
			);
			return { component: selector, focus: selector };
		});
	}

	async showSessionSelector(): Promise<void> {
		const sessions = await SessionManager.list(
			this.ctx.sessionManager.getCwd(),
			this.ctx.sessionManager.getSessionDir(),
		);
		// Current folder has no sessions: preload the global list so the picker
		// can open straight into all-projects scope instead of dead-ending.
		let allSessions: SessionInfo[] | undefined;
		let startInAllScope = false;
		if (sessions.length === 0) {
			allSessions = await SessionManager.listAll();
			startInAllScope = allSessions.length > 0;
		}
		const historyStorage = this.ctx.historyStorage;
		const historyMatcher = historyStorage ? (query: string) => historyStorage.matchingSessionIds(query) : undefined;
		this.showSelector(done => {
			const selector = new SessionSelectorComponent(
				sessions,
				async (session: SessionInfo) => {
					done();
					await this.handleResumeSession(session.path);
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
				() => {
					void this.ctx.shutdown();
				},
				{
					onDelete: async (session: SessionInfo) => {
						if (!(await this.#detachActiveSessionBeforeDeletion(session.path))) {
							return false;
						}
						const storage = new FileSessionStorage();
						try {
							await storage.deleteSessionWithArtifacts(session.path);
							return true;
						} catch (err) {
							throw new Error(`Failed to delete session: ${err instanceof Error ? err.message : String(err)}`, {
								cause: err,
							});
						}
					},
					historyMatcher,
					loadAllSessions: () => SessionManager.listAll(),
					allSessions,
					startInAllScope,
				},
			);
			selector.setOnRequestRender(() => this.ctx.ui.requestRender());
			return { component: selector, focus: selector };
		});
	}

	#clearTransientSessionUi(): void {
		if (this.ctx.loadingAnimation) {
			this.ctx.loadingAnimation.stop();
			this.ctx.loadingAnimation = undefined;
		}
		this.ctx.statusContainer.clear();
		this.ctx.pendingMessagesContainer.clear();
		this.ctx.compactionQueuedMessages = [];
		this.ctx.streamingComponent = undefined;
		this.ctx.streamingMessage = undefined;
		this.ctx.pendingTools.clear();
	}

	#refreshSessionTerminalTitle(): void {
		const sessionManager = this.ctx.sessionManager as {
			getSessionName?: () => string | undefined;
			getCwd: () => string;
			titleSource?: "auto" | "user" | undefined;
		};
		setSessionTerminalTitle(sessionManager.getSessionName?.(), sessionManager.getCwd());
	}

	async #detachActiveSessionBeforeDeletion(sessionPath: string): Promise<boolean> {
		const currentSessionFile = this.ctx.sessionManager.getSessionFile();
		if (currentSessionFile !== sessionPath) {
			return true;
		}

		const detached = await this.ctx.session.newSession();
		if (!detached) {
			return false;
		}
		this.#refreshSessionTerminalTitle();

		this.#clearTransientSessionUi();
		this.ctx.statusLine.invalidate();
		this.ctx.statusLine.setSessionStartTime(Date.now());
		this.ctx.updateEditorTopBorder();
		this.ctx.updateEditorBorderColor();
		this.ctx.renderInitialMessages(undefined, { clearTerminalHistory: true });
		await this.ctx.reloadTodos();
		this.ctx.ui.requestRender(true, { clearScrollback: true });
		return true;
	}

	async handleResumeSession(sessionPath: string): Promise<void> {
		this.#clearTransientSessionUi();

		const previousCwd = this.ctx.sessionManager.getCwd();
		// Switch session via AgentSession (emits hook and tool session events). The
		// SessionManager adopts the resumed session's own cwd when it differs.
		await this.ctx.session.switchSession(sessionPath);
		const newCwd = this.ctx.sessionManager.getCwd();
		const movedProject = normalizePathForComparison(newCwd) !== normalizePathForComparison(previousCwd);
		if (movedProject) {
			// Resumed a session from another project: re-point the process and every
			// cwd-derived cache at it before rendering.
			await this.ctx.applyCwdChange(newCwd);
		}
		this.#refreshSessionTerminalTitle();
		this.ctx.updateEditorBorderColor();

		// Clear and re-render the chat
		this.ctx.chatContainer.clear();
		this.ctx.renderInitialMessages(undefined, { clearTerminalHistory: true });
		await this.ctx.reloadTodos();
		this.ctx.showStatus(movedProject ? `Resumed session in ${shortenPath(newCwd)}` : "Resumed session");
	}

	async handleSessionDeleteCommand(): Promise<void> {
		const sessionFile = this.ctx.sessionManager.getSessionFile();
		if (!sessionFile) {
			this.ctx.showError("No session file to delete (in-memory session)");
			return;
		}

		// Check if session file exists (may not exist for brand new sessions)
		const storage = new FileSessionStorage();
		const fileExists = await storage.exists(sessionFile);
		if (!fileExists) {
			this.ctx.showError("Session has not been saved yet");
			return;
		}

		const confirmed = await this.ctx.showHookConfirm(
			"Delete Session",
			"This will permanently delete the current session.\nYou will be returned to the session selector.",
		);

		if (!confirmed) {
			this.ctx.showStatus("Delete cancelled");
			return;
		}

		if (!(await this.#detachActiveSessionBeforeDeletion(sessionFile))) {
			this.ctx.showStatus("Delete cancelled");
			return;
		}

		// Delete the session file and artifacts directory
		await storage.deleteSessionWithArtifacts(sessionFile);

		// Show session selector
		this.ctx.showStatus("Session deleted");
		await this.showSessionSelector();
	}

	async #handleOAuthLogin(providerId: string): Promise<void> {
		this.ctx.showStatus(`Logging in to ${providerId}…`);
		const manualInput = this.ctx.oauthManualInput;
		const useManualInput = CALLBACK_SERVER_PROVIDERS.has(providerId as OAuthProvider);

		if (useManualInput && manualInput.hasPending()) {
			const pendingProvider = manualInput.pendingProviderId ?? "another provider";
			this.ctx.showError(
				`OAuth login already in progress for ${pendingProvider}. Complete or cancel it before starting a new login.`,
			);
			return;
		}

		let manualInputClaim: { promise: Promise<string>; clear: (reason?: string) => void } | undefined;

		try {
			await this.ctx.session.modelRegistry.authStorage.login(providerId as OAuthProvider, {
				onAuth: (info: { url: string; instructions?: string }) => {
					this.ctx.chatContainer.addChild(new Spacer(1));
					this.ctx.chatContainer.addChild(new Text(theme.fg("dim", info.url), 1, 0));
					const hyperlink = `\x1b]8;;${info.url}\x07Click here to login\x1b]8;;\x07`;
					this.ctx.chatContainer.addChild(new Text(theme.fg("accent", hyperlink), 1, 0));
					if (info.instructions) {
						this.ctx.chatContainer.addChild(new Spacer(1));
						this.ctx.chatContainer.addChild(new Text(theme.fg("warning", info.instructions), 1, 0));
					}
					if (useManualInput) {
						this.ctx.chatContainer.addChild(new Spacer(1));
						this.ctx.chatContainer.addChild(
							new Text(
								theme.fg("warning", "Paste authorization code or redirect URL below and press Enter:"),
								1,
								0,
							),
						);
						this.ctx.chatContainer.addChild(new Text(theme.fg("dim", MANUAL_LOGIN_TIP), 1, 0));
						const codeInput = new Input();
						codeInput.onSubmit = () => {
							const code = codeInput.getValue().trim();
							this.ctx.editorContainer.clear();
							this.ctx.editorContainer.addChild(this.ctx.editor);
							this.ctx.ui.setFocus(this.ctx.editor);
							if (code) {
								manualInput.submit(code);
							}
						};
						this.ctx.editorContainer.clear();
						this.ctx.editorContainer.addChild(codeInput);
						this.ctx.ui.setFocus(codeInput);
					}
					this.ctx.ui.requestRender();
					this.ctx.openInBrowser(info.url);
				},
				onPrompt: async (prompt: { message: string; placeholder?: string }) => {
					this.ctx.chatContainer.addChild(new Spacer(1));
					this.ctx.chatContainer.addChild(new Text(theme.fg("warning", prompt.message), 1, 0));
					if (prompt.placeholder) {
						this.ctx.chatContainer.addChild(new Text(theme.fg("dim", prompt.placeholder), 1, 0));
					}
					this.ctx.ui.requestRender();
					const { promise, resolve } = Promise.withResolvers<string>();
					const codeInput = new Input();
					codeInput.onSubmit = () => {
						const code = codeInput.getValue();
						this.ctx.editorContainer.clear();
						this.ctx.editorContainer.addChild(this.ctx.editor);
						this.ctx.ui.setFocus(this.ctx.editor);
						resolve(code);
					};
					this.ctx.editorContainer.clear();
					this.ctx.editorContainer.addChild(codeInput);
					this.ctx.ui.setFocus(codeInput);
					this.ctx.ui.requestRender();
					return promise;
				},
				onProgress: (message: string) => {
					this.ctx.chatContainer.addChild(new Text(theme.fg("dim", message), 1, 0));
					this.ctx.ui.requestRender();
				},
				onManualCodeInput: useManualInput
					? () => {
							if (manualInputClaim) return manualInputClaim.promise;
							const pendingInput = manualInput.tryClaimInput(providerId);
							if (!pendingInput) {
								const pendingProvider = manualInput.pendingProviderId ?? "another provider";
								throw new Error(
									`OAuth login already in progress for ${pendingProvider}. Complete or cancel it before starting a new login.`,
								);
							}
							manualInputClaim = pendingInput;
							return pendingInput.promise;
						}
					: undefined,
			});
			await this.ctx.session.modelRegistry.refresh();
			this.ctx.chatContainer.addChild(new Spacer(1));
			this.ctx.chatContainer.addChild(
				new Text(theme.fg("success", `${theme.status.success} Successfully logged in to ${providerId}`), 1, 0),
			);
			this.ctx.chatContainer.addChild(new Text(theme.fg("dim", `Credentials saved to ${getAgentDbPath()}`), 1, 0));
			this.ctx.ui.requestRender();
		} catch (error: unknown) {
			this.ctx.showError(`Login failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (useManualInput) {
				manualInputClaim?.clear(`Manual OAuth input cleared for ${providerId}`);
			}
		}
	}

	async #handleOAuthLogout(providerId: string): Promise<void> {
		try {
			const authStorage = this.ctx.session.modelRegistry.authStorage;
			if (!authStorage.has(providerId)) {
				const source = authStorage.describeCredentialSource(providerId, this.ctx.session.sessionId);
				const suffix = source ? ` Current auth comes from ${source}; remove that source to log out.` : "";
				this.ctx.showError(`Logout skipped: no stored credentials for ${providerId}.${suffix}`);
				return;
			}

			await authStorage.logout(providerId);
			await this.ctx.session.modelRegistry.refresh();
			this.ctx.chatContainer.addChild(new Spacer(1));
			this.ctx.chatContainer.addChild(
				new Text(theme.fg("success", `${theme.status.success} Successfully logged out of ${providerId}`), 1, 0),
			);
			this.ctx.chatContainer.addChild(
				new Text(theme.fg("dim", `Credentials removed from ${getAgentDbPath()}`), 1, 0),
			);
			const remainingSource = authStorage.describeCredentialSource(providerId, this.ctx.session.sessionId);
			if (remainingSource) {
				this.ctx.chatContainer.addChild(
					new Text(theme.fg("warning", `${providerId} is still authenticated via ${remainingSource}`), 1, 0),
				);
			}
			this.ctx.ui.requestRender();
		} catch (error: unknown) {
			this.ctx.showError(`Logout failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async showOAuthSelector(mode: "login" | "logout", providerId?: string): Promise<void> {
		if (providerId) {
			if (mode === "login") {
				await this.#handleOAuthLogin(providerId);
			} else {
				await this.#handleOAuthLogout(providerId);
			}
			return;
		}

		if (mode === "logout") {
			await this.#refreshOAuthProviderAuthState();
			const oauthProviders = getOAuthProviders();
			const loggedInProviders = oauthProviders.filter(provider =>
				this.ctx.session.modelRegistry.authStorage.has(provider.id),
			);
			if (loggedInProviders.length === 0) {
				this.ctx.showStatus("No stored provider credentials to log out. Remove env or config auth at its source.");
				return;
			}
		}

		this.showSelector(done => {
			const customOpenAIEntry = { id: CUSTOM_OPENAI_COMPATIBLE_PROVIDER_ID, name: "Custom OpenAI Compatible" };
			let selector: OAuthSelectorComponent;
			selector = new OAuthSelectorComponent(
				mode,
				this.ctx.session.modelRegistry.authStorage,
				async (selectedProviderId: string) => {
					selector.stopValidation();
					done();
					if (selectedProviderId === CUSTOM_OPENAI_COMPATIBLE_PROVIDER_ID) {
						await this.#handleCustomOpenAICompatibleLogin();
					} else if (mode === "login") {
						await this.#handleOAuthLogin(selectedProviderId);
					} else {
						await this.#handleOAuthLogout(selectedProviderId);
					}
				},
				() => {
					selector.stopValidation();
					done();
					this.ctx.ui.requestRender();
				},
				{
					validateAuth: async (selectedProviderId: string) => {
						const apiKey = await this.ctx.session.modelRegistry.getApiKeyForProvider(
							selectedProviderId,
							this.ctx.session.sessionId,
						);
						return !!apiKey;
					},
					requestRender: () => {
						this.ctx.ui.requestRender();
					},
					extraProviders: mode === "login" ? [customOpenAIEntry] : [],
				},
			);
			return { component: selector, focus: selector };
		});
	}

	async #handleCustomOpenAICompatibleLogin(): Promise<void> {
		const modelsPath = path.join(getAgentDir(), "models.yml");
		const existing = listCustomOpenAICompatibleProviders(modelsPath);

		if (existing.length > 0) {
			// Show submenu: Add or Delete
			await this.#showCustomOpenAISubmenu(existing, modelsPath);
		} else {
			// No providers yet — go straight to add
			await this.#addCustomOpenAICompatibleProvider(modelsPath);
		}
	}
	async #showCustomOpenAISubmenu(
		existing: { providerId: string; baseUrl: string; models: { id: string; name: string }[] }[],
		modelsPath: string,
	): Promise<void> {
		// First level: Add, Edit, or Delete
		const action = await new Promise<string | null>(resolve => {
			this.showSelector(done => {
				const items = [
					{
						id: "__add__",
						name: "Add new provider",
						description: "Configure a new OpenAI-compatible endpoint",
					},
					{
						id: "__edit__",
						name: "Edit provider",
						description: "Update baseUrl, apiKey, or modelId of an existing provider",
					},
					{
						id: "__delete__",
						name: "Delete provider",
						description: "Remove an existing provider",
					},
				];
				const menu = new CustomOpenAICompatibleMenuComponent(
					"Custom OpenAI Compatible",
					items,
					selected => {
						done();
						resolve(selected.id);
					},
					() => {
						done();
						resolve(null);
					},
				);
				return { component: menu, focus: menu };
			});
		});
		if (action === "__add__") {
			await this.#addCustomOpenAICompatibleProvider(modelsPath);
		} else if (action === "__edit__") {
			await this.#showEditProviderMenu(existing, modelsPath);
		} else if (action === "__delete__") {
			await this.#showDeleteProviderMenu(existing, modelsPath);
		}
	}

	async #showEditProviderMenu(
		existing: { providerId: string; baseUrl: string; models: { id: string; name: string }[] }[],
		modelsPath: string,
	): Promise<void> {
		// Second level: pick which provider to edit
		const selectedId = await new Promise<string | null>(resolve => {
			this.showSelector(done => {
				const items = existing.map(p => ({
					id: p.providerId,
					name: p.baseUrl,
					description: `models: ${p.models.map(m => m.id).join(", ")}`,
				}));
				const menu = new CustomOpenAICompatibleMenuComponent(
					"Select provider to edit",
					items,
					selected => {
						done();
						resolve(selected.id);
					},
					() => {
						done();
						resolve(null);
					},
				);
				return { component: menu, focus: menu };
			});
		});

		if (selectedId) {
			const provider = existing.find(p => p.providerId === selectedId);
			if (provider) {
				await this.#editCustomOpenAICompatibleProvider(modelsPath, provider);
			}
		}
	}

	async #editCustomOpenAICompatibleProvider(
		modelsPath: string,
		provider: { providerId: string; baseUrl: string; models: { id: string; name: string }[] },
	): Promise<void> {
		const restoreEditor = () => {
			this.ctx.editorContainer.clear();
			this.ctx.editorContainer.addChild(this.ctx.editor);
			this.ctx.ui.setFocus(this.ctx.editor);
			this.ctx.ui.requestRender();
		};

		try {
			const baseUrl = (
				await this.#promptInput(`Edit base URL (currently ${provider.baseUrl}):`, provider.baseUrl)
			).trim();

			const currentModelId = provider.models[0]?.id || "";
			const modelId = (
				await this.#promptInput(`Edit model ID (currently ${currentModelId}):`, currentModelId)
			).trim();

			const apiKeyInput = (await this.#promptInput("Edit API key (leave blank to keep current):", "")).trim();
			const apiKey = apiKeyInput ? apiKeyInput : undefined;

			updateCustomOpenAICompatibleProvider({
				modelsPath,
				providerId: provider.providerId,
				baseUrl: baseUrl || undefined,
				modelId: modelId || undefined,
				apiKey,
			});

			await this.ctx.session.modelRegistry.refresh();
			restoreEditor();
			this.ctx.showStatus(`Updated ${provider.providerId}.`);
		} catch (error: unknown) {
			restoreEditor();
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (errorMsg !== "Login cancelled") {
				this.ctx.showError(`Failed to edit provider: ${errorMsg}`);
			}
		}
	}

	async #showDeleteProviderMenu(
		existing: { providerId: string; baseUrl: string; models: { id: string; name: string }[] }[],
		modelsPath: string,
	): Promise<void> {
		// Second level: pick which provider to delete
		const selectedId = await new Promise<string | null>(resolve => {
			this.showSelector(done => {
				const items = existing.map(p => ({
					id: p.providerId,
					name: p.baseUrl,
					description: `models: ${p.models.map(m => m.id).join(", ")}`,
				}));
				const menu = new CustomOpenAICompatibleMenuComponent(
					"Select provider to delete",
					items,
					selected => {
						done();
						resolve(selected.id);
					},
					() => {
						done();
						resolve(null);
					},
				);
				return { component: menu, focus: menu };
			});
		});

		if (selectedId) {
			const provider = existing.find(p => p.providerId === selectedId);
			if (provider) {
				await this.#deleteCustomOpenAICompatibleProvider(modelsPath, provider);
			}
		}
	}

	async #addCustomOpenAICompatibleProvider(modelsPath: string): Promise<void> {
		const restoreEditor = () => {
			this.ctx.editorContainer.clear();
			this.ctx.editorContainer.addChild(this.ctx.editor);
			this.ctx.ui.setFocus(this.ctx.editor);
			this.ctx.ui.requestRender();
		};

		try {
			const baseUrl = (await this.#promptInput("Enter base URL:", "https://api.example.com/v1")).trim();
			if (!baseUrl) {
				throw new Error("Base URL cannot be empty.");
			}

			const modelId = (await this.#promptInput("Enter model ID:", "gpt-4o-mini")).trim();
			if (!modelId) {
				throw new Error("Model ID cannot be empty.");
			}

			const apiKey = (await this.#promptInput("Enter API key:", "sk-...")).trim();
			if (!apiKey) {
				throw new Error("API key cannot be empty.");
			}

			const saved = saveCustomOpenAICompatibleProvider({ modelsPath, baseUrl, modelId, apiKey });

			// API key is now written to models.yml directly. ModelRegistry will
			// resolve it via setConfigApiKey() during refresh(). No need for a
			// separate authStorage.set() — the "auth-json" sentinel used to shadow
			// the real key because config overrides take priority over stored creds.
			await this.ctx.session.modelRegistry.refresh();

			restoreEditor();

			const model = this.ctx.session.modelRegistry.find(saved.providerId, saved.modelId);
			if (model) {
				try {
					await this.ctx.session.setModel(model);
				} catch {
					this.ctx.showError(
						`Saved ${saved.providerId}/${saved.modelId}, but selecting it failed. Use /model to select it.`,
					);
				}
			}

			this.ctx.showStatus(`Configured ${saved.providerId}/${saved.modelId}. Use /model to select it.`);
		} catch (error: unknown) {
			restoreEditor();
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (errorMsg !== "Login cancelled") {
				this.ctx.showError(`Failed to configure Custom OpenAI Compatible: ${errorMsg}`);
			}
		}
	}

	async #deleteCustomOpenAICompatibleProvider(
		modelsPath: string,
		provider: { providerId: string; baseUrl: string; models: { id: string; name: string }[] },
	): Promise<void> {
		const restoreEditor = () => {
			this.ctx.editorContainer.clear();
			this.ctx.editorContainer.addChild(this.ctx.editor);
			this.ctx.ui.setFocus(this.ctx.editor);
			this.ctx.ui.requestRender();
		};

		try {
			// Confirm deletion
			const confirm = (await this.#promptInput(`Delete ${provider.providerId} (${provider.baseUrl})? (y/n):`, ""))
				.trim()
				.toLowerCase();

			if (confirm !== "y" && confirm !== "yes") {
				restoreEditor();
				this.ctx.showStatus("Deletion cancelled.");
				return;
			}

			const removed = removeCustomOpenAICompatibleProvider(modelsPath, provider.providerId);
			if (removed) {
				// Clear any stored credentials and config overrides for this provider.
				// The API key lived in models.yml (setConfigApiKey path), so
				// clearConfigApiKeys on the next refresh handles it. Also clear
				// any legacy authStorage entries for clean deletion.
				this.ctx.session.modelRegistry.authStorage.remove(provider.providerId);
				await this.ctx.session.modelRegistry.refresh();
				restoreEditor();
				this.ctx.showStatus(`Removed ${provider.providerId} and its API key.`);
			} else {
				restoreEditor();
				this.ctx.showError(`Provider ${provider.providerId} not found.`);
			}
		} catch (error: unknown) {
			restoreEditor();
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (errorMsg !== "Login cancelled") {
				this.ctx.showError(`Failed to delete provider: ${errorMsg}`);
			}
		}
	}

	async #promptInput(prompt: string, placeholder: string): Promise<string> {
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		const input = new Input();
		const restore = () => {
			this.ctx.editorContainer.clear();
			this.ctx.editorContainer.addChild(this.ctx.editor);
			this.ctx.ui.setFocus(this.ctx.editor);
			this.ctx.ui.requestRender();
		};
		input.onSubmit = () => {
			const value = input.getValue();
			restore();
			resolve(value);
		};
		input.onEscape = () => {
			restore();
			reject(new Error("Login cancelled"));
		};
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(new Text(theme.fg("warning", prompt), 1, 0));
		if (placeholder) {
			this.ctx.editorContainer.addChild(new Text(theme.fg("dim", placeholder), 1, 0));
		}
		this.ctx.editorContainer.addChild(new Text(theme.fg("dim", "Press Escape to cancel"), 1, 0));
		this.ctx.editorContainer.addChild(new Spacer(1));
		this.ctx.editorContainer.addChild(input);
		this.ctx.ui.setFocus(input);
		this.ctx.ui.requestRender();
		return promise;
	}

	showDebugSelector(): void {
		this.showSelector(done => {
			const selector = new DebugSelectorComponent(this.ctx, done);
			return { component: selector, focus: selector };
		});
	}

	showSessionObserver(registry: SessionObserverRegistry): void {
		const observeKeys = this.ctx.keybindings.getKeys("app.session.observe");
		let cleanup: (() => void) | undefined;
		let overlayHandle: OverlayHandle | undefined;

		const done = () => {
			cleanup?.();
			overlayHandle?.hide();
			this.ctx.ui.requestRender();
		};

		// Lazily build the Agent Control Center dashboard for the hub's Agents tab.
		const agentsFactory = () => {
			const activeModel = this.ctx.session.model;
			const activeModelPattern = activeModel ? `${activeModel.provider}/${activeModel.id}` : undefined;
			const defaultModelPattern = this.ctx.settings.getModelRole("default");
			return AgentDashboard.create(getProjectDir(), this.ctx.settings, (process.stdout.rows || 40) - 1, {
				modelRegistry: this.ctx.session.modelRegistry,
				activeModelPattern,
				defaultModelPattern,
			});
		};

		const selector = new SessionObserverOverlayComponent(registry, done, observeKeys, agentsFactory);

		cleanup = registry.onChange(() => {
			selector.refreshFromRegistry();
			this.ctx.ui.requestRender();
		});

		overlayHandle = this.ctx.ui.showOverlay(selector, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		this.ctx.ui.setFocus(selector);
		this.ctx.ui.requestRender();
	}

	showPluginMarketplaceHub(initialTab: "marketplace" | "installed" | "updates" = "marketplace"): void {
		let overlayHandle: OverlayHandle | undefined;

		const done = () => {
			overlayHandle?.hide();
			this.ctx.ui.requestRender();
		};

		const hub = new PluginMarketplaceHub(this.ctx.sessionManager.getCwd(), initialTab);
		hub.onClose = done;
		hub.onRequestRender = () => this.ctx.ui.requestRender();

		overlayHandle = this.ctx.ui.showOverlay(hub, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		this.ctx.ui.setFocus(hub);
		this.ctx.ui.requestRender();
	}

	showConnectHub(): void {
		let overlayHandle: OverlayHandle | undefined;

		const done = () => {
			overlayHandle?.hide();
			this.ctx.ui.requestRender();
		};

		const hub = new ConnectHub(
			this.ctx.sessionManager.getCwd(),
			this.ctx.sessionManager.getSessionFile() ?? undefined,
		);
		hub.onClose = done;
		hub.onRequestRender = () => this.ctx.ui.requestRender();

		overlayHandle = this.ctx.ui.showOverlay(hub, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		this.ctx.ui.setFocus(hub);
		this.ctx.ui.requestRender();
	}

	showSkillsHub(): void {
		let overlayHandle: OverlayHandle | undefined;

		const done = () => {
			overlayHandle?.hide();
			this.ctx.ui.requestRender();
		};

		const hub = new SkillsHub(this.ctx.sessionManager.getCwd(), this.ctx.session.skills);
		hub.onClose = done;
		hub.onRequestRender = () => this.ctx.ui.requestRender();

		overlayHandle = this.ctx.ui.showOverlay(hub, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		this.ctx.ui.setFocus(hub);
		this.ctx.ui.requestRender();
	}

	showStudio(): void {
		let overlayHandle: OverlayHandle | undefined;

		const done = () => {
			overlayHandle?.hide();
			this.ctx.ui.requestRender();
		};

		const studio = new AeryStudioOverlay();
		studio.onClose = done;
		studio.onRequestRender = () => this.ctx.ui.requestRender();

		overlayHandle = this.ctx.ui.showOverlay(studio, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		this.ctx.ui.setFocus(studio);
		this.ctx.ui.requestRender();
	}

	showMediaStudio(): void {
		let overlayHandle: OverlayHandle | undefined;

		const done = () => {
			overlayHandle?.hide();
			this.ctx.ui.requestRender();
		};

		// The media studio runs the real generate_image / generate_video tools,
		// so it needs the live session's model registry + cwd wired in.
		MediaStateManager.instance().setContext({
			modelRegistry: this.ctx.session.modelRegistry,
			sessionId: this.ctx.session.sessionId,
			cwd: this.ctx.sessionManager.getCwd(),
		});

		const studio = new AeryMediaStudioOverlay();
		studio.onClose = done;
		studio.onRequestRender = () => this.ctx.ui.requestRender();

		overlayHandle = this.ctx.ui.showOverlay(studio, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		this.ctx.ui.setFocus(studio);
		this.ctx.ui.requestRender();
	}

	showDiffOverlay(args?: string): void {
		let overlayHandle: OverlayHandle | undefined;

		const done = () => {
			overlayHandle?.hide();
			this.ctx.ui.requestRender();
		};

		const overlay = new DiffOverlayComponent(
			this.ctx.sessionManager.getCwd(),
			args,
			done,
			() => this.ctx.ui.requestRender(),
		);

		overlayHandle = this.ctx.ui.showOverlay(overlay, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		this.ctx.ui.setFocus(overlay);
		this.ctx.ui.requestRender();
	}

	showTranscriptOverlay(): void {
		let overlayHandle: OverlayHandle | undefined;

		const done = () => {
			overlayHandle?.hide();
			this.ctx.ui.requestRender();
		};

		const messages = this.ctx.sessionManager.buildSessionContext().messages;
		const overlay = new TranscriptOverlayComponent(messages, done, () => this.ctx.ui.requestRender());

		overlayHandle = this.ctx.ui.showOverlay(overlay, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		this.ctx.ui.setFocus(overlay);
		this.ctx.ui.requestRender();
	}
}
