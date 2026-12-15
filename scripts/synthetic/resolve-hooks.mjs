/*
  A Node module resolution hook: append `.ts` to extensionless relative
  specifiers.

  `@tokenburnmarket/core` is consumed as source (`main: ./src/index.ts`), and
  its own internal imports are extensionless, which Node's type stripping does
  not resolve. Next's and Vitest's loaders do it; bare `node` does not. This
  hook rewrites a relative specifier that resolves to nothing into its `.ts`
  sibling, and touches nothing else, so the script can import core straight
  from source under `node --import ./resolve-hooks.mjs`.
*/
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        !(specifier.startsWith("./") || specifier.startsWith("../")) ||
        error?.code !== "ERR_MODULE_NOT_FOUND"
      ) {
        throw error;
      }
      const parentUrl = context.parentURL ?? import.meta.url;
      const candidate = new URL(`${specifier}.ts`, parentUrl);
      if (existsSync(candidate)) return nextResolve(candidate.href, context);
      throw error;
    }
  },
});