# SQL migration regression fixtures

These two SQL files are unmodified application migrations from derlorzen/Handball-Planer, v2 commit 854c1dec351f5c239dc57f44b1d371cdb715e5d0. They are used only by the isolated integration test; no application-specific code is included in the LorzoBase runtime or container. The test creates a minimal synthetic predecessor schema, never connects to a real application database, and checks migration application, service-only RPC exposure and cross-club access denial.
