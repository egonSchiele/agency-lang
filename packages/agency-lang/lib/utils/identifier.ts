/** The identifier grammar as a regex: the leading `letter | "_"` of
 *  variableNameParser, then varNameChar (lib/parsers/parsers.ts, which
 *  exports this too). Single source: import this rather than restating it.
 *  It is in a file of its own so the runtime can use it without the
 *  parser. */
export const LEGAL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
