# syntax=docker/dockerfile:1
FROM node:24.24.0-trixie-slim AS build
RUN npm install -g pnpm@12.29.0
WORKDIR /repo

# The lockfile alone keys the download layer, so editing sources skips it.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch

COPY apps apps
COPY packages packages
RUN pnpm install --offline --frozen-lockfile

# Declared late so a new commit does not rebuild the install layers.
ARG APP_REVISION
RUN pnpm --filter @acme/ygoma build
RUN pnpm --filter @acme/ygoma deploy --prod /deploy

# Same base as the build stage, so native modules keep a matching ABI.
FROM node:24.24.0-trixie-slim
ENV NODE_ENV=production \
    PORT=3000 \
    DEFAULT_DATABASE_URL=sqlite:/var/lib/ygoma/ygoma.db
WORKDIR /app
COPY --from=build /deploy ./
COPY apps/ygoma/start.sh ./
# Before VOLUME: Docker seeds a new volume from this directory, owner included.
RUN mkdir /var/lib/ygoma && chown node:node /var/lib/ygoma
VOLUME /var/lib/ygoma
USER node
EXPOSE 3000
# Behind an HTTPS proxy, set PUBLIC_ORIGIN to the address browsers use, such as
# https://yugioh.ma. Page forms sent from any other address answer 400.
# Without authMiddleware, posts from http:// on that same host still pass.
# Sign-in, beside PUBLIC_ORIGIN: AUTH_GOOGLE_CLIENT_ID and _CLIENT_SECRET, or for
# a self-hosted OpenID provider AUTH_OIDC_CLIENT_ID, _CLIENT_SECRET, _ISSUER.
# Renaming them, or swapping the provider behind an issuer, makes new accounts.
# Password sign-in: set AUTH_PASSWORD_PEPPER, from
# openssl rand 32 | basenc --base64url | tr -d =, kept apart from database
# backups. Losing the pepper locks out every password user.
# Anyone may sign up; AUTH_PASSWORD_SIGN_UP=off closes it.
# Each password hash takes 16 MiB, and 2 run at once.
# AUTH_PASSWORD_BREACH_CHECK=off stops sending new passwords' SHA-1 prefix to
# Have I Been Pwned. Rotate: old pepper to AUTH_PASSWORD_PEPPER_PREVIOUS, then
# a new one. Users move on sign-in; dropping the old one locks out the rest,
# and dumps stolen with the old one stay crackable.
# Rate limits count by client address: behind a proxy, set TRUSTED_PROXIES to
# its addresses as CIDRs (or unix for a Unix socket), else every request counts
# as the proxy's. Unset trusts none. Docker's userland proxy (published ports
# without iptables) makes every client the gateway's address: avoid it.
# Each replica counts on its own: 3 replicas allow up to 3 times each limit.

# Through node: the slim image has neither curl nor wget.
# Plain /_health, not ?full: liveness must not mark a degraded app unhealthy.
# The start period covers a long migration: the server only listens after it.
HEALTHCHECK --interval=10s --timeout=3s --start-period=5m --start-interval=1s \
  CMD ["node", "-e", "fetch(`http://localhost:${process.env.PORT}/_health`).then((response) => process.exit(response.ok ? 0 : 1), () => process.exit(1))"]
CMD ["sh", "start.sh"]
