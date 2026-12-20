import { spawn } from "node:child_process";
import { auditSkills, formatSkillAuditReport } from "../skills/audit";
import { installedEndorsedSkillNames, renderEndorsedSkills } from "../skills/endorsed-catalog";
import { getSkillHubClient } from "../skills/hub";
import { commandConsumed } from "./helpers/parse";
import type {
	ParsedSlashCommand,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
} from "./types";

const SKILLS_PACKAGE = "skills@latest";

const AERY_SCOPED_SUBCOMMANDS = new Set(["add", "install", "i", "update", "remove", "rm", "r", "uninstall"]);

const SKILLS_SUBCOMMAND_ALIASES = new Map([
	["install", "add"],
	["uninstall", "remove"],
]);

function hasAgentFlag(args: readonly string[]): boolean {
	return args.some(arg => arg === "-a" || arg === "--agent" || arg.startsWith("--agent="));
}

function optionConsumesNextValue(arg: string): boolean {
	return arg === "-a" || arg === "--agent";
}

function findSubcommandIndex(args: readonly string[]): number {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg.startsWith("-")) {
			if (optionConsumesNextValue(arg)) {
				index++;
			}
			continue;
		}
		return index;
	}
	return -1;
}

function findSubcommand(args: readonly string[]): string | undefined {
	const index = findSubcommandIndex(args);
	return index >= 0 ? args[index] : undefined;
}

function normalizeSkillsSubcommandAliases(args: string[]): void {
	const index = findSubcommandIndex(args);
	if (index < 0) return;
	const alias = SKILLS_SUBCOMMAND_ALIASES.get(args[index]);
	if (alias) {
		args[index] = alias;
	}
}

export function buildSkillsArgs(userArgs: readonly string[]): string[] {
	const args = [...userArgs];
	const subcommand = findSubcommand(args);
	normalizeSkillsSubcommandAliases(args);
	if (subcommand && AERY_SCOPED_SUBCOMMANDS.has(subcommand) && !hasAgentFlag(args)) {
		args.push("--agent", "aery");
	}
	return ["-y", SKILLS_PACKAGE, ...args];
}

async function runSkillCommand(
	userArgs: readonly string[],
	io: { writeln: (t?: string) => Promise<void> | void; writeErr: (t: string) => Promise<void> | void },
	cwd: string,
	installedSkills: readonly { name: string }[] = [],
): Promise<void> {
	const [subcommand, ...restArgs] = userArgs;
	if (subcommand === "audit") {
		const report = auditSkills({ cwd });
		await io.writeln(formatSkillAuditReport(report));
		return;
	}
	if (subcommand === "endorsed" || subcommand === "catalog" || subcommand === "recommended") {
		const installed = new Set(installedSkills.map(skill => skill.name));
		await io.writeln(renderEndorsedSkills(installedEndorsedSkillNames(installed)));
		return;
	}

	const hubClient = getSkillHubClient();

	// 1. Unified skill discovery listing (/skill or /skill list)
	if (!subcommand || subcommand === "list") {
		const catalog = await hubClient.getCatalog();
		const installed = new Set(installedSkills.map(skill => skill.name));

		await io.writeln(`\nDiscovered Skills (${catalog.skills.length + installedSkills.length} total):`);
		await io.writeln(`--------------------------------------------------`);

		// Show installed skills first
		if (installedSkills.length > 0) {
			await io.writeln(`Installed:`);
			for (const s of installedSkills) {
				await io.writeln(`  [installed]  ${s.name}`);
			}
			await io.writeln(``);
		}

		// Show available skills from catalog
		const available = catalog.skills.filter(s => !installed.has(s.name) && !s.installed);
		if (available.length > 0) {
			await io.writeln(`Available to install:`);
			for (const s of available) {
				await io.writeln(`  [available]  ${s.name} (v${s.version}) - ${s.description}`);
				await io.writeln(`               Install: /skill install ${s.name}`);
			}
			await io.writeln(``);
		}
		return;
	}

	// 2. Skill Hub on-demand installation (/skill install <name>)
	const targetSkill = restArgs[0];
	if ((subcommand === "install" || subcommand === "add") && targetSkill && !targetSkill.includes("/")) {
		const catalog = await hubClient.getCatalog();
		const hubEntry = catalog.skills.find(s => s.name === targetSkill);
		if (hubEntry) {
			await io.writeln(`Installing "${targetSkill}" from Aery Skill Hub...`);
			const res = await hubClient.install(targetSkill);
			if (res.success) {
				await io.writeln(res.message);
			} else {
				await io.writeErr(res.message);
			}
			return;
		}
	}

	// 3. Skill Hub on-demand uninstallation (/skill uninstall <name>)
	if ((subcommand === "uninstall" || subcommand === "remove") && targetSkill && !targetSkill.includes("/")) {
		const res = await hubClient.uninstall(targetSkill);
		if (res.success) {
			await io.writeln(res.message);
			return;
		}
	}

	const args = buildSkillsArgs(userArgs);
	const isWindows = process.platform === "win32";

	await io.writeln(`Running: npx ${args.join(" ")}`);

	return new Promise<void>(resolve => {
		const child = spawn("npx", args, {
			cwd,
			stdio: "pipe",
			env: process.env,
			windowsHide: true,
			...(isWindows ? { shell: true } : {}),
		});

		child.stdout?.on("data", (data: Buffer) => {
			void io.writeln(data.toString().trimEnd());
		});

		child.stderr?.on("data", (data: Buffer) => {
			void io.writeErr(data.toString().trimEnd());
		});

		child.once("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") {
				void io.writeErr('npx was not found. Install Node.js (which includes npx) to use "aery skill".');
			} else {
				void io.writeErr(`Failed to run npx ${SKILLS_PACKAGE}: ${error.message}`);
			}
			resolve();
		});

		child.once("close", () => {
			resolve();
		});
	});
}

export const skillCommand: SlashCommandSpec = {
	name: "skill",
	description: "Manage Aery skills",
	allowArgs: true,
	subcommands: [
		{ name: "install", description: "Install a skill" },
		{ name: "uninstall", description: "Uninstall an installed skill" },
		{ name: "list", description: "List discovered skills" },
		{ name: "audit", description: "Audit installed skills for frontmatter, size, scripts, and duplicates" },
		{ name: "endorsed", description: "Show the endorsed skills catalog with install status" },
	],
	handle: async (command: ParsedSlashCommand, runtime: SlashCommandRuntime): Promise<SlashCommandResult> => {
		const userArgs = command.args.trim().split(/\s+/).filter(Boolean);
		const argsToRun = userArgs.length === 0 ? ["list"] : userArgs;

		await runSkillCommand(
			argsToRun,
			{
				writeln: async t => {
					if (t) {
						await runtime.output(t);
					}
				},
				writeErr: async t => await runtime.output(`Error: ${t}`),
			},
			runtime.cwd,
			runtime.session.skills,
		);

		return commandConsumed();
	},
	handleTui: async (command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime): Promise<SlashCommandResult> => {
		const userArgs = command.args.trim().split(/\s+/).filter(Boolean);
		if (userArgs.length === 0) {
			runtime.ctx.showSkillsHub();
			runtime.ctx.editor.setText("");
			return;
		}

		await runSkillCommand(
			userArgs,
			{
				writeln: t => {
					if (t) {
						runtime.ctx.showStatus(t);
					}
				},
				writeErr: t => runtime.ctx.showStatus(`Error: ${t}`),
			},
			runtime.ctx.sessionManager.getCwd(),
			runtime.ctx.session.skills,
		);
		runtime.ctx.editor.setText("");
	},
};
