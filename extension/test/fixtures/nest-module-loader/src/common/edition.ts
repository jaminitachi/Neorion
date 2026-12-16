export const EDITIONS = { Cloud: 'cloud', Enterprise: 'enterprise' };

export function getEdition() {
  return process.env.EDITION ?? EDITIONS.Enterprise;
}

export async function getImportPath(isGetContext: boolean) {
  return isGetContext ? '../../ee' : '../../ce';
}
