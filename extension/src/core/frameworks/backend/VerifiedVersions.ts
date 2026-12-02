export type BackendFrameworkName = 'gin' | 'fastapi' | 'nestjs';

export interface VerifiedEntry {
  framework: BackendFrameworkName;
  versions: readonly string[];
  evidence: string;
  profile?: string;
}

export const VERIFIED: readonly VerifiedEntry[] = [
  { framework: 'gin', versions: ['v1.7.7', 'v1.8.2', 'v1.9.1', 'v1.10.0', 'v1.12.0'], evidence: 'test/version-evidence/gin.json' },
  { framework: 'fastapi', versions: [], evidence: '', profile: 'legacy-0.79' },
  { framework: 'nestjs', versions: [], evidence: '', profile: 'nest7' },
];

const exactGinTag = /^v\d+\.\d+\.\d+$/;

export function classify(framework: BackendFrameworkName, value: string | undefined): { verified: boolean; profile?: string } {
  const entry = VERIFIED.find(item => item.framework === framework);
  if (framework === 'gin') {
    return { verified: !!value && exactGinTag.test(value) && !!entry?.versions.includes(value) };
  }
  if (framework === 'fastapi') {
    return { verified: !!value && /^0\.79\.\d+$/.test(value), profile: entry?.profile };
  }
  return { verified: !!value && value.startsWith('7.'), profile: entry?.profile };
}
