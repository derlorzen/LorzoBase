export default {
  name: "shout",
  auth: "public",
  handler: ({ input }) => ({ text: String(input?.text ?? "").toUpperCase() }),
};
