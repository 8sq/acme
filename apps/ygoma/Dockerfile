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
# ALLOWED_HOSTS: such as yugioh.ma,www.yugioh.ma. Unset answers on any host.
# TRUSTED_PROXIES: the proxy's CIDRs. Without it, forms sent over HTTPS answer
# 400 and every client shares the proxy's rate limit.
# The proxy must pass Host, set X-Forwarded-Proto and X-Forwarded-For, and
# redirect or refuse plain http.
# AUTH_GOOGLE_* or AUTH_OIDC_*: CLIENT_ID, CLIENT_SECRET, and ISSUER for OIDC.
# Renaming a provider or changing its issuer makes new accounts.
# AUTH_PASSWORD_PEPPER: openssl rand 32 | basenc --base64url | tr -d =
# Losing the pepper locks out every password user. Keep it out of backups.
# AUTH_PASSWORD_PEPPER_PREVIOUS: the old pepper, after a change. Removing it
# locks out users who have not signed in since.
# AUTH_PASSWORD_SIGN_UP=off closes sign-up, which is open to anyone.
# AUTH_PASSWORD_BREACH_CHECK=off stops the calls to Have I Been Pwned.

# Through node: the slim image has neither curl nor wget.
# Plain /_health, not ?full: liveness must not mark a degraded app unhealthy.
# The start period covers a long migration: the server only listens after it.
HEALTHCHECK --interval=10s --timeout=3s --start-period=5m --start-interval=1s \
  CMD ["node", "-e", "fetch(`http://localhost:${process.env.PORT}/_health`).then((response) => process.exit(response.ok ? 0 : 1), () => process.exit(1))"]
CMD ["sh", "start.sh"]
