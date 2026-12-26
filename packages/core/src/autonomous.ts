import type { AgentAction, AgentObservation as ObservationRecord } from "@agentpath/contracts";

export type AgentObservation = ObservationRecord;

/**
 * The host owns browser policy, observation, and the independent verifier. `perform` resolves to "rejected"
 * when the host's trusted action policy refused the action before it ran; the adapter learns nothing else.
 * Any other failure rejects the promise with the actual execution error.
 */
export interface AgentBrowser {
  observe(): Promise<AgentObservation>;
  perform(action: AgentAction): Promise<"completed" | "rejected" | void>;
}

export interface AutonomousAgent {
  execute(input: Readonly<{ goal: string; browser: AgentBrowser; signal: AbortSignal }>): Promise<void>;
}
