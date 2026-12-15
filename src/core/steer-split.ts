import type { NativeInputObserver } from "../client-protocol/native-input.js";
import type { SteeringApplication } from "../client-protocol/steering-outcome.js";
import type { CoreContinuationAnchor } from "./runtime.js";
import type { CoreBridgeLike } from "./types.js";

/**
 * Coordinates splitting a native streaming reply card at the true adoption
 * boundary of a mid-turn steer or active-turn async question answer:
 * - Adapters with adoption receipts (OMP / Claude) split strictly when the
 *   engine confirms adoption (`applied` / `absorbed` or `dequeued` / `received`),
 *   running the state swap synchronously before subsequent model deltas even if
 *   adoption arrives before the steer RPC returns, and never splitting when the
 *   steer is later `dropped`, `queued`, or `cancelled`.
 * - Adapters without adoption receipts (Codex / DeepSeek / Pi) split once the
 *   steer RPC returns accepted (unless an inline `onOutcome` already decided).
 */
export function createSteerSplitCoordinator(input: {
  bridge: CoreBridgeLike;
  engine?: string;
  isCurrentTurn: () => boolean;
  splitRunCard?: (anchor?: CoreContinuationAnchor) => Promise<void>;
  splitAnchor?: CoreContinuationAnchor;
  mode?: "message";
  reportOutcome?: (application: SteeringApplication) => void;
  reportNativeProgress?: NativeInputObserver["onProgress"];
}) {
  const waitsForAdoption = Boolean(
    input.mode
    || input.bridge.supportsSteerOutcome?.()
    || (input.bridge.supportsSteerOutcome === undefined && (input.engine === "omp" || input.engine === "claude" || input.engine === "opencode")),
  );
  let sawOutcome = false;
  let sawNativeProgress = false;
  let splitDone = false;
  let splitPromise: Promise<void> | undefined;
  const splitOnce = (): Promise<void> | undefined => {
    if (splitDone || !input.isCurrentTurn()) return splitPromise;
    splitDone = true;
    splitPromise = input.splitRunCard?.(input.splitAnchor);
    return splitPromise;
  };
  return {
    onOutcome: (application: SteeringApplication, meta?: { live?: boolean }): void => {
      sawOutcome = true;
      input.reportOutcome?.(application);
      // Late post-stream reconciliation (e.g. transcript lookup during finalize)
      // updates the steer receipt truthfully without fabricating a post-hoc split
      // after deltas have already streamed into the earlier card.
      if (meta?.live === false) return;
      if (application.status === "applied" || application.status === "absorbed") {
        void splitOnce();
      }
    },
    onNativeProgress: (progress: Parameters<NativeInputObserver["onProgress"]>[0]): void => {
      sawNativeProgress = true;
      input.reportNativeProgress?.(progress);
      if (progress.state === "dequeued" || progress.state === "received") {
        void splitOnce();
      }
    },
    onAccepted: async (): Promise<void> => {
      if (splitPromise) {
        await splitPromise;
        return;
      }
      if (!waitsForAdoption && !sawOutcome && !sawNativeProgress) {
        await splitOnce();
      }
    },
  };
}
