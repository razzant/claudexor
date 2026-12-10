/**
 * The pinned publication scanner binary: the Betterleaks release pin (archive
 * and binary digests per platform), where a distribution bundles it, where the
 * provisioner places it, and how the one executable is located and checked
 * (INV-146). `publication-scan.ts` runs it.
 *
 * Self-contained on purpose (Node built-ins, erasable TypeScript only): CI,
 * release staging and the provisioner read this source with Node's type
 * stripping before dependencies are installed.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BETTERLEAKS_VERSION = "1.10.1";

export interface ScannerRelease {
  asset: string;
  archiveSha256: string;
  binarySha256: string;
  binary: string;
}

/** Official v1.10.1 assets (github.com/betterleaks/betterleaks, MIT): archive
 * digests from the release API, binary digests from the extracted archives. */
export const BETTERLEAKS_RELEASES: Readonly<Record<string, ScannerRelease>> = {
  "darwin-arm64": {
    asset: "betterleaks_1.10.1_darwin_arm64.tar.gz",
    archiveSha256: "ca91eb3b006f15478411f235b5e2712fb15cea74f6701ebadc2364efe0af1403",
    binarySha256: "13ac5109fa85a590c7ba6e7f130311e0c60a2bf582c3aac073176c93b46621a8",
    binary: "betterleaks",
  },
  "darwin-x64": {
    asset: "betterleaks_1.10.1_darwin_x64.tar.gz",
    archiveSha256: "1ae2e3885d161918d8ad2e911e205e73f0d9ffba52c85b38126586c52d355ef4",
    binarySha256: "d09400141ae0a155666f22ab974cff27c409c2c968445f7f0fc5958c4c5de62b",
    binary: "betterleaks",
  },
  "linux-arm64": {
    asset: "betterleaks_1.10.1_linux_arm64.tar.gz",
    archiveSha256: "62a63199f9f61a6b5e5a6f58f048493db20fbc8c770014f4d903a4d97886e1bf",
    binarySha256: "a83657a5747c35ed35e0ef9a8a3d60ded4b29713e27856c2fbe7c63a1b972cb0",
    binary: "betterleaks",
  },
  "linux-x64": {
    asset: "betterleaks_1.10.1_linux_x64.tar.gz",
    archiveSha256: "c174b42d7aa60caf58c0c3e555c0e4bed01fe6b0d99a412bce777b5af4ce913e",
    binarySha256: "506082605cad984abd6ecf979a5f00fd6d701bc3ab2104a6029b1d068b3e320c",
    binary: "betterleaks",
  },
  "win32-arm64": {
    asset: "betterleaks_1.10.1_windows_arm64.zip",
    archiveSha256: "f93d26dfc7b939f967c74e3f908b44faec1b1cb6ffb29c75c0a1d7e713ab8f70",
    binarySha256: "ed9ee26a6f1a8d7f042712e524802911e23fd1b1cb0561ecb606b4faab5882d4",
    binary: "betterleaks.exe",
  },
  "win32-x64": {
    asset: "betterleaks_1.10.1_windows_x64.zip",
    archiveSha256: "53d4b37635a999992fb8e1d79f8215279315cbb3b4139314289b69407e79143d",
    binarySha256: "d9946b77870a30838f9a6a3591ea45c9c6530abfb0cf3890d2046b3d42816049",
    binary: "betterleaks.exe",
  },
};

export const BETTERLEAKS_RELEASE_URL = `https://github.com/betterleaks/betterleaks/releases/download/v${BETTERLEAKS_VERSION}`;

/** Where the explicit preparation step fetches a release's official archive. */
export function scannerArchiveUrl(release: ScannerRelease): string {
  return `${BETTERLEAKS_RELEASE_URL}/${release.asset}`;
}

/** Explicit path to a provisioned scanner; it must still match the pin. */
export const SCANNER_PATH_ENV = "CLAUDEXOR_BETTERLEAKS_PATH";

export function scannerReleaseKey(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  return `${platform}-${arch}`;
}

export function scannerRelease(
  platform: string = process.platform,
  arch: string = process.arch,
): ScannerRelease | null {
  return BETTERLEAKS_RELEASES[scannerReleaseKey(platform, arch)] ?? null;
}

function releaseKey(release: ScannerRelease): string {
  return Object.keys(BETTERLEAKS_RELEASES).find((k) => BETTERLEAKS_RELEASES[k] === release) ?? "";
}

/** Where `claudexor scanner prepare` places the pinned binary under a config root;
 * its directory is the unit that activates, with the license beside the binary. */
