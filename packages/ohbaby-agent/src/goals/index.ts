export {
  budgetLimitsFromInput,
  parseGoalResumeBudget,
  validateGoalBudgetLimits,
} from "./budget-input.js";
export {
  computeBudgetReport,
  isSafetyCapReached,
  planResume,
} from "./budget.js";
export {
  GOAL_SAFETY_CAP_TURNS,
  MAX_GOAL_OBJECTIVE_LENGTH,
} from "./constants.js";
export { driveGoal, type DriveGoalDeps } from "./driver.js";
export { GoalError, type GoalErrorCode } from "./errors.js";
export {
  escapeUntrustedText,
  formatGoalStatusLines,
  renderGoalCompactionReminder,
  renderGoalTurnPrompt,
  renderGoalUntrustedDataTags,
} from "./injection.js";
export {
  createSqliteGoalPersistence,
  InMemoryGoalPersistence,
} from "./persistence.js";
export { GoalService, type GoalServiceDeps } from "./service.js";
export {
  GOAL_TOOL_NAMES,
  createGoalTools,
  type GoalToolBackend,
} from "./tools.js";
export { GoalStore, type GoalStoreDeps } from "./store.js";
export type {
  CreateGoalInput,
  GoalActor,
  GoalBudgetLimits,
  GoalBudgetReport,
  GoalChange,
  GoalChangeKind,
  GoalExecutionControlPort,
  GoalExecutionInterruptInput,
  GoalPersistencePort,
  GoalRecord,
  GoalRecordData,
  GoalSnapshot,
  GoalStatus,
  GoalTurnOutcome,
  GoalTurnRunner,
  GoalTurnTicket,
  GoalMutationContext,
  GoalUsage,
} from "./types.js";
