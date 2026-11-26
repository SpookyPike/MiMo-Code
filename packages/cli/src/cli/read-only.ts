// The global module is loaded before yargs runs its middleware.
const positionals = process.argv.slice(2).flatMap((arg, index, args) =>
  arg.startsWith("-") || args[index - 1] === "--log-level" ? [] : [arg],
)

export const readOnlyContext = positionals[0] === "debug" && positionals[1] === "context"

export function prepareCliStartup(opts: { pure?: boolean }, readOnly: boolean) {
  if (opts.pure) process.env.MIMOCODE_PURE = "1"
  return !readOnly
}
