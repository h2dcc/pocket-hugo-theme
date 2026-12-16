/** Error type shared by the pocket-studio browser modules. */
export class StudioError extends Error {
  constructor(code, status, message, extra = {}) {
    super(message || code);
    this.name = "StudioError";
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}
