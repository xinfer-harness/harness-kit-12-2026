# The AgentCore sandbox's image for the harness trial (task #166; design 2026-12-12, section 6). It gives the agent what
# a plain run has on rag-dev: Ubuntu 24.04, Node 24, pnpm 10.33, git, PostgreSQL 16 installed and not running, and
# Chromium's system libraries, so `playwright install chromium` is enough. AgentCore needs linux/arm64, bash, sh, sleep,
# base64, cat, dirname, env, ls, mkdir, rm, tar and a writable /tmp. No ENTRYPOINT, CMD, USER or WORKDIR: the harness
# replaces the first two, and the sandbox runs as root.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

# PostgreSQL 16 without the cluster the package would make: the agent makes its own, as the postgres user.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl git tar xz-utils procps postgresql-common \
	&& echo "create_main_cluster = false" >> /etc/postgresql-common/createcluster.conf \
	&& apt-get install -y --no-install-recommends postgresql-16 \
	&& rm -rf /var/lib/apt/lists/*

ARG NODE_VERSION=24.23.0
ARG NODE_SHA256=2887a787e600588c0bac69748f8544b5627aff1e6957634225e6f59940297d7b
RUN curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-arm64.tar.xz" \
	&& echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
	&& tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner \
	&& rm /tmp/node.tar.xz

RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

RUN npx -y playwright@1.66.0 install-deps chromium \
	&& rm -rf /var/lib/apt/lists/* /root/.npm
