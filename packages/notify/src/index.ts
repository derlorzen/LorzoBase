export * from "./routes";
export * from "./vapid";
export * from "./webpush";
export * from "./worker";
export const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
