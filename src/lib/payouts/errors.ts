/** A refusal the person can act on; routes return it as `{ error }` with its status. */
export class PayoutError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}
