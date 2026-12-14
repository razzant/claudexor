import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute } from "node:path";
import {
  ControlProject,
  ControlProjectBinding,
  ControlProjectListResponse,
  ControlProjectRegistrationFolderStateParam,
  ControlProjectRegistrationState,
  ControlProjectRegisterRequest,
  ControlProjectRegisterResponse,
  ControlProjectReleaseReceipt,
  ControlProjectRelinkRequest,
  ControlProjectRemoveReceipt,
  ControlProjectRemoveTrashedThreads,
  ControlDirectoryListing,
} from "@claudexor/schema";
import type { DaemonRunRecord } from "./daemon-server.js";
import { assertOnlyQueryParams, singleQuery } from "./query.js";
import { requiredIdempotencyKey } from "./run-start.js";
import { wantsStoreIdentity } from "./run-start-receipt.js";
import { routeValue, serviceResponse } from "./route-stages.js";
import { runWorkspaceBinding, type RunWorkspaceBinding } from "./run-execution-root.js";

export interface ProjectRouteServices {
  listProjects?: () => Promise<{ projects: unknown[] }>;
  registerProject?: (input: {
    root: string;
    idempotencyKey: string;
    clientId: string;
    includeStoreId?: boolean;
  }) => Promise<unknown>;
  /** `GET /v2/projects/:id/registration` — the bound paired-custody probe; the
   * optional candidate adds the one folder comparison's verdict to the answer.
   * `options` is passed only on the `folderState=include` opt-in. */
  inspectProjectRegistration?: (
    id: string,
    binding: ControlProjectBinding,
    candidate?: string,
    options?: { folderState: true },
  ) => Promise<unknown>;
  /** `POST /v2/projects/:id/release` — the confirming side's one bound archival. */
  releaseProject?: (id: string, binding: ControlProjectBinding) => Promise<unknown>;
  relinkProject?: (id: string, root: string) => Promise<unknown>;
  /** `trashedThreads` is present only on the explicit #333 opt-in. */
  removeProject?: (
    id: string,
    options?: { trashedThreads: ControlProjectRemoveTrashedThreads },
  ) => Promise<unknown>;
  listDirectory?: (path?: string) => Promise<unknown>;
  /** `binding` (from `runId`) verifies the run belongs to the project and reads
   *  its caller-owned workspace when it recorded an override. */
  fetchProjectFile?: (
    projectId: string,
    path: string,
    binding?: RunWorkspaceBinding,
  ) => Promise<{ data: Buffer; contentType: string; fileName: string }>;
}

export interface ProjectRouteContext {
  services?: ProjectRouteServices;
  readBody(req: IncomingMessage): Promise<unknown>;
  json(res: ServerResponse, status: number, body: unknown): void;
  requestError(res: ServerResponse, error: unknown, fallbackStatus?: 400 | 500): void;
  binary(
    res: ServerResponse,
    status: number,
    body: Buffer,
    contentType: string,
    fileName: string,
  ): void;
  findRun(id: string): Promise<DaemonRunRecord | null>;
}

