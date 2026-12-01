import { analyzeFastApi } from '../core/frameworks/backend/fastapi/FastApiAdapter';

import { analyzeGin } from '../core/frameworks/backend/gin/GinAdapter';

export function analyze(root: string, framework: 'fastapi' | 'gin') {
  switch (framework) {
    case 'gin': return analyzeGin(root);
    case 'fastapi': return analyzeFastApi(root);
  }
}
