import { z } from "zod/v3";

const HttpsUrl = z
  .string()
  .url()
  .regex(/^https:\/\//);
/** Templates substitute {program}, {version}, {home}, {localAppData}, {arch}.
 * They are argv/environment values, never shell source. */
export const HarnessProgramCommand = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("exec"),
      command: z.string(),
      args: z.array(z.string()),
      env: z.record(z.string()).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("script"),
      url: HttpsUrl,
      interpreter: z.string(),
      interpreterArgs: z.array(z.string()),
      args: z.array(z.string()),
      env: z.record(z.string()).optional(),
    })
    .strict(),
]);
export type HarnessProgramCommand = z.infer<typeof HarnessProgramCommand>;

export const HarnessNewestSource = z
  .object({
    url: HttpsUrl,
    pick: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("text") }).strict(),
      z
        .object({ kind: z.literal("json"), field: z.string(), stripPrefix: z.string().optional() })
        .strict(),
      z.object({ kind: z.literal("pattern"), pattern: z.string() }).strict(),
    ]),
  })
  .strict();
export type HarnessNewestSource = z.infer<typeof HarnessNewestSource>;

/**
 * A vendor launcher script that only starts its own build's bundled
 * interpreter with an entry file. The engine starts that pair itself and never
 * runs the script. Recognized only inside `root`. Builds are ordered by the
 * date the `build` pattern captures in its `year`, `month` and `day` groups;
 * builds sharing the newest date need an explicit choice.
 */
export const HarnessPackageLauncher = z
  .object({
    /** Folder template, as in `launcherDirs`. */
    root: z.string(),
    /** The vendor script's file name in `root` and in each build. */
    script: z.string(),
    /** Folder of builds inside `root`. */
    builds: z.string(),
    /** A build folder's whole name. */
    build: z.string(),
    /** The bundled interpreter's file name in each build. */
    interpreter: z.string(),
    /** The file that interpreter runs, in each build. */
    entry: z.string(),
    /** Values the script always sets for its child. */
    env: z.record(z.string()).optional(),
    /** Values the script sets only when the caller has none; folder templates. */
    defaults: z.record(z.string()).optional(),
  })
  .strict();
export type HarnessPackageLauncher = z.infer<typeof HarnessPackageLauncher>;

export const HarnessProgramPlatform = z
  .object({
    /** Folder templates may use {env:NAME}; absent vendor inputs omit that folder. */
    launcherDirs: z.array(z.string()),
    install: HarnessProgramCommand.optional(),
    update: HarnessProgramCommand.optional(),
    exactVersion: HarnessProgramCommand.optional(),
    newest: HarnessNewestSource.optional(),
    /** Vendor-specific architecture spelling in the newest URL. */
    architectures: z.record(z.string()).optional(),
    reasons: z
      .object({
        install: z.string().optional(),
        update: z.string().optional(),
        exactVersion: z.string().optional(),
      })
      .strict()
      .optional(),
    packageLauncher: HarnessPackageLauncher.optional(),
    /**
     * The one file this platform's `install` script writes, for a vendor whose
     * own updater can fetch another line. With nothing selected, for a product
     * npm copy and for a selection whose real path is this file, that script
     * serves Install, Update and an exact version; any other selection keeps the
     * vendor commands, except a displaced copy, which gets neither. A selection
     * of another line, or this file when it cannot be identified, gets no plain
     * Update.
     */
    nativeInstall: z
      .object({
        /** File template, as in `launcherDirs`. */
        path: z.string(),
        /** The same script at one exact version, in one step. */
        exactVersion: HarnessProgramCommand,
        /** Real-path pattern of copies the vendor updater would replace at `path` instead. */
        displaced: z.string(),
      })
      .strict()
      .optional(),
    /**
     * What this platform's `install` and `update` script changes beyond the
     * program, in plain words. It runs only after a person or caller shown this
     * text accepts it; a general confirmation such as `--yes` does not cover it.
     */
    installerEffects: z.string().optional(),
  })
  .strict();
export type HarnessProgramPlatform = z.infer<typeof HarnessProgramPlatform>;

/** Distribution facts live beside the adapter; no engine-owned install kind. */
export const HarnessProgram = z
  .object({
    id: z.string(),
    launchers: z
      .array(z.object({ name: z.string(), realPathPattern: z.string().optional() }).strict())
      .min(1),
    overrideEnv: z.string(),
    /** Unrecognized formats are never ordered heuristically. */
    versionScheme: z.enum(["semver", "date-hash", "opaque"]).optional(),
    releaseNotesUrl: HttpsUrl.optional(),
    platforms: z
      .object({
        darwin: HarnessProgramPlatform.optional(),
        linux: HarnessProgramPlatform.optional(),
        win32: HarnessProgramPlatform.optional(),
      })
      .strict(),
    installationEnv: z.array(z.string()),
    /** Only proves conversion of copies older engines made. Never an install target. */
    legacyNpmPackage: z.string().optional(),
    /** A vendor-supported line boundary, e.g. OpenCode's V1 driver. */
    majorVersion: z.number().int().positive().optional(),
    childUpdateEnv: z.record(z.string()).optional(),
    childUpdateArgs: z.array(z.string()).optional(),
  })
  .strict();
export type HarnessProgram = z.infer<typeof HarnessProgram>;

/** One observation of exactly the invocation the resolver selected. */
export const SelectedHarnessProgram = z
  .object({
    path: z.string().nullable(),
    realPath: z.string().nullable(),
    version: z.string().nullable(),
    versionOutput: z.string().nullable(),
    overrideEnv: z.string().nullable(),
    overrideValue: z.string().nullable(),
  })
  .strict();
export type SelectedHarnessProgram = z.infer<typeof SelectedHarnessProgram>;

/** Public provenance of a program-derived answer. Null version means the program did not answer. */
export const HarnessProgramIdentity = z
  .object({ path: z.string(), version: z.string().nullable() })
  .strict();
export type HarnessProgramIdentity = z.infer<typeof HarnessProgramIdentity>;

/** Native execution provenance. A vendor startup answer outranks a pre-spawn version read. */
export const NativeProgramEvidence = z
  .object({
    path: z.string().nullable(),
    version: z.string().nullable(),
    versionSource: z.enum(["vendor_stream", "version_probe", "remembered", "unknown"]),
  })
  .strict();
export type NativeProgramEvidence = z.infer<typeof NativeProgramEvidence>;
