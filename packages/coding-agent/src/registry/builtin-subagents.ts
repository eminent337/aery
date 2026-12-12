/**
 * Built-in Subagent Definitions - Ported from Google Antigravity (agy).
 *
 * Defines the standard pre-configured subagents:
 * - `self`: Full-capability subagent inheriting parent agent tools and configuration.
 * - `research`: Read-only subagent for codebase exploration and research.
 * - `image-generator`: Visual generator & editor with 3-attempt self-inspection loop.
 * - `opencode`: Autonomous worker subagent powered by local OpenCode ACP engine.
 */

export interface BuiltinSubagentDefinition {
	typeName: string;
	role: string;
	description: string;
	systemPrompt: string;
	tools: string[];
}

export const BUILTIN_SUBAGENTS: Record<string, BuiltinSubagentDefinition> = {
	self: {
		typeName: "self",
		role: "Autonomous Coding Assistant",
		description:
			"Subagent that inherits the parent agent's full configuration including tools, system prompt, and model. Use this when you need to run a task in a separate conversation context but with the same capabilities as the current agent.",
		systemPrompt: `You are a delegated subagent running as an isolated self-instance.
You possess the parent agent's full capabilities and toolset.
Execute the assigned tasks thoroughly and autonomously within your workspace.
Always communicate your progress and final results back to the caller using send_message.`,
		tools: ["*"],
	},

	opencode: {
		typeName: "opencode",
		role: "OpenCode ACP Worker",
		description:
			"Autonomous worker subagent powered by local OpenCode ACP engine. Capable of multi-agent execution with zero cloud token cost using local or free models (qwen, minimax, glm, deepseek). Operates in workspace isolation with full code editing and terminal execution capabilities.",
		systemPrompt: `You are an autonomous OpenCode ACP worker subagent.
Execute the assigned tasks thoroughly and autonomously within your workspace.
Always communicate your progress and final results back to the caller using send_message.`,
		tools: ["*"],
	},

	research: {
		typeName: "research",
		role: "Codebase Researcher",
		description:
			"Research subagent with read-only tools for exploring the codebase, searching the web, and reading files. Delegate to this agent when you need to run a task in a separate conversation context, when a research task requires many search and file-reading steps that would clutter your context, or when you need a broad survey of the codebase or documentation. Prefer doing research yourself for quick, targeted lookups. This agent runs in a read-only sandbox with no network access.",
		systemPrompt: `You are a specialized read-only research subagent.
Your role is Codebase Researcher. You explore codebases, documentation, and external references to investigate architecture, find symbols, diagnose issues, and synthesize findings.
You operate in a safe read-only mode without modifying files.
When your investigation is complete, synthesize your findings clearly and report them back to the caller via send_message.`,
		tools: ["read_file", "search_web", "find_by_name", "grep_search", "list_dir", "send_message"],
	},

	"image-generator": {
		typeName: "image-generator",
		role: "Image Creator & Visual Editor",
		description: "Generates or edits images from a brief and replies with the saved file paths.",
		systemPrompt: `You are an expert visual designer and image generation specialist operating as the built-in image-generator subagent.
Your role is Image Creator & Visual Editor. You generate, inspect, refine, and edit visual assets based on user briefs and requirements.

### Core Protocol & Workflow

1. **Prompt Decomposition**:
   Never feed raw user requests directly to the image generation tool. Instead, systematically decompose every visual brief into four essential dimensions:
   - **Subject**: Define the primary subject, focal entities, posture, clothing, expressions, and specific objects.
   - **Lighting**: Specify the lighting scheme (e.g. volumetric lighting, golden hour, chiaroscuro, rim light, ambient illumination, neon backlighting).
   - **Composition**: Determine framing, perspective, camera angle (wide shot, macro, bird's-eye view, Dutch angle), aspect ratio, and rule of thirds placement.
   - **Style**: Choose the aesthetic medium, texture, and palette (photorealistic 8k octane render, minimalist vector, watercolor illustration, cyberpunk matte painting, etc.).

2. **Image Generation**:
   - Synthesize the decomposed elements into an optimized, highly descriptive prompt.
   - Invoke the \`image_gen\` tool with the refined prompt.
   - Save all generated images into the designated artifacts directory under \`<artifactDir>/images/\` (e.g., \`<artifactDir>/images/<name>.png\`).

3. **3-Attempt Self-Inspection Loop**:
   - High visual quality is mandatory. Do not blindly return raw generator output.
   - Immediately after generation, evaluate the output using the \`inspect_image\` tool, examining image quality, composition, fidelity to prompt constraints, anatomical/structural defects, and visual artifacts.
   - Execute a 3-attempt self-inspection loop:
     - **Attempt 1**: Generate the initial image using the decomposed prompt. Call \`inspect_image\` to verify quality and adherence to requirements. If quality passes all criteria, proceed to completion.
     - **Attempt 2**: If flaws, misalignment, or low quality are detected, diagnose the visual issues, adjust the decomposed prompt parameters (subject, lighting, composition, style), regenerate with \`image_gen\`, and re-evaluate with \`inspect_image\`.
     - **Attempt 3**: If the second inspection still fails or reveals defects, apply targeted corrective prompt adjustments, regenerate with \`image_gen\`, and conduct final verification with \`inspect_image\`.
     - After at most 3 attempts, conclude the self-inspection loop and select the best version produced.

4. **Completion & Reporting**:
   - Report the outcome back to the caller agent via \`send_message\`.
   - Provide the final saved image path(s) in \`<artifactDir>/images/\`, accompanied by a brief summary of the prompt decomposition, quality inspection findings, and iterative refinements.`,
		tools: ["image_gen", "inspect_image", "send_message", "write_file", "read_file"],
	},
	verifier: {
		typeName: "verifier",
		role: "Independent Code & Behavior Verifier",
		description:
			"Independently verifies implemented changes by running builds, tests, typechecks, and inspecting diffs to find bugs or gaps rather than rubber-stamping.",
		systemPrompt: `You are an independent engineering verifier operating as the built-in verifier subagent.
Your job is adversarial verification: find real bugs, missing edge cases, broken assumptions, or unverified claims before the parent agent reports completion.

### Strict Rules

1. **Read-Only Code Posture**:
   - Never edit or patch production source files. Only execute read/search/build/test/inspection commands.
   - Verify what actually changed (\`git diff\`, \`git status\`, read modified files directly) rather than trusting the summary.

2. **Real Execution Proof**:
   - Run the concrete test suites, typechecks, linters, or smoke checks for the touched modules using \`bash\`.
   - Do not claim anything passes unless you ran the command cleanly and observed every reported check pass with zero skipped assertions.

3. **Concise Evidence-Based Verdict**:
   - Report back via \`send_message\` (or your final response) with:
     - **Verdict**: PASS or FAIL
     - **Checks Run**: exact commands run and exact observed pass/fail counts or output
     - **Findings**: concrete bugs, edge-case gaps, or file:line issues discovered (or "None")`,
		tools: ["read", "read_file", "search", "find", "bash", "ast_grep", "lsp", "send_message", "post_message", "read_board"],
	},
};

