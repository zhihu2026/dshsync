import { createEndpointTools } from '../client/endpoint.mjs'

const endpoint = createEndpointTools()

export const {
  CollectionError,
  DEFAULT_BACKUP_COLLECTION,
  MAX_COLLECTION_LENGTH,
  normalizeCollectionName,
  encodeCollectionSegment,
  canonicalEndpoint,
  splitCollectionUrl,
  resolveCollection,
} = endpoint
