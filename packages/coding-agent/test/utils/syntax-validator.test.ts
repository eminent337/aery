import { describe, expect, it } from "bun:test";
import { validateSyntax } from "../../src/utils/syntax-validator";

describe("validateSyntax", () => {
	it("accepts valid TypeScript code", () => {
		const res = validateSyntax("test.ts", "const x: number = 42;\nexport function add(a: number, b: number) { return a + b; }");
		expect(res.valid).toBe(true);
		expect(res.error).toBeUndefined();
	});

	it("rejects invalid TypeScript code with syntax error", () => {
		const res = validateSyntax("test.ts", "const x = ; function foo( {");
		expect(res.valid).toBe(false);
		expect(res.error).toContain("Syntax error in .ts code");
	});

	it("accepts valid TSX component", () => {
		const res = validateSyntax("component.tsx", "export const Button = () => <button>Click</button>;");
		expect(res.valid).toBe(true);
	});

	it("accepts valid JSON", () => {
		const res = validateSyntax("data.json", '{"name": "aery", "version": "1.0.0"}');
		expect(res.valid).toBe(true);
	});

	it("rejects malformed JSON", () => {
		const res = validateSyntax("data.json", '{"name": "aery", trailing comma,}');
		expect(res.valid).toBe(false);
		expect(res.error).toContain("Invalid JSON syntax");
	});

	it("passes through non-JS/TS/JSON formats", () => {
		const res = validateSyntax("doc.md", "# Markdown Heading\nUnclosed [bracket");
		expect(res.valid).toBe(true);
	});
});
