/**
 * Pack every publishable package and import each `exports` subpath under Bun
 * and Node from an install outside this repo.
 *
 * A test inside the workspace cannot catch a bad `files` list: the `bun`
 * condition loads `./src`, and every source file is present in the checkout
 * even when the published tarball omits it.
 *
 * Run after `bun run build` (dist/ is what the `import` condition loads):
 *   bun run check:pack
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bun = process.execPath;

const PACKAGE_DIRS = ["core", "mechanism", "client", "middleware", "agent"] as const;

/** Runtime values FireFlow imports. Types are checked on the packed .d.ts. */
const RUNTIME_SYMBOLS: Record<string, readonly string[]> = {
  "@galactica-net/x402-core": [
    "AZTEC_NETWORKS",
    "SCHEME",
    "generateCorrelationId",
    "parseAztecPaymentExtra",
    "AztecOffchainMessagesSchema",
    "unwrapAztecSdkResult",
  ],
  "@galactica-net/x402-mechanism": ["PaymentRequiredSchema"],
  "@galactica-net/x402-mechanism/exact/facilitator": ["ExactAztecFacilitatorScheme"],
  "@galactica-net/x402-client": ["PaymentTermsMismatchError"],
  "@galactica-net/x402-middleware": ["createPaymentMiddleware"],
};

const TYPE_NAMES: Record<string, readonly string[]> = {
  "@galactica-net/x402-core": [
    "AztecNetwork",
    "FacilitatorAztecSigner",
    "PaymentNoteVerification",
    "PrepareCommitmentResult",
  ],
  "@galactica-net/x402-mechanism": ["PaymentPayload", "ParsedPaymentRequirements"],
  "@galactica-net/x402-middleware": [
    "MiddlewareRequest",
    "MiddlewareResponse",
    "NextFunction",
    "RoutesConfig",
  ],
};

const FORBIDDEN: readonly { re: RegExp; why: string }[] = [
  { re: /(^|\/)__tests__(\/|$)/, why: "tests" },
  { re: /\.(test|spec)\.[cm]?[jt]sx?$/, why: "tests" },
  { re: /(^|\/)fixtures(\/|$)/, why: "fixtures" },
  { re: /(^|\/)__fixtures__(\/|$)/, why: "fixtures" },
  { re: /(^|\/)\.env($|\.)/, why: "secrets" },
  { re: /(^|\/)(keys|deploy|credentials|secrets|inference-manifest)\.json$/, why: "local config or secrets" },
  { re: /(^|\/)\.npmrc$/, why: "local config" },
  { re: /(^|\/)bunfig\.toml$/, why: "local config" },
  { re: /\.(pem|p12|key)$/, why: "secrets" },
];

interface PackageInfo {
  dir: string;
  name: string;
  version: string;
  json: PackageJson;
}

interface PackageJson {
  name: string;
  version: string;
  private?: boolean;
  exports?: Record<string, unknown>;
  dependencies?: Record<string, string>;
}

interface Packed {
  info: PackageInfo;
  tarball: string;
  files: string[];
  json: PackageJson;
}

const failures: string[] = [];

function fail(message: string): void {
  failures.push(message);
  console.error(`FAIL ${message}`);
}

