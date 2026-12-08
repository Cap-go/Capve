/** Name, message, and cause message. No stack, request, or cookie. */
export function describeApiError(error: unknown): string {
  if (!(error instanceof Error)) return "error";
  const cause = causeText(error.cause);
  const detail = `${error.name}: ${error.message}`;
  return cause ? `${detail} | cause ${cause}` : detail;
}

function causeText(cause: unknown): string | null {
  if (cause == null) return null;
  if (cause instanceof Error) return `${cause.name}: ${cause.message}`;
  if (typeof cause === "string") return cause;
  if (typeof cause === "object" && "message" in cause && typeof cause.message === "string") {
    const name = "name" in cause && typeof cause.name === "string" ? cause.name : "Error";
    return `${name}: ${cause.message}`;
  }
  return null;
}
