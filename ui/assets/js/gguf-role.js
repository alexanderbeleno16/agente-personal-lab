/** Identify auxiliary GGUF artifacts by a separated token in the filename, not its directories. */
export function ggufAuxiliaryRole(path) {
  const filename = path.split(/[/\\]/u).at(-1).toLowerCase()
  if (!filename.endsWith('.gguf')) return null
  return /(?:^|[^\p{L}\p{N}])(mtp|mmproj)(?=$|[^\p{L}\p{N}])/u.exec(filename.slice(0, -5))?.[1] ?? null
}
