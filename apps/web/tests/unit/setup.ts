/** Unmount whatever a test rendered (Testing Library only auto-cleans with vitest globals on). */
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(() => cleanup());

// React only warns about two children with one key, and then shows copies of them with every render
const logError = console.error;
console.error = (...args: unknown[]) => {
  if (String(args[0]).includes("two children with the same key")) throw new Error(`Two children with key ${args[1]}`);
  logError(...args);
};