export async function handleProjectRoute(
  ctx: ProjectRouteContext,
  method: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (method === "GET" && path === "/filesystem/directories") {
    const service = ctx.services?.listDirectory;
    if (!service) return unsupported(ctx, res);
    const requestedPath = await routeValue(ctx, res, 400, () => {
      const url = new URL(req.url ?? "", "http://localhost");
      for (const key of url.searchParams.keys()) {
        if (key !== "path") throw new Error(`unexpected query parameter: ${key}`);
      }
      if (url.searchParams.getAll("path").length > 1) {
        throw new Error("path may be specified only once");
      }
      return url.searchParams.get("path") ?? undefined;
    });
    if (!requestedPath.ok) return true;
    const listing = await routeValue(ctx, res, 500, () => service(requestedPath.value));
    if (!listing.ok) return true;
    return serviceResponse(ctx, res, "listDirectory", () =>
      ctx.json(res, 200, ControlDirectoryListing.parse(listing.value)),
    );
  }

  if (method === "GET" && path === "/projects") {
    const service = ctx.services?.listProjects;
    if (!service) return unsupported(ctx, res);
    const response = await routeValue(ctx, res, 500, service);
    if (!response.ok) return true;
    return serviceResponse(ctx, res, "listProjects", () =>
      ctx.json(
        res,
        200,
        ControlProjectListResponse.parse({
          projects: response.value.projects.map(projectWire),
        }),
      ),
    );
  }

  if (method === "POST" && path === "/projects") {
    const service = ctx.services?.registerProject;
    if (!service) return unsupported(ctx, res);
    const input = await routeValue(ctx, res, 400, async () => {
      const idempotencyKey = requiredIdempotencyKey(req);
      const raw = await ctx.readBody(req);
      const body = ControlProjectRegisterRequest.parse(raw);
      return {
        root: body.root,
        idempotencyKey,
        clientId: "control-api",
        ...(wantsStoreIdentity(req) ? { includeStoreId: true } : {}),
      };
    });
    if (!input.ok) return true;
    const project = await routeValue(ctx, res, 500, () => service(input.value));
    if (!project.ok) return true;
    return serviceResponse(ctx, res, "registerProject", () =>
      ctx.json(
        res,
        200,
        ControlProjectRegisterResponse.parse({
          ...projectWire(project.value),
          created: (project.value as Record<string, unknown>)["created"],
          ...(input.value.includeStoreId
            ? { storeId: (project.value as Record<string, unknown>)["storeId"] }
            : {}),
        }),
      ),
    );
  }

  // Paired custody: the bound address probe. `absent` is one state covering
  // archived, missing and never-existed rows; the query parameters are exactly
  // the pair the registration receipt gave the confirming caller.
  const projectRegistrationMatch = /^\/projects\/([^/]+)\/registration$/.exec(path);
  if (method === "GET" && projectRegistrationMatch) {
    res.setHeader("cache-control", "private, no-store");
    const inspect = ctx.services?.inspectProjectRegistration;
    if (!inspect) return unsupported(ctx, res);
    const input = await routeValue(ctx, res, 400, () => {
      const url = new URL(req.url ?? "", "http://localhost");
      assertOnlyQueryParams(url, ["expectedStoreId", "expectedRoot", "candidate", "folderState"]);
      const candidate = singleQuery(url, "candidate");
      if (candidate !== undefined && !isAbsolute(candidate))
        throw new Error("candidate must be an absolute path");
      const folderState = singleQuery(url, "folderState");
      if (folderState !== undefined) ControlProjectRegistrationFolderStateParam.parse(folderState);
      return {
        id: decodeURIComponent(projectRegistrationMatch[1]!),
        binding: ControlProjectBinding.parse({
          expectedStoreId: singleQuery(url, "expectedStoreId"),
          expectedRoot: singleQuery(url, "expectedRoot"),
        }),
        candidate,
        folderState: folderState !== undefined,
      };
    });
    if (!input.ok) return true;
    const { id, binding, candidate, folderState } = input.value;
    const result = await routeValue(ctx, res, 500, () =>
      folderState
        ? inspect(id, binding, candidate, { folderState: true })
        : inspect(id, binding, candidate),
    );
    if (!result.ok) return true;
    return serviceResponse(ctx, res, "inspectProjectRegistration", () =>
      ctx.json(res, 200, registrationAnswer(result.value, input.value)),
    );
  }

  // Paired custody: the confirming side's one bound release. The body is the
  // same binding pair; a mismatch archives nothing and answers 409.
  const projectReleaseMatch = /^\/projects\/([^/]+)\/release$/.exec(path);
  if (method === "POST" && projectReleaseMatch) {
    const release = ctx.services?.releaseProject;
    if (!release) return unsupported(ctx, res);
    const input = await routeValue(ctx, res, 400, async () => {
      assertOnlyQueryParams(new URL(req.url ?? "", "http://localhost"), []);
      return ControlProjectBinding.parse(await ctx.readBody(req));
    });
    if (!input.ok) return true;
    const result = await routeValue(ctx, res, 500, () =>
      release(decodeURIComponent(projectReleaseMatch[1]!), input.value),
    );
    if (!result.ok) return true;
    return serviceResponse(ctx, res, "releaseProject", () =>
      ctx.json(res, 200, ControlProjectReleaseReceipt.parse(result.value)),
    );
  }

  const projectRelinkMatch = /^\/projects\/([^/]+)\/relink$/.exec(path);
  if (method === "POST" && projectRelinkMatch) {
    const service = ctx.services?.relinkProject;
    if (!service) return unsupported(ctx, res);
    const input = await routeValue(ctx, res, 400, async () => {
      const projectId = decodeURIComponent(projectRelinkMatch[1] as string);
      const raw = await ctx.readBody(req);
      return { projectId, root: ControlProjectRelinkRequest.parse(raw).root };
    });
    if (!input.ok) return true;
    const project = await routeValue(ctx, res, 500, () =>
      service(input.value.projectId, input.value.root),
    );
    if (!project.ok) return true;
    return serviceResponse(ctx, res, "relinkProject", () =>
      ctx.json(res, 200, projectWire(project.value)),
    );
  }

  const projectFileMatch = /^\/projects\/([^/]+)\/file$/.exec(path);
  if (method === "GET" && projectFileMatch) {
    const service = ctx.services?.fetchProjectFile;
    if (!service) return unsupported(ctx, res);
    const input = await routeValue(ctx, res, 400, () => {
      const projectId = decodeURIComponent(projectFileMatch[1] as string);
      const url = new URL(req.url ?? "", "http://localhost");
      for (const key of url.searchParams.keys()) {
        if (key !== "path" && key !== "runId") {
          throw new Error(`unexpected query parameter: ${key}`);
        }
      }
      if (url.searchParams.getAll("path").length !== 1) {
        throw new Error("one path query parameter is required");
      }
      if (url.searchParams.getAll("runId").length > 1) {
        throw new Error("runId may be specified only once");
      }
      const runId = url.searchParams.get("runId");
      return { projectId, requestedPath: url.searchParams.get("path") ?? "", runId };
    });
    if (!input.ok) return true;
    // Every supplied run keeps its project identity, even without a workspace
    // override; only an unbound request reads the project without correlation.
    const { runId } = input.value;
    const run = await routeValue(ctx, res, 500, () => (runId === null ? null : ctx.findRun(runId)));
    if (!run.ok) return true;
    if (runId !== null && !run.value) return (ctx.json(res, 404, { error: "no such run" }), true);
    const binding = run.value ? runWorkspaceBinding(run.value) : undefined;
    const file = await routeValue(ctx, res, 500, () =>
      service(input.value.projectId, input.value.requestedPath, binding),
    );
    if (!file.ok) return true;
    return serviceResponse(ctx, res, "fetchProjectFile", () =>
      ctx.binary(res, 200, file.value.data, file.value.contentType, file.value.fileName),
    );
  }

  // QA-049: DELETE /projects/:id — retire a durable project (registry entry +
  // journal-partition archival), typed-fenced against non-purged threads and
  // live/queued runs. Not a relink match, so it lives after that branch. Only
  // the #333 opt-in is read: `trashedThreads` must be exactly `purge`, once.
  // Other query parameters stay ignored, so a misspelled name gets the default.
  const projectDeleteMatch = /^\/projects\/([^/]+)$/.exec(path);
  if (method === "DELETE" && projectDeleteMatch) {
    const service = ctx.services?.removeProject;
    if (!service) return unsupported(ctx, res);
    const input = await routeValue(ctx, res, 400, () => {
      const url = new URL(req.url ?? "", "http://localhost");
      const trashedThreads = singleQuery(url, "trashedThreads");
      if (
        trashedThreads !== undefined &&
        trashedThreads !== ControlProjectRemoveTrashedThreads.enum.purge
      )
        throw new Error("trashedThreads must be exactly purge");
      return { projectId: decodeURIComponent(projectDeleteMatch[1] as string), trashedThreads };
    });
    if (!input.ok) return true;
    const { projectId, trashedThreads } = input.value;
    const receipt = await routeValue(ctx, res, 500, () =>
      trashedThreads ? service(projectId, { trashedThreads }) : service(projectId),
    );
    if (!receipt.ok) return true;
    return serviceResponse(ctx, res, "removeProject", () =>
      ctx.json(res, 200, ControlProjectRemoveReceipt.parse(receipt.value)),
    );
  }
  return false;
}

