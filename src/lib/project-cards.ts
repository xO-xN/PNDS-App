import type { InstalledBundleIdentity } from '@/lib/tauri-bindings'

export type BundleIdentities = Readonly<
  Record<string, InstalledBundleIdentity | undefined>
>

export interface ProjectCard {
  key: string
  path: string
  defaultPath: string
  members: string[]
  bundleId: string | null
}

const SEMVER =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const NUMERIC = /^[0-9]+$/

function parseVersion(version: string) {
  const match = SEMVER.exec(version)
  if (!match || match[0] !== version) return null
  const prerelease = match[4]?.split('.') ?? []
  if (prerelease.some(part => NUMERIC.test(part) && /^0[0-9]/.test(part)))
    return null
  return {
    core: match.slice(1, 4).map(part => BigInt(part)),
    prerelease,
  }
}

function compareVersions(
  a: ReturnType<typeof parseVersion>,
  b: ReturnType<typeof parseVersion>
): number {
  if (!a || !b) return Number(!!a) - Number(!!b)
  for (const [i, part] of a.core.entries()) {
    const other = b.core[i] ?? 0n
    if (part !== other) return part > other ? 1 : -1
  }
  if (!a.prerelease.length || !b.prerelease.length)
    return Number(!a.prerelease.length) - Number(!b.prerelease.length)

  for (const [i, part] of a.prerelease.entries()) {
    const other = b.prerelease[i]
    if (other === undefined) return 1
    if (part === other) continue
    const numeric = NUMERIC.test(part)
    const otherNumeric = NUMERIC.test(other)
    if (numeric !== otherNumeric) return numeric ? -1 : 1
    if (numeric) return BigInt(part) > BigInt(other) ? 1 : -1
    return part > other ? 1 : -1
  }
  return a.prerelease.length - b.prerelease.length
}

/** Group only within the ordered paths of one list. */
export function projectCards(
  paths: readonly string[],
  identities: BundleIdentities,
  choices: Readonly<Record<string, string | undefined>>,
  folderId: string | null
): ProjectCard[] {
  const groups = new Map<string, ProjectCard>()
  for (const path of paths) {
    const bundleId = identities[path]?.id ?? null
    const key = JSON.stringify([
      folderId,
      bundleId,
      bundleId === null ? path : null,
    ])
    const card = groups.get(key)
    if (card) {
      if (!card.members.includes(path)) card.members.push(path)
    } else {
      groups.set(key, {
        key,
        path,
        defaultPath: path,
        members: [path],
        bundleId,
      })
    }
  }
  for (const card of groups.values()) {
    if (card.members.length === 1) continue
    const versions = card.members.map(path => ({
      path,
      version: parseVersion(identities[path]?.version ?? ''),
    }))
    versions.sort((a, b) => compareVersions(b.version, a.version))
    card.defaultPath = versions[0]?.path ?? card.path
    const chosen = choices[card.key]
    card.path =
      chosen && card.members.includes(chosen) ? chosen : card.defaultPath
  }
  return [...groups.values()]
}
