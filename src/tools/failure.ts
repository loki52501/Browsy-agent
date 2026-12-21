/** Thrown inside a tool and turned into an error result at its edge. `errorClass` is what callers branch on. */
export class ToolFailure extends Error {
  readonly errorClass: string;
  constructor(errorClass: string, message: string) {
    super(message);
    this.errorClass = errorClass;
  }
}

export const failureOf = (error: unknown): { errorClass: string; message: string } =>
  error instanceof ToolFailure
    ? { errorClass: error.errorClass, message: error.message }
    : { errorClass: 'tool_error', message: error instanceof Error ? error.message : String(error) };
