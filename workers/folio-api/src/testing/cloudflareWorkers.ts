/** Stands in for the runtime's "cloudflare:workers" module under vitest. */
export class DurableObject<E = unknown> {
  constructor(
    protected readonly ctx: DurableObjectState,
    protected readonly env: E,
  ) {}
}
