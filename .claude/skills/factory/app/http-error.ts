/** A failure with the HTTP status the caller should see. The request handler answers it as `{ error }` with that status. */
export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message)
	}
}

export function fail(status: number, message: string): never {
	throw new HttpError(status, message)
}
