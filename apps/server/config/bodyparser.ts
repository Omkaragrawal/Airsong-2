import { defineConfig } from '@adonisjs/core/bodyparser';

const bodyParserConfig = defineConfig({
  /**
   * HTTP methods whose bodies are parsed.
   */
  allowedMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],

  /**
   * The "application/x-www-form-urlencoded" parser.
   */
  form: {
    convertEmptyStringsToNull: true,
    types: ['application/x-www-form-urlencoded'],
  },

  /**
   * The JSON parser.
   */
  json: {
    // The body parser must not mutate values: an SDP answer must survive byte-for-byte, including its
    // trailing CRLF, so leave trimming off and keep empty strings as empty strings (an empty `sdp`
    // must reach the Zod schema as a string and fail as INVALID_SDP, not become null). The Zod schemas
    // do all normalization (nameSchema trims the name).
    convertEmptyStringsToNull: false,
    trimWhitespaces: false,
    // The largest sender body is an SDP answer; 64 KB leaves headroom over the 16 KB SDP cap. A larger
    // body is rejected with 413 before any route runs.
    limit: '64kb',
    types: ['application/json', 'application/json-patch+json', 'application/vnd.api+json', 'application/csp-report'],
  },

  /**
   * The "application/sdp" parser. WHEP offers and answers are raw SDP, read with
   * `request.raw()`, so they are kept as a single raw string rather than parsed.
   */
  raw: {
    limit: '64kb',
    types: ['application/sdp'],
  },

  /**
   * The "multipart/form-data" parser. This server takes no file uploads.
   */
  multipart: {
    autoProcess: false,
    convertEmptyStringsToNull: true,
    processManually: [],
    limit: '20mb',
    types: ['multipart/form-data'],
  },
});

export default bodyParserConfig;
