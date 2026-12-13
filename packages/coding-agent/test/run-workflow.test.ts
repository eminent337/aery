import { describe, expect, it } from "bun:test";
import { RunWorkflowTool } from "../src/tools/run-workflow";

describe("RunWorkflowTool (AGY Parity)", () => {
	const tool = new RunWorkflowTool({ cwd: process.cwd() } as any);

	it("rejects when neither script nor script_path is provided", async () => {
		await expect(
			tool.execute("call_1", {
				description: "Missing script",
			}),
		).rejects.toThrow("Provide either 'script' or 'script_path'");
	});

	it("executes script with args, phase, and top-level return", async () => {
		const script = `
phase("Discovery")
total = sum([1, 2, 3, 4, 5])
print(f"Received target: {args.get('target')}")
print(f"Result: {total}")
return {"target": args.get("target"), "total": total}
`;

		const res = await tool.execute("call_2", {
			script,
			description: "Compute sum with phase primitive",
			args: { target: "calculations" },
		});

		expect(res.details?.ok).toBe(true);
		expect(res.details?.phases).toEqual(["Discovery"]);
		expect(res.details?.result).toEqual({ target: "calculations", total: 15 });
		const text = (res.content[0] as { text?: string })?.text ?? "";
		expect(text).toContain("Received target: calculations");
		expect(text).toContain("Result: 15");
	});

	it("executes parallel and pipeline tasks", async () => {
		const script = `
phase("Parallel")
p_results = parallel([lambda: "done-alpha", lambda: "done-beta", lambda: "done-gamma"])
phase("Pipeline")
seq_result = pipeline(2, lambda x: x + 3, lambda x: x * 4)
return {"parallel": p_results, "pipeline": seq_result}
`;

		const res = await tool.execute("call_3", {
			script,
			description: "Parallel and pipeline workflow",
		});

		expect(res.details?.ok).toBe(true);
		expect(res.details?.phases).toEqual(["Parallel", "Pipeline"]);
		expect(res.details?.result).toEqual({
			parallel: ["done-alpha", "done-beta", "done-gamma"],
			pipeline: 20,
		});
	});

	it("surfaces script exceptions cleanly", async () => {
		const script = `
raise ValueError("Intentional workflow failure")
`;

		await expect(
			tool.execute("call_4", {
				script,
				description: "Error handling workflow",
			}),
		).rejects.toThrow("Intentional workflow failure");
	});
});
