import type { FrameworkManifest } from './RouterProbe';

export type BackendFramework = 'nestjs' | 'fastapi' | 'gin';

export function backendFramework(pkg?: FrameworkManifest | null): 'nestjs' | undefined {
  if (typeof (pkg?.dependencies?.['@nestjs/core'] ?? pkg?.devDependencies?.['@nestjs/core']) === 'string') return 'nestjs';
}
