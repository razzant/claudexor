import type { AdapterRegistry, ModelAdapter } from "@claudexor/core";
import type {
  AccountObservationLedger,
  AccountServiceEvidence,
  CredentialUnusableLedger,
  DaemonClient,
  ModelCapabilityLedger,
  ModelOperationDependencies,
  ModelOperationPersistence,
  QuotaRegistry,
} from "@claudexor/daemon";
import type { GlobalConfig, JobAdmission, ProcessingPreference } from "@claudexor/schema";
import { accountsMigrationGate } from "./accounts-unified-migration.js";

export interface ModelSource {
  adapter: ModelAdapter;
  label: string;
  credentialHarness: string;
  /** What the source can submit; absent keeps every preference. */
  processingPreferences?: ProcessingPreference[];
}

export type Dependencies = ModelOperationPersistence &
  Pick<ModelOperationDependencies, "resources" | "warn"> & {
    client: Pick<DaemonClient, "enqueue" | "cancel">;
    admission?: (id: string) => JobAdmission | null;
    quota: () => QuotaRegistry;
    config?: () => GlobalConfig;
    registry?: AdapterRegistry;
    sources?: readonly ModelSource[];
    /** The store graph's account evidence (unified soft ordering observations). */
    unusable: CredentialUnusableLedger;
    observations: AccountObservationLedger;
    capabilities?: ModelCapabilityLedger;
    /** Auto reads durable last-served facts. Only Agent and Ask write them. */
    lastService?: Pick<AccountServiceEvidence, "orders"> | null;
    migrationGate?: typeof accountsMigrationGate;
  };