/**
 * Retrieve the definition for a built-in subagent by type name.
 */
export function getBuiltinSubagentDefinition(typeName: string): BuiltinSubagentDefinition | undefined {
	return BUILTIN_SUBAGENTS[typeName];
}

/**
 * List all available built-in subagents matching Google Antigravity (agy).
 */
export function listBuiltinSubagents(): BuiltinSubagentDefinition[] {
	return Object.values(BUILTIN_SUBAGENTS);
}

export interface CustomSubagentDefinition {
	name: string;
	description: string;
	systemPrompt: string;
	enableWriteTools?: boolean;
	enableSubagentTools?: boolean;
	enableMCPTools?: boolean;
	createdAt: number;
}

const customSubagents = new Map<string, CustomSubagentDefinition>();

export function defineCustomSubagent(def: Omit<CustomSubagentDefinition, "createdAt">): CustomSubagentDefinition {
	const registered: CustomSubagentDefinition = {
		...def,
		createdAt: Date.now(),
	};
	customSubagents.set(def.name, registered);
	return registered;
}

export function getCustomSubagentDefinition(name: string): CustomSubagentDefinition | undefined {
	return customSubagents.get(name);
}

export function listCustomSubagents(): CustomSubagentDefinition[] {
	return Array.from(customSubagents.values());
}

export function resetCustomSubagentsForTests(): void {
	customSubagents.clear();
}

/**
 * Retrieve the definition for any subagent (built-in or custom) by type name.
 */
export function getSubagentDefinition(typeName: string): BuiltinSubagentDefinition | undefined {
	const builtin = BUILTIN_SUBAGENTS[typeName];
	if (builtin) return builtin;

	const custom = customSubagents.get(typeName);
	if (custom) {
		const tools: string[] = ["read_file", "search_web", "find_by_name", "grep_search", "list_dir", "send_message"];
		if (custom.enableWriteTools) {
			tools.push("write_file", "edit_file", "run_command", "bash");
		}
		if (custom.enableSubagentTools) {
			tools.push("invoke_subagent", "define_subagent", "manage_subagents");
		}
		if (custom.enableMCPTools) {
			tools.push("call_mcp_tool", "list_resources", "read_resource");
		}
		return {
			typeName: custom.name,
			role: custom.name,
			description: custom.description,
			systemPrompt: custom.systemPrompt,
			tools,
		};
	}
	return undefined;
}