function run(cmd: string, args: string[], cwd: string): { stdout: string; stderr: string } {
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: 300_000,
    env: process.env,
  });
  if (result.error) {
    throw new Error(`${cmd} ${args.join(" ")}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} exited ${result.status}\n${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
  }
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function parseJson(text: string): unknown {
  // bun.lock is JSONC: it allows trailing commas. JSON.parse does not.
  return JSON.parse(text.replace(/,(\s*[}\]])/g, "$1"));
}

function readJson(path: string): PackageJson {
  return parseJson(readFileSync(path, "utf8")) as PackageJson;
}

function loadPackages(): PackageInfo[] {
  const packages: PackageInfo[] = [];
  for (const dirName of PACKAGE_DIRS) {
    const dir = join(repoRoot, "packages", dirName);
    const json = readJson(join(dir, "package.json"));
    if (json.private) throw new Error(`${json.name} is private and should not be in PACKAGE_DIRS`);
    if (!json.exports) throw new Error(`${json.name} has no exports`);
    packages.push({ dir, name: json.name, version: json.version, json });
  }
  return packages;
}

function exportTargets(value: unknown): { bun?: string; import?: string; types?: string } {
  if (typeof value === "string") return { import: value };
  if (value && typeof value === "object") return value as { bun?: string; import?: string; types?: string };
  return {};
}

function specifierFor(pkgName: string, key: string): string {
  if (key === ".") return pkgName;
  if (key.startsWith("./")) return pkgName + key.slice(1);
  throw new Error(`${pkgName} has unsupported export key ${key}`);
}

function listTarball(tarball: string): string[] {
  const { stdout } = run("tar", ["-tzf", tarball], repoRoot);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();
}

function readPackedJson(tarball: string): PackageJson {
  const { stdout } = run("tar", ["-xOf", tarball, "package/package.json"], repoRoot);
  return parseJson(stdout) as PackageJson;
}

function relPacked(path: string): string {
  return path.startsWith("package/") ? path.slice("package/".length) : path;
}

function checkContents(packed: Packed): void {
  console.log(`\n${packed.info.name}@${packed.json.version}  ${packed.files.length} files`);
  for (const file of packed.files) console.log(`  ${file}`);
  const deps = packed.json.dependencies ?? {};
  const pins = Object.entries(deps).filter(([name]) => name.startsWith("@galactica-net/x402-"));
  if (pins.length > 0) {
    console.log("  pins:");
    for (const [name, range] of pins) console.log(`    ${name}@${range}`);
  }
  for (const file of packed.files) {
    const rel = relPacked(file);
    for (const rule of FORBIDDEN) {
      if (rule.re.test(rel)) {
        fail(`${packed.info.name} tarball contains ${rel} (${rule.why})`);
        break;
      }
    }
  }
}

function checkPins(packed: Packed, versions: Map<string, string>): void {
  if (packed.json.version !== packed.info.version) {
    fail(`${packed.info.name} packed version ${packed.json.version} != ${packed.info.version}`);
  }
  for (const [name, range] of Object.entries(packed.json.dependencies ?? {})) {
    const expected = versions.get(name);
    if (expected === undefined) continue;
    if (range !== expected) {
      fail(
        `${packed.info.name} pins ${name}@${range}; expected exact ${expected} (bun pm pack reads these from bun.lock)`,
      );
    }
  }
}

function exportedTypeNames(dts: string): Set<string> {
  const names = new Set<string>();
  const re = /export\s+(?:type\s+)?\{([^}]*)\}/g;
  for (const match of dts.matchAll(re)) {
    for (const part of match[1].split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const alias = trimmed.match(/\bas\s+([A-Za-z_$][\w$]*)\s*$/);
      if (alias) {
        names.add(alias[1]);
        continue;
      }
      const id = trimmed.match(/^(?:type\s+)?([A-Za-z_$][\w$]*)$/);
      if (id) names.add(id[1]);
    }
  }
  return names;
}

function assertBuilt(info: PackageInfo): void {
  for (const [key, value] of Object.entries(info.json.exports ?? {})) {
    const targets = exportTargets(value);
    for (const field of ["import", "types"] as const) {
      const rel = targets[field];
      if (!rel || !rel.startsWith("./")) continue;
      const path = join(info.dir, rel);
      if (!existsSync(path)) {
        throw new Error(`${info.name} export ${key} ${field} -> ${rel} is missing. Run bun run build first.`);
      }
    }
  }
}

function subpaths(info: PackageInfo): { specifier: string; types?: string }[] {
  const exportsMap = info.json.exports ?? {};
  return Object.keys(exportsMap).map((key) => {
    const targets = exportTargets(exportsMap[key]);
    return { specifier: specifierFor(info.name, key), types: targets.types };
  });
}

const importer = `
const specifier = process.argv[2];
const symbols = JSON.parse(process.argv[3]);
const mod = await import(specifier);
const missing = symbols.filter((name) => mod[name] === undefined);
if (missing.length > 0) {
  console.error("undefined: " + missing.join(", "));
  process.exit(2);
}
console.log("ok " + specifier + " (" + Object.keys(mod).length + " exports)");
`;

function importWith(runtime: string, bin: string, extraArgs: string[], installDir: string, specifier: string, symbols: readonly string[]): void {
  const args = [...extraArgs, "import-check.mjs", specifier, JSON.stringify(symbols)];
  const result = spawnSync(bin, args, {
    cwd: installDir,
    encoding: "utf8",
    timeout: 180_000,
    env: process.env,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.error || result.status !== 0) {
    fail(`${runtime} ${specifier}: ${output || result.error?.message || "exit " + result.status}`);
    return;
  }
  console.log(`${runtime} ${output}`);
}

function assertOutsideWorkspace(dir: string): void {
  const root = realpathSync(repoRoot);
  const target = realpathSync(dir);
  if (target === root || target.startsWith(root + sep)) {
    throw new Error(`pack check dir ${target} is inside the workspace ${root}`);
  }
}

function main(): void {
  const packages = loadPackages();
  const versions = new Map(packages.map((pkg) => [pkg.name, pkg.version]));
  const work = mkdtempSync(join(tmpdir(), "x402-pack-check-"));
  const tarballDir = join(work, "tarballs");
  const installDir = join(work, "install");
  mkdirSync(tarballDir);
  mkdirSync(installDir);
  assertOutsideWorkspace(work);
  console.log(`workspace ${repoRoot}`);
  console.log(`install   ${installDir}`);

  try {
    const packed: Packed[] = [];
    for (const info of packages) {
      assertBuilt(info);
      const tarball = join(tarballDir, `${info.name.replace("/", "-")}-${info.version}.tgz`);
      console.log(`\npacking ${info.name}@${info.version}`);
      run(bun, ["pm", "pack", "--ignore-scripts", "--quiet", "--filename", tarball], info.dir);
      packed.push({
        info,
        tarball,
        files: listTarball(tarball),
        json: readPackedJson(tarball),
      });
    }

    for (const item of packed) {
      checkContents(item);
      checkPins(item, versions);
    }

    const dependencies: Record<string, string> = {};
    for (const item of packed) dependencies[item.info.name] = `file:${item.tarball}`;
    writeFileSync(
      join(installDir, "package.json"),
      JSON.stringify(
        {
          name: "x402-pack-check",
          private: true,
          dependencies,
          overrides: dependencies,
        },
        null,
        2,
      ),
    );
    writeFileSync(join(installDir, "import-check.mjs"), importer);

    console.log("\ninstalling tarballs");
    const installed = run(bun, ["install"], installDir);
    if (installed.stdout.trim()) console.log(installed.stdout.trim());

    const lock = parseJson(readFileSync(join(installDir, "bun.lock"), "utf8")) as {
      packages?: Record<string, [string, ...unknown[]]>;
    };
    for (const item of packed) {
      const id = lock.packages?.[item.info.name]?.[0] ?? "";
      if (!id.includes(item.tarball)) {
        fail(`${item.info.name} resolved to ${id || "(missing)"}, not ${item.tarball}`);
      } else {
        console.log(`resolved ${item.info.name} -> ${id}`);
      }
    }

    for (const info of packages) {
      for (const sub of subpaths(info)) {
        const symbols = RUNTIME_SYMBOLS[sub.specifier] ?? [];
        importWith("bun", bun, [], installDir, sub.specifier, symbols);
        importWith("node", "node", [], installDir, sub.specifier, symbols);
        const types = TYPE_NAMES[sub.specifier];
        if (types && sub.types) {
          const dtsPath = join(installDir, "node_modules", info.name, sub.types);
          const names = exportedTypeNames(readFileSync(dtsPath, "utf8"));
          const missing = types.filter((name) => !names.has(name));
          if (missing.length > 0) {
            fail(`${sub.specifier} types missing: ${missing.join(", ")}`);
          } else {
            console.log(`types ${sub.specifier} ok`);
          }
        }
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  console.log("");
  if (failures.length > 0) {
    console.error(`${failures.length} failure(s)`);
    process.exit(1);
  }
  console.log("pack check passed");
}

main();
