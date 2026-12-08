/** A failure with the HTTP status the caller should see. The request handler answers it as `{ error, ...extra }` with that status. */
export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly extra?: Record<string, unknown>
	) {
		super(message)
	}
}

export function fail(status: number, message: string, extra?: Record<string, unknown>): never {
	throw new HttpError(status, message, extra)
}
