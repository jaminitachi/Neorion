import { readFileSync } from 'fs';

export enum EDITIONS {
  Cloud = 'cloud',
  Enterprise = 'enterprise',
}

export function getEdition(): EDITIONS {
  return readFileSync('.edition', 'utf8').trim() as EDITIONS;
}

export async function getImportPath(isGetContext: boolean): Promise<string> {
  return isGetContext ? '../../ee' : '../../ce';
}
