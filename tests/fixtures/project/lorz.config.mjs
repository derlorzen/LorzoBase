export default [
  {
    name: "notes-extra",
    permissions: ["notes.write"],
    routes(app) {
      app.get("/api/v1/notes-extra/ping", async () => ({ pong: true }));
    },
  },
];
