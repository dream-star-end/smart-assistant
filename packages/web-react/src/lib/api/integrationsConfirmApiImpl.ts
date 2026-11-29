import type { AuthSession } from "../types";
import { withCardBusinessApi } from "./cardBusinessLoader";
import type { RequestExecutionGuard } from "./http";

export const integrationsConfirmApiImpl = {
  getConnectorConfirmation: (a: AuthSession, id: string, guard?: RequestExecutionGuard) =>
    withCardBusinessApi(a, guard, (client) => client.getConnectorConfirmation(a, id, guard)),

  decideConnectorConfirmation: (
    a: AuthSession,
    id: string,
    decision: "approve" | "deny",
    guard?: RequestExecutionGuard,
  ) =>
    withCardBusinessApi(a, guard, (client) =>
      client.decideConnectorConfirmation(a, id, decision, guard),
    ),
};
