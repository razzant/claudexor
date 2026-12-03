import type { AdapterRegistry, ModelAdapter } from "@claudexor/core";
import type {
  ModelCapabilityLedger,
  PreProgressRefusalLedger,
  AccountServiceEvidence,
  ModelSubstitutionLedger,
  CredentialUnusableLedger,
  DaemonClient,
  ModelOperationDependencies,
  ModelOperationPersistence,
  QuotaRegistry,
} from "@claudexor/daemon";
import type { GlobalConfig, JobAdmission } from "@claudexor/schema";
import { accountsMigrationGate } from "./accounts-unified-migration.js";

export interface ModelSource {
  adapter: ModelAdapter;
  label: string;
  credentialHarness: string;
}

export type Dependencies = ModelOperationPersistence &
  Pick<ModelOperationDependencies, "resources" | "warn"> & {
    client: Pick<DaemonClient, "enqueue" | "cancel">;
    admission?: (id: string) => JobAdmission | null;
    quota: () => QuotaRegistry;
    config?: () => GlobalConfig;
    registry?: AdapterRegistry;
    sources?: readonly ModelSource[];
    /** The store graph's account evidence; only raw models observe substitutions. */
    unusable: CredentialUnusableLedger;
    substitutions: ModelSubstitutionLedger;
    capabilities?: ModelCapabilityLedger;
    refusals?: PreProgressRefusalLedger;
    /** Auto reads durable last-served facts. Only Agent and Ask write them. */
    lastService?: Pick<AccountServiceEvidence, "orders"> | null;
    migrationGate?: typeof accountsMigrationGate;
  };
