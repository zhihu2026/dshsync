export class BackupError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
    Object.assign(this, details);
  }
}
