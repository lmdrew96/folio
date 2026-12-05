import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

/**
 * Clerk session-token verification for folio-api. Kept free of Workers-only
 * imports so it can be unit tested in plain Node.
 *
 * Tokens are Clerk's default session JWTs (`getToken()`, no template): RS256,
 * signed by the instance's key at `<issuer>/.well-known/jwks.json`, ~60s
 * lifetime. `azp` is the origin that minted the token; checking it against the
 * app's own origins is what stops another site's Clerk token from working here.
 */
export type AuthConfig = { issuer: string; authorizedParties: string[] };

/** The WebSocket subprotocol. The browser sends `["folio", <token>]`, so the
 *  token travels in a header rather than the URL, which request logs record. */
export const WS_PROTOCOL = "folio";

const jwksByIssuer = new Map<string, JWTVerifyGetKey>();

const jwksFor = (issuer: string): JWTVerifyGetKey => {
  let keys = jwksByIssuer.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
    jwksByIssuer.set(issuer, keys);
  }
  return keys;
};

/**
 * The Clerk user id the token was issued to, or null when it's malformed,
 * badly signed, expired, from another issuer, or minted by another origin.
 * Anything that isn't a token problem (the JWKS fetch failing, say) throws,
 * so an outage surfaces as a 500 instead of signing everyone out.
 */
export const verifyClerkToken = async (
  token: string,
  config: AuthConfig,
  keys: JWTVerifyGetKey = jwksFor(config.issuer),
): Promise<string | null> => {
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: config.issuer,
      algorithms: ["RS256"],
      clockTolerance: 5,
    });
    if (typeof payload.sub !== "string" || payload.sub === "") return null;
    if (payload.azp !== undefined && !config.authorizedParties.includes(String(payload.azp))) {
      return null;
    }
    return payload.sub;
  } catch (e) {
    if (
      e instanceof errors.JWTExpired ||
      e instanceof errors.JWTClaimValidationFailed ||
      e instanceof errors.JWSSignatureVerificationFailed ||
      e instanceof errors.JWSInvalid ||
      e instanceof errors.JWTInvalid ||
      e instanceof errors.JOSEAlgNotAllowed ||
      e instanceof errors.JWKSNoMatchingKey
    ) {
      return null;
    }
    throw e;
  }
};

/** `Authorization: Bearer <token>` → the token. */
export const bearerToken = (request: Request): string | null => {
  const header = request.headers.get("Authorization");
  const match = header?.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
};

/** `Sec-WebSocket-Protocol: folio, <token>` → the token. */
export const websocketToken = (request: Request): string | null => {
  const offered = request.headers.get("Sec-WebSocket-Protocol");
  if (!offered) return null;
  const [protocol, token] = offered.split(",").map((p) => p.trim());
  return protocol === WS_PROTOCOL && token ? token : null;
};

/** `AUTHORIZED_PARTIES` is a comma-separated list of origins. */
export const parseParties = (raw: string): string[] =>
  raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
