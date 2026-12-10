/**
 * A `.vajra.json` that Vajra refuses to run. The class lives on its own so the
 * network-policy parser can throw the same error the loader reports, without a
 * circular import between the two guard modules.
 */
export class PolicyFileError extends Error {}
