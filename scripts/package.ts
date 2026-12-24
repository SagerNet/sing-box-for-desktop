import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { findBoxDirectory } from "./sing-box";
import { configureReproducibleBuild } from "./reproducibility";
import { readApplicationVersion, readGoVersion } from "./version";
import { buildWaylandMenuModule } from "./waylandMenu";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const singBoxDirectory = findBoxDirectory();
const dashboardDirectory = path.join(repositoryRoot, "dashboard");
const developmentPackage = process.argv[2] === "dev";
const packageArguments = process.argv
  .slice(developmentPackage ? 3 : 2)
  .filter((argument) => argument !== "--");

const sourceDateEpoch = configureReproducibleBuild([
  repositoryRoot,
  singBoxDirectory,
  dashboardDirectory,
]);
const goVersion = readGoVersion();

function goEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, GOTOOLCHAIN: goVersion };
}

function runChecked(
  command: string,
  commandArguments: string[],
  environment?: NodeJS.ProcessEnv,
  workingDirectory = repositoryRoot,
) {
  const result = spawnSync(command, commandArguments, {
    cwd: workingDirectory,
    stdio: "inherit",
    env: environment ?? process.env,
  });
  if (result.error) {
    throw new Error(`${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${command} exited with code ${result.status ?? 1}`);
  }
}

function verifyGoVersion() {
  const result = spawnSync("go", ["env", "GOVERSION"], {
    cwd: singBoxDirectory,
    encoding: "utf-8",
    env: goEnvironment(),
  });
  if (result.error) {
    throw new Error(`go: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`go exited with code ${result.status ?? 1}`);
  }
  const actualVersion = result.stdout.trim();
  if (actualVersion !== goVersion) {
    throw new Error(
      `Go ${goVersion} is required, current version is ${actualVersion}`,
    );
  }
}

function ensureGenerated() {
  if (!fs.existsSync(path.join(repositoryRoot, "dashboard", "package.json"))) {
    throw new Error(
      "dashboard submodule is not initialized, run: git submodule update --init --recursive",
    );
  }
  if (!fs.existsSync(path.join(repositoryRoot, "dashboard", "node_modules"))) {
    runChecked("pnpm", ["-C", "dashboard", "install", "--frozen-lockfile"]);
  }
  runChecked("pnpm", ["-C", "dashboard", "generate"]);
  runChecked("pnpm", ["generate"]);
}

const linuxArchitectures = [
  {
    goArchitecture: "amd64",
    builderArchitectureArgument: "--x64",
    artifactArchitecture: "x64",
  },
  {
    goArchitecture: "arm64",
    builderArchitectureArgument: "--arm64",
    artifactArchitecture: "arm64",
  },
] as const;

const linuxTargets = new Set(["deb", "rpm", "pacman"]);
const linuxPackageName = process.env.SFL_PACKAGE_NAME ?? "sfl";

function packageLinux() {
  const requestedArchitectures = new Set<string>();
  const requestedTargets: string[] = [];
  const supportedArchitectures = new Set<string>(
    linuxArchitectures.map((architecture) => architecture.artifactArchitecture),
  );
  for (const argument of packageArguments) {
    if (supportedArchitectures.has(argument)) {
      requestedArchitectures.add(argument);
    } else if (linuxTargets.has(argument)) {
      requestedTargets.push(argument);
    } else {
      throw new Error(`unknown Linux package argument: ${argument}`);
    }
  }
  const selectedArchitectures = linuxArchitectures.filter(
    (architecture) =>
      requestedArchitectures.size === 0 ||
      requestedArchitectures.has(architecture.artifactArchitecture),
  );
  runChecked("electron-vite", ["build"]);
  const daemonPath = path.join(repositoryRoot, "bin", "sing-box-daemon");
  fs.mkdirSync(path.dirname(daemonPath), { recursive: true });
  for (const architecture of selectedArchitectures) {
    runChecked(
      "go",
      [
        "run",
        "./cmd/internal/build_boxdd",
        `-target=linux/${architecture.goArchitecture}`,
        `-output=${daemonPath}`,
      ],
      goEnvironment(),
      singBoxDirectory,
    );
    buildWaylandMenuModule(
      architecture.artifactArchitecture,
      path.join(
        repositoryRoot,
        "bin",
        "linux",
        architecture.artifactArchitecture,
        "wayland_menu.node",
      ),
    );
    const argumentsList = [
      "--linux",
      ...requestedTargets,
      architecture.builderArchitectureArgument,
      "--config",
      "electron-builder.yml",
      `--config.extraMetadata.version=${readApplicationVersion()}`,
      ...(developmentPackage
        ? [
            "--config.compression=store",
            "--config.linux.artifactName=SFL-${version}-${arch}-dev.${ext}",
            "--config.pacman.artifactName=SFL-${version}-${arch}-dev.pkg.tar.zst",
          ]
        : []),
      ...[...linuxTargets].map(
        (target) => `--config.${target}.packageName=${linuxPackageName}`,
      ),
      "--publish",
      "never",
    ];
    runChecked("electron-builder", argumentsList);
  }
}

try {
  console.info(`[package] SOURCE_DATE_EPOCH=${sourceDateEpoch}`);
  verifyGoVersion();
  ensureGenerated();
  packageLinux();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
