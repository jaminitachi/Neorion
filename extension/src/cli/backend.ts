import { analyzeFastApi } from '../core/frameworks/backend/fastapi/FastApiAdapter';

export function analyze(root: string, framework: 'fastapi') {
  switch (framework) {
    case 'fastapi': return analyzeFastApi(root);
  }
}
