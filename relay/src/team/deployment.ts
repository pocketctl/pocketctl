import { TeamRepositoryError } from './repository.js'

export type DeploymentEnvironment = 'staging' | 'production'

function invalidReceipt(): never {
  throw new TeamRepositoryError('evidence_required', '部署回执需要环境和带 SHA-256 的实际部署产物')
}

// An OCI digest or a downloadable file with an explicit content digest. No
// credentials, signed query strings, floating tags or shell commands enter chat.
function pinnedArtifact(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 768) return false
  if (/^[a-z0-9.-]+(?::[0-9]{1,5})?\/(?:[a-z0-9._-]+\/)*[a-z0-9._-]+@sha256:[a-f0-9]{64}$/.test(value)) {
    return !value.split('/').some(part => part === '.' || part === '..')
  }
  return /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?\/[A-Za-z0-9._~/-]+#sha256=[a-f0-9]{64}$/.test(value)
    && !value.split('/').some(part => part === '.' || part === '..')
}

export function deploymentArtifacts(bytes: Buffer, stage: DeploymentEnvironment): string[] {
  if (bytes.length > 16384) return invalidReceipt()
  let data
  try { data = JSON.parse(bytes.toString('utf8')) } catch { return invalidReceipt() }
  if (data?.environment !== stage || !Array.isArray(data.artifacts) || !data.artifacts.length
    || data.artifacts.length > 16 || !data.artifacts.every(pinnedArtifact)
    || new Set(data.artifacts).size !== data.artifacts.length) return invalidReceipt()
  if (stage === 'staging') {
    const tests = data.tests
    if (!Array.isArray(tests) || !tests.length || tests.length > 64
      || !tests.every(test => typeof test?.name === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(test.name) && test.result === 'passed')
      || new Set(tests.map(test => test.name)).size !== tests.length)
      throw new TeamRepositoryError('evidence_required', '测试部署回执必须列出实际运行且通过的测试')
  }
  return [...data.artifacts].sort()
}

export function testedArtifacts(inputs: {code?: {kind: string}; deployment_artifacts?: string[]}[]): string[] {
  const tested = inputs.length === 1 && inputs[0].code?.kind === 'staging' && inputs[0].deployment_artifacts
  if (!tested || !tested.length || !tested.every(pinnedArtifact)) {
    throw new TeamRepositoryError('evidence_required', '缺少已验收测试部署的产物清单')
  }
  return tested
}

export function deploymentInstruction(kind: string | undefined, inputs: Parameters<typeof testedArtifacts>[0]): string {
  if (kind === 'staging') return '\n\n在测试环境部署冻结提交并运行验收测试。请让已授权的 CI 连接器对实际运行的产物提交 deploy.staging 检查，通过后再交给生产。'
  if (kind === 'production') return '\n\n将以下测试通过的固定产物按摘要发布到生产，核对实际运行的版本，并由 CI 连接器提交 deploy.production 回执。\n' + testedArtifacts(inputs).join('\n')
  return ''
}
