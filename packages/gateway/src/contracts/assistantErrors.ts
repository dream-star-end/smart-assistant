export class AssistantError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code)
  }
}

export class OperationConflict extends Error {
  constructor() { super('ASSISTANT_OPERATION_CONFLICT') }
}
