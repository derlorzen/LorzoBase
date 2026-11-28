/**
 * Module boundaries for LorzoBase. Enforced in CI (`pnpm boundaries`).
 * See docs/adr/0003-modular-monolith-boundaries.md
 */
module.exports = {
  forbidden: [
    { name: "no-circular", severity: "error", from: {}, to: { circular: true } },
    {
      name: "packages-must-not-import-apps",
      severity: "error",
      from: { path: "^packages/" },
      to: { path: "^apps/" },
    },
    {
      name: "no-deep-imports-into-other-packages",
      comment: "Packages communicate only through their public entry point (src/index.ts).",
      severity: "error",
      from: { path: "^(packages|apps|tools)/([^/]+)/" },
      to: { path: "^packages/([^/]+)/src/(?!index\\.ts$)", pathNot: "^packages/$2/" },
    },
    {
      name: "undeclared-workspace-dependency",
      comment: "A package may only use workspace packages declared in its own package.json.",
      severity: "error",
      from: { path: "^(packages|apps|tools)/" },
      to: { dependencyTypes: ["npm-no-pkg", "npm-unknown"] },
    },
    {
      name: "core-is-leaf",
      comment: "core and config must not depend on feature modules.",
      severity: "error",
      from: { path: "^packages/(core|config)/" },
      to: { path: "^packages/(?!core|config)" },
    },
    {
      name: "sdk-is-standalone",
      comment: "The SDK runs in browsers and must not pull in server modules.",
      severity: "error",
      from: { path: "^packages/sdk/" },
      to: { path: "^packages/(?!sdk)" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(node_modules|dist|\\.test\\.ts$)" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    combinedDependencies: false,
    enhancedResolveOptions: { exportsFields: ["exports"], conditionNames: ["import", "default"] },
  },
};
