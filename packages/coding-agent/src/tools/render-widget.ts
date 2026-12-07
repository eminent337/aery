/**
 * Generative UI Widget Tool (`render_widget`).
 *
 * Lets the AI generate self-contained interactive HTML/JS/CSS widgets (charts,
 * diagrams, calculators, dashboards) saved under `<agentDir>/widgets/` and
 * served live via WebHubServer (`/widgets/<id>.html`) as well as `file://`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import { WebHubServer } from "../hub/web-hub-server";
import type { ToolSession } from "../sdk";
import { toolResult } from "./tool-result";

const renderWidgetSchema = z.object({
	title: z.string().min(1).describe("Widget title shown in the browser tab and WebHub index"),
	html: z.string().min(1).describe("Self-contained HTML (with inline CSS/JS) for the interactive widget"),
	id: z.string().optional().describe("Optional stable slug/filename (without .html); derived from title if omitted"),
	open_hub: z.boolean().optional().describe("Start local WebHubServer if not already running so a live HTTP URL is available (default true)"),
});

export type RenderWidgetParams = z.infer<typeof renderWidgetSchema>;

export function getWidgetsDir(agentDir = getAgentDir()): string {
	return path.join(agentDir, "widgets");
}

export function sanitizeWidgetSlug(raw: string): string {
	const slug = raw
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	return slug || `widget-${Date.now()}`;
}

export function wrapWidgetHtml(title: string, rawHtml: string): string {
	const trimmed = rawHtml.trim();
	if (/<!doctype\s+html/i.test(trimmed) || /<html[\s>]/i.test(trimmed)) {
		return trimmed;
	}
	const safeTitle = title.replace(/[<>&"]/g, ch => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[ch] ?? ch);
	return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <style>
    :root {
      --background: #0d1117;
      --content: #111827;
      --card: #161b22;
      --card-border: #30363d;
      --border: #30363d;
      --foreground: #e6edf3;
      --muted-foreground: #8b949e;
      --primary: #58a6ff;
      --accent: #79c0ff;
      --success: #3fb950;
      --warning: #d29922;
      --error: #f85149;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --background: #f6f8fa;
        --content: #ffffff;
        --card: #ffffff;
        --card-border: #d0d7de;
        --border: #d0d7de;
        --foreground: #1f2328;
        --muted-foreground: #656d76;
        --primary: #0969da;
        --accent: #0550ae;
        --success: #1a7f37;
        --warning: #9a6700;
        --error: #cf222e;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--background);
      color: var(--foreground);
      line-height: 1.5;
    }
    .aery-widget-shell {
      max-width: 1120px;
      margin: 0 auto;
      background: var(--card);
      border: 1px solid var(--card-border);
      border-radius: 12px;
      padding: 20px;
    }
    .aery-widget-title {
      margin: 0 0 14px 0;
      font-size: 1.1rem;
      font-weight: 600;
      border-bottom: 1px solid var(--card-border);
      padding-bottom: 10px;
    }
  </style>
</head>
<body>
  <div class="aery-widget-shell">
    <h1 class="aery-widget-title">${safeTitle}</h1>
    ${trimmed}
  </div>
</body>
</html>
`;
}

export class RenderWidgetTool implements AgentTool<typeof renderWidgetSchema> {
	readonly name = "render_widget";
	readonly label = "Render Interactive Widget";
	readonly loadMode = "essential";
	readonly summary = "Generate and serve an interactive HTML/JS/CSS widget or visualization";
	readonly description =
		"Create a self-contained interactive HTML/CSS/JS widget (chart, diagram, calculator, dashboard, or visual walkthrough) saved under ~/.aery/agent/widgets/ and served live on the local WebHub (/widgets/<id>.html).";
	readonly parameters = renderWidgetSchema;
	readonly strict = true;

	readonly #cwd: string;
	readonly #agentDir: string;

	constructor(session?: ToolSession, agentDir?: string) {
		this.#cwd = session?.cwd ?? process.cwd();
		this.#agentDir = agentDir ?? getAgentDir();
	}

	async execute(
		_toolCallId: string,
		params: RenderWidgetParams,
		_signal?: AbortSignal,
		_onUpdate?: unknown,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const widgetsDir = getWidgetsDir(this.#agentDir);
		fs.mkdirSync(widgetsDir, { recursive: true, mode: 0o700 });
		const slug = sanitizeWidgetSlug(params.id?.trim() || params.title);
		const filePath = path.join(widgetsDir, `${slug}.html`);
		const finalHtml = wrapWidgetHtml(params.title.trim(), params.html);
		fs.writeFileSync(filePath, finalHtml, { encoding: "utf8", mode: 0o600 });

		let httpUrl: string | undefined = WebHubServer.getActiveBaseUrl()
			? `${WebHubServer.getActiveBaseUrl()}/widgets/${slug}.html`
			: undefined;

		if (!httpUrl && params.open_hub !== false) {
			try {
				const hub = new WebHubServer({ port: 8765, cwd: this.#cwd });
				const started = await hub.start();
				httpUrl = `${started.url}/widgets/${slug}.html`;
			} catch {
				// Fallback to file:// link if port binding is blocked
			}
		}

		const lines = [
			`Rendered interactive widget "${params.title.trim()}"`,
			...(httpUrl ? [`Live WebHub URL: ${httpUrl}`] : []),
			`Local file: file://${filePath}`,
		];

		return toolResult<Record<string, unknown>>({
			id: slug,
			title: params.title.trim(),
			filePath,
			...(httpUrl ? { url: httpUrl } : {}),
		})
			.text(lines.join("\n"))
			.done();
	}
}
