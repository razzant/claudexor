import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BETTERLEAKS_RELEASES } from "@claudexor/delivery";
import { fakePe } from "./test-support/conpty-pe.js";

const generator = resolve("scripts/generate-release-sbom.mjs");
const remoteGenerator = resolve("scripts/generate-remote-runtime-sbom.mjs");
const nodeVersion = readFileSync(resolve(".node-version"), "utf8").trim();
// The product version comes from the root SSOT — asserting a literal here
// broke on every release bump without guarding anything.
const rootVersion = (
  JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string }
).version;
const browserVersion = (
  JSON.parse(readFileSync(resolve("packages/core/package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  }
).dependencies["@playwright/mcp"];
const licenses = {
  "Apache-2.0": [{ name: "@playwright/mcp", versions: [browserVersion], license: "Apache-2.0" }],
  MIT: [
    { name: "example-prod-dependency", versions: ["1.2.3"], license: "MIT" },
    { name: "multi-version-dependency", versions: ["1.0.0", "2.0.0"], license: "MIT" },
  ],
};

interface Component {
  SPDXID: string;
  name: string;
  versionInfo: string;
  packageFileName?: string;
  checksums?: unknown[];
}

function inventory(raw: string) {
  const {
    packages,
    files = [],
    relationships,
  } = JSON.parse(raw) as {
    packages: Component[];
    files?: { SPDXID: string; fileName: string; checksums: unknown[] }[];
    relationships: {
      spdxElementId: string;
      relationshipType: string;
      relatedSpdxElement: string;
    }[];
  };
  const ids = [...packages, ...files].map((item) => item.SPDXID);
  for (const id of ids) expect(id).toMatch(/^SPDXRef-/);
  expect(new Set(ids).size).toBe(ids.length);
  const component = (name: string, version?: string) => {
    const matches = packages.filter(
      (item) => item.name === name && (version === undefined || item.versionInfo === version),
    );
    expect(matches, `${name} ${version ?? ""}`).toHaveLength(1);
    return matches[0]!;
  };
  const dependencies = [
    component("@playwright/mcp", browserVersion),
    component("example-prod-dependency", "1.2.3"),
    component("multi-version-dependency", "1.0.0"),
    component("multi-version-dependency", "2.0.0"),
  ];
  const linkedIds = (from: Component, type: string) =>
    relationships
      .filter((edge) => edge.spdxElementId === from.SPDXID && edge.relationshipType === type)
      .map((edge) => edge.relatedSpdxElement)
      .sort();
  return { component, dependencies, files, packages, relationships, linkedIds };
}

describe("release SPDX SBOM", () => {
  it("describes Claudexor and binds dependencies plus packaged runtimes", () => {
    const fixture = appFixture();
    try {
      const generated = generateRaw(fixture.app, licenses);
      const reordered = {
        MIT: [
          { ...licenses.MIT[1], versions: [...licenses.MIT[1].versions].reverse() },
          licenses.MIT[0],
        ],
        "Apache-2.0": licenses["Apache-2.0"],
      };
      expect(generateRaw(fixture.app, reordered)).toBe(generated);
      const { component, dependencies, relationships, linkedIds } = inventory(generated);
      const product = component("Claudexor");
      expect(product).toMatchObject({ versionInfo: rootVersion, licenseDeclared: "MIT" });
      expect(relationships.filter((edge) => edge.relationshipType === "DESCRIBES")).toEqual([
        {
          spdxElementId: "SPDXRef-DOCUMENT",
          relationshipType: "DESCRIBES",
          relatedSpdxElement: product.SPDXID,
        },
      ]);

      expect(relationships.filter((edge) => edge.relationshipType === "DEPENDS_ON")).toHaveLength(
        4,
      );
      expect(linkedIds(product, "DEPENDS_ON")).toEqual(
        dependencies.map((pkg) => pkg.SPDXID).sort(),
      );
      const runtimes = Object.keys(fixture.digests).map((name) => component(name));
      expect(linkedIds(product, "CONTAINS")).toEqual(runtimes.map((pkg) => pkg.SPDXID).sort());
      for (const runtime of runtimes) {
        const name = runtime.name;
        expect(runtime.checksums).toEqual([
          { algorithm: "SHA256", checksumValue: fixture.digests[name] },
        ]);
        expect(runtime.packageFileName).toMatch(/^Contents\/Resources\//);
      }
      expect(component("Node.js runtime").versionInfo).toBe(nodeVersion);
      expect(component("@playwright/mcp").versionInfo).toBe(browserVersion);
      for (const key of ["darwin-arm64", "darwin-x64"]) {
        expect(component(`Betterleaks publication scanner (${key})`)).toMatchObject({
          versionInfo: "1.10.1",
          licenseDeclared: "MIT",
          downloadLocation: `https://github.com/betterleaks/betterleaks/releases/download/v1.10.1/${BETTERLEAKS_RELEASES[key]!.asset}`,
          externalRefs: [
            expect.objectContaining({
              referenceLocator: "pkg:github/betterleaks/betterleaks@v1.10.1",
            }),
          ],
        });
      }
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("fails closed when the packaged Browser MCP version differs from its pin", () => {
    const fixture = appFixture("0.0.77");
    try {
      expect(() => generateRaw(fixture.app, licenses)).toThrow(
        /packaged Browser MCP does not match/,
      );
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("fails closed when the app bundle lacks a bundled publication scanner", () => {
    const fixture = appFixture();
    try {
      rmSync(join(fixture.app, "Contents/Resources/native/betterleaks/darwin-x64/provenance.json"));
      expect(() => generateRaw(fixture.app, licenses)).toThrow(
        /lacks the bundled darwin-x64 publication scanner/,
      );
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});

describe("remote runtime SPDX SBOM", () => {
  it("inventories every target, bundled Node runtime, and production npm dependency", () => {
    const fixture = mkdtempSync(join(tmpdir(), "claudexor-remote-sbom-"));
    const licensesPath = join(fixture, "licenses.json");
    writeFileSync(licensesPath, JSON.stringify(licenses));
    const targets = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
    // The generator reads per-archive facts from the promoted (unsigned)
    // manifest, never from build-internal sidecar files — publish regenerates
    // the SBOM from exactly these promoted release assets.
    const assets = targets.map((target) => {
      const name = `claudexor-remote-runtime-${rootVersion}-${target}.tar.gz`;
      const contents = `archive:${target}`;
      writeFileSync(join(fixture, name), contents);
      return {
        archiveName: name,
        target,
        nodeVersion,
        sha256: createHash("sha256").update(contents).digest("hex"),
      };
    });
    writeFileSync(
      join(fixture, "remote-runtime-manifest.json"),
      JSON.stringify({ kind: "claudexor-remote-runtime", version: rootVersion, assets }),
    );
    try {
      const generate = () =>
        execFileSync(process.execPath, [remoteGenerator, fixture, rootVersion, licensesPath], {
          encoding: "utf8",
          env: { ...process.env, GITHUB_SHA: "b".repeat(40) },
        });
      const generated = generate();
      // Publish compares a fresh regeneration using only the promoted inputs.
      expect(generate()).toBe(generated);
      const { component, dependencies, files, packages, linkedIds } = inventory(generated);
      expect(files).toHaveLength(4);
      expect(
        packages.filter((pkg) => pkg.name.startsWith("Claudexor remote runtime (")),
      ).toHaveLength(4);
      expect(packages.filter((pkg) => pkg.name.startsWith("Node.js runtime ("))).toHaveLength(4);
      expect(component("example-prod-dependency")).toMatchObject({
        versionInfo: "1.2.3",
        licenseDeclared: "MIT",
      });
      const product = component("Claudexor remote runtime distribution");
      const runtimes = targets.map((target) => component(`Claudexor remote runtime (${target})`));
      expect(linkedIds(product, "CONTAINS")).toEqual(runtimes.map((pkg) => pkg.SPDXID).sort());
      for (const { target, archiveName, sha256 } of assets) {
        const runtime = component(`Claudexor remote runtime (${target})`);
        const checksums = [{ algorithm: "SHA256", checksumValue: sha256 }];
        expect(runtime).toMatchObject({ versionInfo: rootVersion, packageFileName: archiveName });
        expect(runtime.checksums).toEqual(checksums);
        const file = files.find((entry) => entry.fileName === archiveName)!;
        expect(file, archiveName).toBeDefined();
        expect(file.checksums).toEqual(checksums);
        const node = component(`Node.js runtime (${target})`);
        expect(node.versionInfo).toBe(nodeVersion);
        const scanner = component(`Betterleaks publication scanner (${target})`);
        expect(scanner).toMatchObject({
          versionInfo: "1.10.1",
          licenseDeclared: "MIT",
          checksums: [
            { algorithm: "SHA256", checksumValue: BETTERLEAKS_RELEASES[target]!.binarySha256 },
          ],
        });
        expect(linkedIds(runtime, "CONTAINS"), target).toEqual(
          [file, node, scanner, ...dependencies].map((pkg) => pkg.SPDXID).sort(),
        );
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

function generateRaw(app: string, licenseInput: typeof licenses): string {
  return execFileSync(process.execPath, [generator, "--app-bundle", app], {
    cwd: resolve("."),
    encoding: "utf8",
    env: { ...process.env, GITHUB_SHA: "a".repeat(40) },
    input: JSON.stringify(licenseInput),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function appFixture(packagedBrowserVersion = browserVersion) {
  const root = mkdtempSync(join(tmpdir(), "claudexor-sbom-"));
  const app = join(root, "Claudexor.app");
  const resources = join(app, "Contents", "Resources");
  const files = {
    "@playwright/mcp": join(
      resources,
      "browser-mcp-runtime",
      "node_modules",
      "@playwright",
      "mcp",
      "cli.js",
    ),
    "claudexor-process-identity": join(resources, "native", "claudexor-process-identity"),
    "claudexor-conpty-helper": join(resources, "native", "claudexor-conpty-helper.exe"),
    "Node.js runtime": join(resources, "node"),
    "Betterleaks publication scanner (darwin-arm64)": join(
      resources,
      "native/betterleaks/darwin-arm64/betterleaks",
    ),
    "Betterleaks publication scanner (darwin-x64)": join(
      resources,
      "native/betterleaks/darwin-x64/betterleaks",
    ),
  };
  const contents = {
    "@playwright/mcp": "fixture:@playwright/mcp",
    "claudexor-process-identity": "fixture:claudexor-process-identity",
    "claudexor-conpty-helper": fakePe(),
    "Node.js runtime": `#!/bin/sh\nprintf 'v${nodeVersion}\\n'\n`,
    "Betterleaks publication scanner (darwin-arm64)": "fixture:signed-betterleaks-darwin-arm64",
    "Betterleaks publication scanner (darwin-x64)": "fixture:signed-betterleaks-darwin-x64",
  };
  for (const [name, path] of Object.entries(files)) {
    mkdirSync(dirname(path), { recursive: true });
    if (name === "Node.js runtime") continue;
    writeFileSync(path, contents[name as keyof typeof contents]);
  }
  // On recent macOS versions an ad-hoc executable created inside a `.app`
  // fixture can be killed by code-signing enforcement before `/bin/sh` runs.
  // Keep the executable fixture outside the bundle and expose it through the
  // exact packaged path; hashing and execution still follow the same bytes.
  const fixtureNode = join(root, "node-fixture");
  writeFileSync(fixtureNode, contents["Node.js runtime"]);
  chmodSync(fixtureNode, 0o755);
  symlinkSync(fixtureNode, files["Node.js runtime"]);
  for (const key of ["darwin-arm64", "darwin-x64"]) {
    const release = BETTERLEAKS_RELEASES[key]!;
    writeFileSync(
      join(resources, "native/betterleaks", key, "provenance.json"),
      JSON.stringify({
        name: "betterleaks",
        version: "1.10.1",
        platform: key,
        license: "MIT",
        source: `https://github.com/betterleaks/betterleaks/releases/download/v1.10.1/${release.asset}`,
        archiveSha256: release.archiveSha256,
        upstreamBinarySha256: release.binarySha256,
        bundledSha256: createHash("sha256")
          .update(contents[`Betterleaks publication scanner (${key})` as keyof typeof contents])
          .digest("hex"),
      }),
    );
  }
  writeFileSync(
    join(dirname(files["@playwright/mcp"]), "package.json"),
    JSON.stringify({ name: "@playwright/mcp", version: packagedBrowserVersion }),
  );
  return {
    root,
    app,
    digests: Object.fromEntries(
      Object.entries(files).map(([name, path]) => [
        name,
        createHash("sha256")
          .update(contents[name as keyof typeof contents])
          .digest("hex"),
      ]),
    ),
  };
}
