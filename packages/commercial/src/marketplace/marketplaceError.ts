export class MarketplaceError extends Error {
  constructor(
    readonly code:
      | 'SLUG_OWNED_BY_OTHER'
      | 'LISTING_REVOKED'
      | 'DUPLICATE_VERSION'
      | 'VERSION_NOT_FOUND'
      | 'NOT_PENDING'
      | 'REVIEWER_IS_AUTHOR'
      | 'NOT_INSTALLABLE'
      | 'KIND_MISMATCH'
      | 'ARTIFACT_MISMATCH'
      | 'INVALID_CAPABILITY'
      | 'INSTALL_CONFLICT',
    message: string,
  ) {
    super(message)
    this.name = 'MarketplaceError'
  }
}
