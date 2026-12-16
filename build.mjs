import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const shims = path.join(root, "src", "shims");
const require = createRequire(import.meta.url);

const shimFiles = {
  "openclaw/plugin-sdk/account-id": "account-id.ts",
  "openclaw/plugin-sdk/config-mutation": "config-mutation.ts",
  "openclaw/plugin-sdk/temp-path": "temp-path.ts",
  "openclaw/plugin-sdk/hook-runtime": "hook-runtime.ts",
  "openclaw/plugin-sdk/plugin-runtime": "plugin-runtime.ts",
  "openclaw/plugin-sdk/channel-outbound": "channel-outbound.ts",
  "openclaw/plugin-sdk/channel-message": "channel-message.ts",
};

const aliasArgs = Object.entries(shimFiles).map(
  ([specifier, file]) => `--alias:${specifier}=./src/shims/${file}`,
);

// The bundle is ESM, while some bundled CommonJS dependencies still call
// require() for Node built-ins. Supply a real require so esbuild's dynamic
// require fallback works inside the DSH loader.
const requireBanner =
  'import { createRequire as __dshWeixinCreateRequire } from "node:module"; const require = __dshWeixinCreateRequire(import.meta.url);';

const commonArgs = [
  "./src/index.ts",
  "./src/login-cli.ts",
  "--bundle",
  "--platform=node",
  "--format=esm",
  "--target=node22",
  "--outdir=dist",
  "--minify=false",
  "--external:silk-wasm",
  "--legal-comments=inline",
  `--banner:js=${requireBanner}`,
  "--log-level=info",
  ...aliasArgs,
];

/**
 * Find the platform-native esbuild executable installed through its optional
 * dependency. Invoking it directly (with inherited stdio) also works in
 * environments where Node's piped child-process spawns are restricted.
 */
function findNativeEsbuild() {
  const platform = process.platform;
  const arch = process.arch;
  const packageName = `@esbuild/${platform}-${arch}`;
  try {
    const manifest = require.resolve(`${packageName}/package.json`);
    const base = path.dirname(manifest);
    const candidates =
      platform === "win32"
        ? [path.join(base, "esbuild.exe")]
        : [path.join(base, "bin", "esbuild")];
    return candidates.find((candidate) => fs.existsSync(candidate));
  } catch {
    return undefined;
  }
}

await fs.promises.mkdir(path.join(root, "dist"), { recursive: true });
const native = findNativeEsbuild();
if (native) {
  const result = spawnSync(native, commonArgs, {
    cwd: root,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
} else {
  // Fallback for a platform-specific binary that is not exposed as an optional
  // package (for example when a package manager relocates esbuild).
  const { build } = await import("esbuild");
  const openclawShimPlugin = {
    name: "openclaw-plugin-sdk-shims",
    setup(buildApi) {
      buildApi.onResolve({ filter: /^openclaw\/plugin-sdk\// }, (args) => {
        const target = shimFiles[args.path];
        if (!target) {
          return { errors: [{ text: `No DSH shim is registered for ${args.path}` }] };
        }
        return { path: path.join(shims, target) };
      });
    },
  };
  await build({
    absWorkingDir: root,
    entryPoints: {
      index: path.join(root, "src", "index.ts"),
      "login-cli": path.join(root, "src", "login-cli.ts"),
    },
    outdir: path.join(root, "dist"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "bundle",
    plugins: [openclawShimPlugin],
    external: ["silk-wasm"],
    banner: { js: requireBanner },
    sourcemap: false,
    minify: false,
    legalComments: "inline",
    logLevel: "info",
  });
}

await fs.promises.chmod(path.join(root, "dist", "login-cli.js"), 0o755).catch(() => {});
