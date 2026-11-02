// Argument validation for the lan:* IPC handlers. Kept free of Electron so the
// exact-arity / exact-type rules are unit-testable under plain Node.

/** Throws unless the handler received no arguments. */
export function expectNoArgs(channel: string, args: unknown[]): void {
  if (args.length !== 0) throw new TypeError(`${channel} takes no arguments`)
}

/** Returns the single boolean argument; anything else (count or type) throws. */
export function expectOneBoolean(channel: string, args: unknown[]): boolean {
  if (args.length !== 1 || typeof args[0] !== 'boolean') {
    throw new TypeError(`${channel} takes one boolean`)
  }
  return args[0]
}
