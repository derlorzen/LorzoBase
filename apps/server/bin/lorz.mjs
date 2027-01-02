#!/usr/bin/env node
// The workspace CLI must work before the first server build. The container runs cli.mjs directly.
import "tsx/esm";

await import("../src/cli.ts");
