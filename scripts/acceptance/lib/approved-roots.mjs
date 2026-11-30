import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Synthetic approved-root library for the real-content case: a narrow skill
 * library outside DSH_HOME, a skill link into the agents root, and links that
 * point at the protected profile and credential file. Nothing here reads the
 * link destinations; the product must include the skill and refuse the
 * protected targets.
 */
export function buildApprovedRootsFixture({ run, instance, skillName = 'acceptance-approved-skill' }) {
  const library = join(run.root, 'approved-library')
  const skillDir = join(library, 'skills', skillName)
  mkdirSync(skillDir, { recursive: true, mode: 0o700 })
  const skillMarker = `approved-skill-marker-${String(Date.now())}`
  writeFileSync(join(skillDir, 'SKILL.md'), `# ${skillName}\n\n${skillMarker}\n`, { mode: 0o600 })
  writeFileSync(join(skillDir, 'notes.txt'), 'approved resource\n', { mode: 0o600 })
  const agentsSkills = join(instance.agents, 'skills')
  mkdirSync(agentsSkills, { recursive: true, mode: 0o700 })
  symlinkSync(skillDir, join(agentsSkills, skillName))
  // Protected links live inside the linked skill subtree so traversal is actually exercised.
  symlinkSync(join(instance.profilePath, 'cordis.patch.yml'), join(skillDir, 'linked-profile.yml'))
  symlinkSync(join(instance.home, '.credentials.yaml'), join(skillDir, 'linked-credentials'))
  return {
    library,
    skillName,
    skillMarker,
    protectedLinkName: 'linked-profile.yml',
    credentialLinkName: 'linked-credentials',
    protectedProfilePath: join(instance.profilePath, 'cordis.patch.yml'),
    credentialPath: join(instance.home, '.credentials.yaml'),
  }
}
