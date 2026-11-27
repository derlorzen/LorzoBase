/**
 * Minimal module system. Each module declares its id, dependencies and lifecycle
 * hooks. The registry validates the dependency graph, rejects cycles and starts
 * modules in topological order (stops in reverse order).
 */
export interface ModuleDefinition<Ctx> {
  id: string;
  dependsOn?: readonly string[];
  /** Absolute path to a directory with SQL migrations (NNNN_name.sql). */
  migrationsDir?: string;
  register?(ctx: Ctx): void | Promise<void>;
  start?(ctx: Ctx): void | Promise<void>;
  stop?(ctx: Ctx): void | Promise<void>;
}

export class ModuleGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModuleGraphError";
  }
}

export function orderModules<Ctx>(
  modules: readonly ModuleDefinition<Ctx>[],
  enabled?: ReadonlySet<string>,
): ModuleDefinition<Ctx>[] {
  const byId = new Map(modules.map((m) => [m.id, m]));
  if (byId.size !== modules.length) throw new ModuleGraphError("duplicate module id");
  const active = modules.filter((m) => !enabled || enabled.has(m.id));
  const activeIds = new Set(active.map((m) => m.id));
  for (const m of active) {
    for (const dep of m.dependsOn ?? []) {
      if (!byId.has(dep)) throw new ModuleGraphError(`module "${m.id}" depends on unknown module "${dep}"`);
      if (!activeIds.has(dep)) {
        throw new ModuleGraphError(`module "${m.id}" requires module "${dep}", which is disabled`);
      }
    }
  }
  const out: ModuleDefinition<Ctx>[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (m: ModuleDefinition<Ctx>, path: string[]) => {
    const s = state.get(m.id);
    if (s === "done") return;
    if (s === "visiting") throw new ModuleGraphError(`dependency cycle: ${[...path, m.id].join(" -> ")}`);
    state.set(m.id, "visiting");
    for (const dep of m.dependsOn ?? []) visit(byId.get(dep) as ModuleDefinition<Ctx>, [...path, m.id]);
    state.set(m.id, "done");
    out.push(m);
  };
  for (const m of active) visit(m, []);
  return out;
}
