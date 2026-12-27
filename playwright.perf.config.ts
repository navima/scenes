import { defineConfig } from "@playwright/test";

// Measures the targets in requirements.md section 4. Results depend on the computer.
export default defineConfig({ testDir: "tests/perf", workers: 1, timeout: 400_000, reporter: "list" });