function unsupported(ctx: ProjectRouteContext, res: ServerResponse): true {
  ctx.json(res, 501, { error: "projects are not supported by this build" });
  return true;
}

function projectWire(input: unknown): ControlProject {
  const project = input as Record<string, unknown>;
  return ControlProject.parse({
    schemaVersion: project["schema_version"],
    id: project["id"],
    root: project["root"],
    createdAt: project["created_at"],
    updatedAt: project["updated_at"],
    // F3: disclosed nesting relations (default [] when the service omits them).
    nesting: project["nesting"] ?? [],
  });
}

/** The probe answers exactly what was asked, whichever service produced it: the
 * bound record, `candidateMatch` only for a named candidate, folder states only
 * on the opt-in, and only the record itself while it is absent. Anything else
 * fails closed instead of reaching a client that did not ask for it. */
function registrationAnswer(
  value: unknown,
  request: { id: string; binding: ControlProjectBinding; candidate?: string; folderState: boolean },
): ControlProjectRegistrationState {
  const answer = ControlProjectRegistrationState.parse(value);
  const present = answer.state === "present";
  const named = request.candidate !== undefined;
  const asked: Array<[unknown, boolean]> = [
    [answer.candidateMatch, present && named],
    [answer.rootFolder, present && request.folderState],
    [answer.candidateFolder, present && request.folderState && named],
  ];
  if (
    answer.projectId !== request.id ||
    answer.storeId !== request.binding.expectedStoreId ||
    answer.root !== request.binding.expectedRoot ||
    asked.some(([field, wanted]) => (field !== undefined) !== wanted)
  )
    throw new Error("the registration answer does not match its request");
  return answer;
}
