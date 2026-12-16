import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, it } from "node:test";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const distRoot = path.resolve(here, "..");
const repoRoot = path.resolve(distRoot, "..");
// Runtime code generation (eval, Function) is unavailable on some serverless
// and edge hosts; Relay's Anthropic path must not depend on it.
const noCodegen = "--disallow-code-generation-from-strings";

// The node:test runner marks its children through this variable; a nested
// `node file.test.js` must run as a standalone test process instead.
function childEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  delete environment["NODE_TEST_CONTEXT"];
  return environment;
}

describe("Anthropic SDK loading", () => {
  it("names the optional SDK with a string-literal dynamic import that tracers can follow", async () => {
    const emitted = await readFile(path.join(distRoot, "src", "anthropic.js"), "utf8");
    // Bundlers and file tracers (Next.js, @vercel/nft, esbuild) only follow
    // import() calls whose specifier is a literal.
    assert.equal(emitted.match(/\bimport\(\s*"@anthropic-ai\/sdk"\s*\)/g)?.length, 1, "expected one literal import(\"@anthropic-ai/sdk\")");
    // esbuild reports an unresolvable import() as a build error unless a
    // rejection handler is attached; hosts without the optional peer rely on it.
    assert.match(emitted, /\bimport\(\s*"@anthropic-ai\/sdk"\s*\)\.catch\(/, "the SDK import must keep its rejection handler");
    assert.doesNotMatch(emitted, /\bimport\(\s*[^\s"'`]/, "a computed import() specifier hides modules from tracing");
    assert.doesNotMatch(emitted, /^\s*import\s[^(]*["']@anthropic-ai\/sdk["']/m, "the optional SDK must not be imported eagerly");
    assert.doesNotMatch(emitted, /\bFunction\(|\beval\(/, "runtime code generation hides modules from tracing");
    const declarations = await readFile(path.join(distRoot, "src", "anthropic.d.ts"), "utf8");
    assert.doesNotMatch(declarations, /@anthropic-ai\/sdk/, "public declarations must not reference SDK types");
  });

  it("serves injected clients and CLI profiles without the optional SDK installed", async () => {
    // Install the built package into a directory with no @anthropic-ai/sdk on
    // its resolution path, the way a consumer that skips the optional peer would.
    const consumer = await mkdtemp(path.join(tmpdir(), "relay-no-sdk-"));
    try {
      const installed = path.join(consumer, "node_modules", "@kontourai", "relay");
      await cp(path.join(distRoot, "src"), path.join(installed, "dist", "src"), { recursive: true });
      await cp(path.join(repoRoot, "package.json"), path.join(installed, "package.json"));
      await writeFile(path.join(consumer, "package.json"), JSON.stringify({ type: "module", private: true }));
      await writeFile(path.join(consumer, "consumer.js"), `
import assert from "node:assert/strict";
await import("@kontourai/relay");
await import("@kontourai/relay/process");
await import("@kontourai/relay/claude-code");
await import("@kontourai/relay/codex");
await import("@kontourai/relay/opencode");
const { createAnthropicRuntime } = await import("@kontourai/relay/anthropic");
const { createModelRuntimeProfile } = await import("@kontourai/relay/runtime-profile");

assert.equal(createModelRuntimeProfile({ profile: "claude-code", model: "fixture-model" }).id, "claude-code:fixture-model");
const client = { async create() {
  return { model: "served", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 2 }, content: [{ type: "text", text: "injected" }] };
} };
const result = await createAnthropicRuntime({ client, model: "m" }).invoke({ messages: [{ role: "user", content: "x" }] });
assert.equal(result.outputText, "injected");

// Only the built-in client path reaches for the SDK, and its absence surfaces
// as a typed invocation failure rather than an import-time crash.
await assert.rejects(
  () => createAnthropicRuntime({ apiKey: "test-key", model: "m" }).invoke({ messages: [{ role: "user", content: "x" }] }),
  (error) => error.name === "ModelInvocationError" && error.code === "RUNTIME_FAILURE"
    && error.cause?.code === "ERR_MODULE_NOT_FOUND" && String(error.cause?.message).includes("@anthropic-ai/sdk"),
);
console.log("consumer-ok");
`);
      const { stdout } = await run(process.execPath, [noCodegen, "consumer.js"], { cwd: consumer, env: childEnvironment() });
      assert.match(stdout, /consumer-ok/);
    } finally {
      await rm(consumer, { recursive: true, force: true });
    }
  });

  // The existing loopback suites run the real SDK against a local HTTP stub and
  // cover retries, timeouts, and telemetry suppression for Relay-built clients.
  for (const suite of ["anthropic.test.js", "anthropic-telemetry.test.js"]) {
    it(`passes the ${suite} loopback suite with code generation disallowed`, async () => {
      const result = await run(process.execPath, [noCodegen, "--test-reporter=tap", path.join(here, suite)], { cwd: repoRoot, env: childEnvironment() })
        .catch((error: { stdout?: string; stderr?: string }) => assert.fail(`${suite} failed without code generation:\n${error.stdout ?? ""}${error.stderr ?? ""}`));
      assert.match(result.stdout, /^# fail 0$/m);
      assert.match(result.stdout, /^# pass [1-9]/m);
    });
  }
});
