import * as fs from "node:fs";
import * as path from "node:path";

export interface TestLocationResult {
	found: boolean;
	testPath?: string;
	runnerCommand?: string;
}

/**
 * Given a modified source file path, locate its corresponding test file
 * using standard project conventions (adjacent, __tests__, mirrored test/ folder).
 */
export function findAssociatedTest(filePath: string, cwd: string): TestLocationResult {
	const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);

	// If the file itself is a test file, return it directly
	if (/\.(test|spec)\.[jt]sx?$/.test(absPath)) {
		if (fs.existsSync(absPath)) {
			return {
				found: true,
				testPath: absPath,
				runnerCommand: `bun test ${absPath}`,
			};
		}
	}

	const dir = path.dirname(absPath);
	const ext = path.extname(absPath);
	const base = path.basename(absPath, ext);

	const candidates: string[] = [
		// 1. Adjacent: foo.test.ts, foo.spec.ts
		path.join(dir, `${base}.test${ext}`),
		path.join(dir, `${base}.spec${ext}`),
		// 2. __tests__ subdirectory: __tests__/foo.test.ts
		path.join(dir, "__tests__", `${base}.test${ext}`),
		path.join(dir, "__tests__", `${base}.spec${ext}`),
	];

	// 3. Mirrored test directories (e.g. packages/pkg/src/foo.ts -> packages/pkg/test/foo.test.ts)
	if (absPath.includes("/src/")) {
		const mirroredTest = absPath.replace("/src/", "/test/").replace(ext, `.test${ext}`);
		const mirroredTests = absPath.replace("/src/", "/tests/").replace(ext, `.test${ext}`);
		candidates.push(mirroredTest, mirroredTests);
	}

	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			return {
				found: true,
				testPath: candidate,
				runnerCommand: `bun test ${candidate}`,
			};
		}
	}

	return { found: false };
}
