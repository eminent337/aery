import { describe, expect, it } from "bun:test";
import { Container, type Component } from "@aryee337/aery-tui";

class MockLoader implements Component {
	stopped = false;
	stop(): void {
		this.stopped = true;
	}
	invalidate(): void {}
	render(): string[] {
		return ["working..."];
	}
}

describe("statusContainer compaction lifecycle", () => {
	it("preserves active loading animation when auto-compaction loader finishes", () => {
		const statusContainer = new Container();
		const workingIndicator = new MockLoader();

		// Initially, working indicator is in status container
		statusContainer.addChild(workingIndicator);
		expect(statusContainer.children).toHaveLength(1);
		expect(statusContainer.children[0]).toBe(workingIndicator);

		// Auto compaction starts and adds its loader
		const autoCompactionLoader = new MockLoader();
		statusContainer.addChild(autoCompactionLoader);
		expect(statusContainer.children).toHaveLength(2);

		// Auto compaction finishes: only the compaction loader must be removed
		autoCompactionLoader.stop();
		statusContainer.removeChild(autoCompactionLoader);

		expect(autoCompactionLoader.stopped).toBe(true);
		expect(statusContainer.children).toHaveLength(1);
		expect(statusContainer.children[0]).toBe(workingIndicator);
	});

	it("re-attaches loading animation if status container was cleared", () => {
		const statusContainer = new Container();
		let loadingAnimation: MockLoader | undefined = new MockLoader();

		statusContainer.addChild(loadingAnimation);
		expect(statusContainer.children).toHaveLength(1);

		// Simulate accidental clear
		statusContainer.clear();
		expect(statusContainer.children).toHaveLength(0);

		// ensureLoadingAnimation logic: if loadingAnimation exists but not in children, re-attach it
		if (loadingAnimation && !statusContainer.children.includes(loadingAnimation)) {
			statusContainer.addChild(loadingAnimation);
		}

		expect(statusContainer.children).toHaveLength(1);
		expect(statusContainer.children[0]).toBe(loadingAnimation);
	});
});
