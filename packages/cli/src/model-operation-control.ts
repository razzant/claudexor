import type { ModelOperations } from "@claudexor/daemon";
import type { ControlModelOperationDetail, JobAdmission } from "@claudexor/schema";

/** Existing model controls, with one synchronous snapshot of this operation's
 * live admission facts. Provider dispatch and result custody stay in their owner. */
export function modelOperationControlServices(
  operations: Pick<
    ModelOperations,
    "create" | "lookup" | "inspect" | "readResult" | "acknowledge" | "cancel"
  >,
  admission?: (id: string) => JobAdmission | null,
) {
  const withAdmission = (detail: ControlModelOperationDetail) =>
    admission ? { ...detail, admission: admission(detail.id) } : detail;
  const snapshot = (id: string, includePreparation = false) =>
    withAdmission(includePreparation ? operations.inspect(id, true) : operations.inspect(id));
  return {
    createModelOperation: async (...args: Parameters<ModelOperations["create"]>) =>
      snapshot((await operations.create(...args)).id),
    lookupModelOperation: async (...args: Parameters<ModelOperations["lookup"]>) =>
      withAdmission(operations.lookup(...args)),
    getModelOperation: async (id: string, includePreparation = false) =>
      snapshot(id, includePreparation),
    readModelResult: async (id: string) => operations.readResult(id),
    acknowledgeModelResult: async (id: string, sha256: string) =>
      snapshot(operations.acknowledge(id, sha256).id),
    cancelModelOperation: async (...args: Parameters<ModelOperations["cancel"]>) =>
      snapshot((await operations.cancel(...args)).id),
  };
}