export function provisionedScannerPath(
  configDir: string,
  release: ScannerRelease | null = scannerRelease(),
): string | null {
  if (!release) return null;
  return join(
    configDir,
    "tools",
    "betterleaks",
    BETTERLEAKS_VERSION,
    releaseKey(release),
    release.binary,
  );
}

/** A distribution's bundled copy for one platform, under its `native/` tree:
 * the macOS app and its update closure carry darwin-arm64 and darwin-x64; each
 * SSH runtime carries only its own target. */
export function bundledScannerLayout(nativeDir: string, key: string) {
  const dir = join(nativeDir, "betterleaks", key);
  const binary = join(dir, BETTERLEAKS_RELEASES[key]?.binary ?? "betterleaks");
  return {
    dir,
    binary,
    license: join(dir, "LICENSE"),
    provenance: join(dir, "provenance.json"),
  };
}

/** The `native/` directory beside the running engine bundle (the app, update
 * closure and SSH runtime layouts); null when this module is not bundled. */
export function defaultBundledNativeDir(): string | null {
  try {
    return fileURLToPath(new URL("./native/", import.meta.url));
  } catch {
    return null;
  }
}

export type ScannerLocation = { ok: true; path: string } | { ok: false; reason: string };

const digestOf = (path: string): string | null => {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
};

/** A bundled binary is the pinned build, or the release's signed copy of it
 * recorded in its provenance (its integrity is the enclosing signed app,
 * update closure or runtime archive, as for every other bundled resource). */
function bundledMatches(release: ScannerRelease, layout: ReturnType<typeof bundledScannerLayout>) {
  const digest = digestOf(layout.binary);
  if (digest === null) return false;
  if (digest === release.binarySha256) return true;
  try {
    const provenance = JSON.parse(readFileSync(layout.provenance, "utf8")) as Record<
      string,
      unknown
    >;
    return (
      provenance["version"] === BETTERLEAKS_VERSION &&
      provenance["upstreamBinarySha256"] === release.binarySha256 &&
      provenance["bundledSha256"] === digest
    );
  } catch {
    return false;
  }
}

/** Find the pinned executable. No download ever happens here: a missing or
 * mismatched binary is `unavailable`, never a silent clean result. Order: an
 * explicit path (and only it, when set), the copy bundled with this
 * distribution, the copy provisioned under the config root. */
export function locateScanner(input: {
  env?: NodeJS.ProcessEnv;
  configDir?: string | null;
  release?: ScannerRelease | null;
  bundledNativeDir?: string | null;
}): ScannerLocation {
  const release = input.release === undefined ? scannerRelease() : input.release;
  if (!release)
    return {
      ok: false,
      reason: `no pinned Betterleaks ${BETTERLEAKS_VERSION} build for ${process.platform}-${process.arch}`,
    };
  const named = input.env?.[SCANNER_PATH_ENV]?.trim();
  if (named) {
    // Absolute before it is checked: the scanner later starts in a private work
    // directory, where a relative name would run a different file.
    const explicit = resolve(named);
    if (!existsSync(explicit))
      return { ok: false, reason: `${SCANNER_PATH_ENV} does not name an existing file` };
    return digestOf(explicit) === release.binarySha256
      ? { ok: true, path: explicit }
      : {
          ok: false,
          reason: `the scanner at ${explicit} is not the pinned Betterleaks ${BETTERLEAKS_VERSION} build`,
        };
  }
  const nativeDir =
    input.bundledNativeDir === undefined ? defaultBundledNativeDir() : input.bundledNativeDir;
  const bundled = nativeDir ? bundledScannerLayout(nativeDir, releaseKey(release)) : null;
  if (bundled && existsSync(bundled.binary)) {
    return bundledMatches(release, bundled)
      ? { ok: true, path: bundled.binary }
      : {
          ok: false,
          reason: `the bundled scanner at ${bundled.binary} is not the pinned Betterleaks ${BETTERLEAKS_VERSION} build`,
        };
  }
  const provisioned = input.configDir ? provisionedScannerPath(input.configDir, release) : null;
  if (!provisioned || !existsSync(provisioned))
    return {
      ok: false,
      reason: `Betterleaks ${BETTERLEAKS_VERSION} is not bundled or provisioned`,
    };
  return digestOf(provisioned) === release.binarySha256
    ? { ok: true, path: provisioned }
    : {
        ok: false,
        reason: `the scanner at ${provisioned} is not the pinned Betterleaks ${BETTERLEAKS_VERSION} build`,
      };
}
