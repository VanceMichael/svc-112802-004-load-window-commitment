export class ParkError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ParkError';
    this.code = code;
    this.details = details;
  }

  get httpStatus() {
    switch (this.code) {
      case 'NOT_FOUND':
        return 404;
      case 'CONFLICT':
      case 'INVALID_STATE':
        return 409;
      case 'VALIDATION':
        return 400;
      default:
        return 500;
    }
  }
}

export function validation(message, details) {
  return new ParkError('VALIDATION', message, details);
}

export function notFound(message, details) {
  return new ParkError('NOT_FOUND', message, details);
}

export function conflict(message, details) {
  return new ParkError('CONFLICT', message, details);
}

export function invalidState(message, details) {
  return new ParkError('INVALID_STATE', message, details);
}
