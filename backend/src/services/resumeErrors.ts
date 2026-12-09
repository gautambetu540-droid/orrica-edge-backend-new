export class ResumeError extends Error {
  constructor(public readonly statusCode: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'ResumeError';
  }
}

export const resumeUnavailable = () =>
  new ResumeError(503, 'RESUME_UNAVAILABLE', 'Resume storage is temporarily unavailable. Please try again.');
