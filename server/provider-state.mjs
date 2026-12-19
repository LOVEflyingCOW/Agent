import { ApiError } from "./database.mjs";
import {
  publicRuntimeMetadata,
  resolveModelVisionSupport,
} from "./provider.mjs";

const DEMO_MODEL = "Tandem orchestrator";

export function resolveEffectiveProviderConfig(baseConfig, state) {
  if (!state) return baseConfig;
  if (state.mode === "demo") {
    return {
      ...baseConfig,
      mode: "demo",
      provider: "demo",
      providerLabel: "Deterministic demo",
      model: DEMO_MODEL,
      baseUrl: null,
      endpoint: null,
      apiKey: "",
      configured: false,
      supportsTools: false,
      supportsVision: false,
      configurationError: null,
      workspaceOverride: true,
    };
  }
  if (
    state.mode === "live" &&
    baseConfig.mode === "live" &&
    baseConfig.configured &&
    state.provider === baseConfig.provider
  ) {
    const model = state.model || baseConfig.model;
    return {
      ...baseConfig,
      model,
      supportsVision: resolveModelVisionSupport({
        provider: baseConfig.provider,
        model,
        policy: baseConfig.visionPolicy,
      }),
      workspaceOverride: true,
    };
  }
  return baseConfig;
}

export function getWorkspaceProviderState(
  workspaceStore,
  baseConfig,
  workspaceId,
) {
  const override = workspaceStore.getWorkspaceProviderState(workspaceId);
  const effective = resolveEffectiveProviderConfig(baseConfig, override);
  const transitions = workspaceStore.listProviderTransitions(workspaceId, 20);
  return {
    provider: publicRuntimeMetadata(effective, {
      workspaceOverride: Boolean(override),
    }),
    base: publicRuntimeMetadata(baseConfig),
    override,
    canDowngrade: effective.mode === "live",
    rollbackTransition:
      transitions.find(
        (transition) =>
          transition.result === "applied" &&
          transition.rollbackTarget &&
          (transition.rollbackTarget.inherited ||
            transition.rollbackTarget.mode),
      ) || null,
  };
}

export function downgradeWorkspaceProvider({
  workspaceStore,
  baseConfig,
  workspaceId,
  reason,
  actorUserId,
}) {
  const previousState = workspaceStore.getWorkspaceProviderState(workspaceId);
  const current = resolveEffectiveProviderConfig(baseConfig, previousState);
  if (current.mode !== "live") {
    throw new ApiError(409, "The workspace is already using demo mode.");
  }
  const rollbackTarget = previousState
    ? providerStateSnapshot(previousState)
    : { inherited: true };

  return workspaceStore.withTransaction(() => {
    const override = workspaceStore.setWorkspaceProviderState(workspaceId, {
      mode: "demo",
      provider: "demo",
      model: DEMO_MODEL,
      reason,
      updatedBy: actorUserId,
    });
    const transition = workspaceStore.recordProviderTransition(workspaceId, {
      fromProvider: current.provider,
      fromModel: current.model,
      toProvider: "demo",
      toModel: DEMO_MODEL,
      reason,
      rollbackTarget,
      actorUserId,
      result: "applied",
    });
    return {
      provider: publicRuntimeMetadata(
        resolveEffectiveProviderConfig(baseConfig, override),
        { workspaceOverride: true },
      ),
      override,
      transition,
    };
  });
}

export function rollbackWorkspaceProvider({
  workspaceStore,
  baseConfig,
  workspaceId,
  transitionId,
  reason,
  actorUserId,
}) {
  const transitions = workspaceStore.listProviderTransitions(workspaceId, 100);
  const transition = transitionId
    ? workspaceStore.getProviderTransition(workspaceId, transitionId)
    : transitions.find(
        (candidate) =>
          candidate.result === "applied" &&
          candidate.rollbackTarget &&
          (candidate.rollbackTarget.inherited ||
            candidate.rollbackTarget.mode),
      );
  if (!transition) {
    throw new ApiError(404, "No provider transition is available to roll back.");
  }
  if (transition.result !== "applied") {
    throw new ApiError(409, "Only an applied provider transition can roll back.");
  }
  if (
    !transition.rollbackTarget?.inherited &&
    !transition.rollbackTarget?.mode
  ) {
    throw new ApiError(409, "The provider transition has no rollback target.");
  }
  if (
    workspaceStore.getProviderRollbackForTransition(workspaceId, transition.id)
  ) {
    throw new ApiError(409, "The provider transition was already rolled back.");
  }

  const currentState = workspaceStore.getWorkspaceProviderState(workspaceId);
  const current = resolveEffectiveProviderConfig(baseConfig, currentState);
  const rollbackReason =
    reason || `Rollback provider transition ${transition.id}.`;

  return workspaceStore.withTransaction(() => {
    let override;
    if (transition.rollbackTarget.inherited) {
      workspaceStore.clearWorkspaceProviderState(workspaceId);
      override = null;
    } else {
      override = workspaceStore.setWorkspaceProviderState(workspaceId, {
        mode: transition.rollbackTarget.mode,
        provider: transition.rollbackTarget.provider,
        model: transition.rollbackTarget.model,
        reason: rollbackReason,
        updatedBy: actorUserId,
      });
    }
    const restored = resolveEffectiveProviderConfig(baseConfig, override);
    const rollback = workspaceStore.recordProviderTransition(workspaceId, {
      fromProvider: current.provider,
      fromModel: current.model,
      toProvider: restored.provider,
      toModel: restored.model,
      reason: rollbackReason,
      rollbackTarget: {},
      actorUserId,
      result: "rolled_back",
      rollbackOfTransitionId: transition.id,
    });
    return {
      provider: publicRuntimeMetadata(restored, {
        workspaceOverride: Boolean(override),
      }),
      override,
      transition: rollback,
      rolledBackTransition: transition,
    };
  });
}

function providerStateSnapshot(state) {
  return {
    mode: state.mode,
    provider: state.provider,
    model: state.model,
  };
}
