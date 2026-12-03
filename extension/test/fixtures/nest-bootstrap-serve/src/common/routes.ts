export enum ApiRoute {
  Prefix = 'api',
}

export const enum Section {
  Items = 'items',
  Pages = 'pages',
}

export const HEALTH_PATH = 'health';

export const ItemPaths = {
  list: '',
  byId: ':id',
} as const;
