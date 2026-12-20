import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "tastyrock-prices-pinger",
		compatibilityDate: "2026-12-20",
		entrypoint: "src/index.js",
		workersDev: false,
		previewUrls: false,
		observability: {
			enabled: true,
		},
		triggers: [
			triggers.scheduled({
				schedule: "*/10 * * * *",
			}),
		],
		env: {
			GITHUB_TOKEN: bindings.secret(),
		},
	},
});
