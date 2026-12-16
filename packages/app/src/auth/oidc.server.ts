import {
  allowInsecureRequests,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  calculatePKCECodeChallenge,
  type ClientAuth,
  ClientSecretBasic,
  ClientSecretPost,
  clockTolerance,
  Configuration,
  type CustomFetch,
  customFetch,
  discovery,
  enableNonRepudiationChecks,
  type ServerMetadata,
} from "openid-client";
import type { Login } from "./users.server.ts";

export interface LoginChecks {
  state: string;
  nonce: string;
  codeVerifier: string;
}

// One kind per protocol: a later OAuth 2 provider reads its user elsewhere.
export interface AuthProvider {
  name: string;
  label: string;
  getAuthorizationUrl: (
    checks: LoginChecks & { redirectUri: string; prompt?: string },
  ) => Promise<URL>;
  // Throws unless the callback passes every check.
  getLogin: (callbackUrl: URL, checks: LoginChecks) => Promise<Login>;
}

export interface OidcSettings {
  name: string;
  label: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
}

const timeoutSeconds = 5;
const failureMemoryMs = 10_000;

const getAuthMethods = (metadata: ServerMetadata) => {
  // The spec default when the list is missing.
  return (
    metadata.token_endpoint_auth_methods_supported ?? ["client_secret_basic"]
  );
};

const checkAuthMethods = (metadata: ServerMetadata) => {
  const methods = getAuthMethods(metadata);
  if (
    !methods.includes("client_secret_basic") &&
    !methods.includes("client_secret_post")
  ) {
    const message = `${metadata.issuer} takes neither client_secret_basic nor client_secret_post`;
    throw new Error(message);
  }
};

// Picked per request: discovery needs the method before the metadata exists.
// Post first: Basic form-encodes `-` as `%2D`, which Google does not decode.
const createClientAuth = (clientSecret: string): ClientAuth => {
  const basic = ClientSecretBasic(clientSecret);
  const post = ClientSecretPost(clientSecret);
  return (metadata, client, body, headers) => {
    const isPost = getAuthMethods(metadata).includes("client_secret_post");
    (isPost ? post : basic)(metadata, client, body, headers);
  };
};

const maxClaimLength = 200;

// Too long is dropped, keeping the stored value.
const getStringClaim = (value: unknown) => {
  const isValid =
    typeof value === "string" && value !== "" && value.length <= maxClaimLength;
  return isValid ? value : undefined;
};

// Read at call time, so a tunnel or a test can stand in for it.
const fetchProvider: CustomFetch = (url, options) => fetch(url, options);

const discoverConfiguration = async (settings: OidcSettings) => {
  const { issuer, clientId, clientSecret } = settings;
  // Only loopback issuers in the dev server get here with http. Discovery
  // allows http only when it finds this very function in `execute`.
  // oxlint-disable-next-line typescript/no-deprecated -- loopback dev only
  const allowHttp = [allowInsecureRequests];
  const isHttp = new URL(issuer).protocol === "http:";
  const execute = isHttp ? allowHttp : [];
  const options = {
    [customFetch]: fetchProvider,
    timeout: timeoutSeconds,
    execute,
  };
  const client = { client_secret: clientSecret, [clockTolerance]: 30 };
  // Not rebuilt from serverMetadata(): its copy loses the Entra issuer check.
  const config = await discovery(
    new URL(issuer),
    clientId,
    client,
    createClientAuth(clientSecret),
    options,
  );
  checkAuthMethods(config.serverMetadata());
  enableNonRepudiationChecks(config);
  return config;
};

// Never caches a pending promise: workerd cancels I/O shared by requests.
const createConfigurationCache = (settings: OidcSettings) => {
  let configuration: Configuration | undefined;
  let failure: { error: unknown; until: number } | undefined;

  return async () => {
    if (configuration) return configuration;
    if (failure && Date.now() < failure.until) throw failure.error;

    try {
      configuration = await discoverConfiguration(settings);
      failure = undefined;
      return configuration;
    } catch (error) {
      failure = { error, until: Date.now() + failureMemoryMs };
      throw error;
    }
  };
};

export const createOidcProvider = (settings: OidcSettings): AuthProvider => {
  const { name, label } = settings;
  const getConfiguration = createConfigurationCache(settings);
  return {
    name,
    label,
    getAuthorizationUrl: async ({
      redirectUri,
      state,
      nonce,
      codeVerifier,
      prompt,
    }) => {
      const config = await getConfiguration();
      const challenge = await calculatePKCECodeChallenge(codeVerifier);
      return buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        scope: "openid email profile",
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: "S256",
        ...(prompt === undefined ? {} : { prompt }),
      });
    },
    getLogin: async (callbackUrl, { state, nonce, codeVerifier }) => {
      const config = await getConfiguration();
      const tokens = await authorizationCodeGrant(config, callbackUrl, {
        expectedState: state,
        expectedNonce: nonce,
        pkceCodeVerifier: codeVerifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims) throw new Error(`${name} sent no ID token`);

      return {
        provider: name,
        subject: claims.sub,
        name: getStringClaim(claims.name),
        // Unverified, anyone could show up as someone else.
        email:
          claims.email_verified === true
            ? getStringClaim(claims.email)
            : undefined,
      };
    },
  };
};
