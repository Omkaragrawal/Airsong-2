import env from '#start/env';
import { parseIceConfig, type IceConfigType } from '#ice/ice_servers';

/**
 * The validated STUN/TURN configuration, parsed once from env. AdonisJS loads every file in `config/`
 * at boot (before the HTTP server listens), so a bad setting throws here and stops startup rather than
 * surfacing on the first request. `parseIceConfig` is pure; this file only feeds it the env values.
 */
const iceConfig: IceConfigType = parseIceConfig({
  STUN_URLS: env.get('STUN_URLS'),
  TURN_URLS: env.get('TURN_URLS'),
  TURN_USERNAME: env.get('TURN_USERNAME'),
  TURN_CREDENTIAL: env.get('TURN_CREDENTIAL'),
  TURN_SECRET: env.get('TURN_SECRET'),
  TURN_TTL: env.get('TURN_TTL'),
});

export default iceConfig;
