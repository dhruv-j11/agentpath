import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", "**/.agentpath/**", "**/coverage/**"] },
  ...tseslint.configs.recommended,
  // Frozen benchmark fixture: its bytes are recorded by SHA-256 in its suite, so it is not edited for style.
  // Its first parameter keeps the harness's call shape and is intentionally unused.
  {
    files: ["apps/demo-site/src/lab-v2-confirm-site.ts"],
    rules: { "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }] },
  },
);
