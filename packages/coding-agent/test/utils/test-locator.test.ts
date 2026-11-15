import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { findAssociatedTest } from "../../src/utils/test-locator";

describe("findAssociatedTest", () => {
	it("detects when the file is itself a test file", () => {
		const currentFile = import.meta.path;
		const result = findAssociatedTest(currentFile, process.cwd());
		expect(result.found).toBe(true);
		expect(result.testPath).toBe(currentFile);
		expect(result.runnerCommand).toContain("bun test");
	});

	it("detects mirrored test file for source file", () => {
		const srcFile = path.resolve(import.meta.dir, "../../src/utils/syntax-validator.ts");
		const result = findAssociatedTest(srcFile, process.cwd());
		expect(result.found).toBe(true);
		expect(result.testPath).toContain("syntax-validator.test.ts");
	});

	it("returns found=false when no associated test exists", () => {
		const nonExistent = path.resolve(import.meta.dir, "../../src/utils/non-existent-xyz-random-12345.ts");
		const result = findAssociatedTest(nonExistent, process.cwd());
		expect(result.found).toBe(false);
		expect(result.testPath).toBeUndefined();
	});
});
