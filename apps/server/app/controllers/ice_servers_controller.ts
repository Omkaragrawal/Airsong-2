import { type HttpContext } from '@adonisjs/core/http';
import { type IceServersResponseType } from '@airsong/protocol';

import iceConfig from '#config/ice';
import { buildIceServers } from '#ice/ice_servers';

/**
 * `GET /api/ice-servers` — the STUN and TURN servers a sender or receiver gives its RTCPeerConnection.
 * No token is needed. The config is validated once at boot; here each request only shapes the body,
 * minting a fresh per-request TURN credential when a shared secret is configured.
 */
export default class IceServersController {
  public index(ctx: HttpContext): void {
    const body: IceServersResponseType = buildIceServers(iceConfig, Date.now());
    ctx.response.header('Cache-Control', 'no-store');
    ctx.response.status(200).send(body);
  }
}
