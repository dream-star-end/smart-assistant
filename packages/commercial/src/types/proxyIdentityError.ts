export class IdentityError extends Error {
  constructor(
    /** 错误码,只进 server log,不外泄给客户端 */
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "IdentityError";
  }
}
