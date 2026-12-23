/** Another window or process holds the session; the request was not accepted. */
export const SESSION_OCCUPIED_ERROR_CODE = "SESSION_OCCUPIED";
export const SESSION_OCCUPIED_MESSAGE =
  "This session is running in another window.";

/** Transient and addressed to one client: `occupied` is relative to its receiver. */
export interface UiSessionOccupancyUpdatedEvent {
  readonly type: "session.occupancy.updated";
  readonly sessionId: string;
  readonly occupied: boolean;
}

export function isSessionOccupiedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === SESSION_OCCUPIED_ERROR_CODE
  );
}
