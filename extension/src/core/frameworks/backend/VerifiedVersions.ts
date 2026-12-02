export type BackendFrameworkName = 'gin' | 'fastapi' | 'nestjs';
export type NestProfile = 'nest7' | 'nest8' | 'nest94' | 'nest11';

export interface VerifiedEntry {
  framework: BackendFrameworkName;
  versions: readonly string[];
  evidence: string;
  profile?: string;
}

export const VERIFIED: readonly VerifiedEntry[] = [
  { framework: 'gin', versions: ['v1.7.7', 'v1.8.2', 'v1.9.1', 'v1.10.0', 'v1.12.0'], evidence: 'test/version-evidence/gin.json' },
  { framework: 'fastapi', versions: [], evidence: '', profile: 'legacy-0.79' },
  { framework: 'nestjs', versions: ['7.6.18', '8.4.7', '9.3.0', '9.4.3', '10.4.22', '11.1.29'], evidence: 'test/version-evidence/nest.json' },
];

const exactGinTag = /^v\d+\.\d+\.\d+$/;
const semverValue = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// Nest semantics by @nestjs/core major and minor. Values that are not a single
// version, such as ranges, get the newest profile.
export function nestProfile(value: string | undefined): NestProfile {
  const parsed = value ? semverValue.exec(value) : null;
  if (!parsed) return 'nest11';
  const major = Number(parsed[1]);
  const minor = Number(parsed[2]);
  if (major <= 7) return 'nest7';
  if (major === 8 || major === 9 && minor < 4) return 'nest8';
  if (major === 9 || major === 10) return 'nest94';
  return 'nest11';
}

export function classify(framework: BackendFrameworkName, value: string | undefined): { verified: boolean; profile?: string } {
  const entry = VERIFIED.find(item => item.framework === framework);
  if (framework === 'gin') {
    return { verified: !!value && exactGinTag.test(value) && !!entry?.versions.includes(value) };
  }
  if (framework === 'fastapi') {
    return { verified: !!value && /^0\.79\.\d+$/.test(value), profile: entry?.profile };
  }
  return { verified: !!value && semverValue.test(value) && !!entry?.versions.includes(value), profile: nestProfile(value) };
}
