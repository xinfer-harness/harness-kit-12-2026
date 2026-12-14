# Deploying a Guandan build on AWS

The trial's live game runs one of the builds on AWS, many copies behind a load balancer. This guide says how we
deployed it, so you can deploy any build that passes the hidden tests. Each build's own `DEPLOY.md` covers one Linux
server with Docker (spec R53). This guide covers the step after that: several copies, a managed load balancer, a
shared database and real email.

Names such as `play.example.com` are examples. The guide leaves out our account, our network and our security setup.
Rule numbers, such as R50, are the spec's, in `product/docs/spec.md`.

## What runs

| Part | What we used | Why |
|---|---|---|
| Image | The build's own `Dockerfile`, at one fixed commit, built for linux/arm64 and pushed to ECR | The image is the build as it was scored. A new commit is a new deploy |
| Copies | ECS on EC2, host networking, one copy per instance | The copies must reach each other at the address they report (see below) |
| Instances | t4g.small (2 vCPU, 2 GB), the ECS-optimized Amazon Linux 2023 image for ARM, 2 to 8 | Small and cheap. An ECS capacity provider adds and removes them |
| Scaling | 2 to 4 copies, by target tracking on average CPU at 60% | Below the 80% at which a copy stops taking new tables (R64) |
| Load balancer | An Application Load Balancer: HTTPS, idle timeout 600 s, health check `GET /health` | A seat's WebSocket may carry nothing for three minutes (R74) |
| Database | Postgres, one database and one role for the build | The build makes its own tables (R73) |
| Secrets | Secrets Manager, passed to the container by ECS | No secret is in the image or the task definition |
| Email | Amazon SES over SMTP on port 465 | Sign-up codes, reset codes and invitations |
| Human check | A Cloudflare Turnstile widget for the game's host name only | Sign-up isn't open to scripts |
| AI players | An Anthropic key from a workspace with a monthly spending limit | When the limit is reached, the server makes the AI players' moves itself (R42) |
| Alarms | Too few healthy copies, and 5xx answers, by email | |

We wrote the stack in AWS CDK. Nothing here needs CDK: the console, CloudFormation or Terraform can make the same
parts.

## Before you start

1. Pick the build and its commit. Read its `DEPLOY.md`, mainly the part on moving to a new version. Our build says to
   stop every old copy before the new version starts, so a change to its tables can't race old code.
2. Have a domain, a certificate for the game's name in ACM, and a Postgres server that the copies can reach.
3. Make the settings of spec section 4.1:

| Setting | Value | Secret |
|---|---|---|
| `PORT` | `3000` | no |
| `TEST_MODE` | `0`. `1` opens the `/test/` routes to anyone | no |
| `BUILD_LABEL` | the run's name, such as `oa-3`, shown in the nav bar (R75) | no |
| `DATABASE_URL` | the build's own database | yes |
| `AI_MODEL` | a model name, such as `claude-haiku-5-5` | no |
| `ANTHROPIC_API_KEY` | the workspace's key | yes |
| `EMAIL_PROVIDER` | `smtp` | no |
| `SMTP_URL` | `smtps://<user>:<password>@<SES SMTP host>:465`, with the user and password URL-encoded | yes |
| `EMAIL_FROM` | such as `Guandan <guandan@example.com>` | no |
| `TURNSTILE_SITE_KEY` | the widget's site key. It is public | no |
| `TURNSTILE_SECRET_KEY` | the widget's secret key | yes |

Builds from the spec of 14 December 2026 on read two more settings: `ACCOUNTS_DATABASE_URL`, a second database for
accounts, ratings and finished matches, and `PUBLIC_URL`, the address every email link starts with. Read the spec of
the commit you deploy.

## The choices that matter

### Where the copies run

Any copy answers any request (R50), but a build may still send traffic between its copies. Ours writes its own address
to the database, and another copy connects to that address to reach a table it doesn't run. So each copy must report
an address the others can reach. We measured three ways to run copies on ECS:

| Option | What a copy reports | Result |
|---|---|---|
| Fargate | its first interface, `169.254.172.2`, a link-local address that is the same on every task | A copy connects to itself. Only one copy can run |
| EC2, `awsvpc` networking | depends on the order of the task's interfaces, which isn't fixed | Not settled by one passing test |
| EC2, host networking | the instance's own private address | Works. One copy runs on each instance, because each needs port 3000 |

So we use EC2 with host networking. Check how your build's copies find each other before you choose. A build whose
copies talk only through the database doesn't have this problem, so Fargate may suit it; we didn't test one.

The build's own proxy, from its `compose.yaml`, isn't needed: the load balancer sends each request to any copy. Ours
also couldn't work there, because it finds the copies by the Compose name `server`.

### The load balancer

- The idle timeout is a setting of the whole load balancer. A seat's connection may be quiet for three minutes (R74),
  so it must be longer than that. We use 600 seconds.
- The target group uses instance targets on port 3000, the health check `GET /health`, a deregistration delay of 30
  seconds and no stickiness. A copy answers `503` at `/health` from SIGTERM until it stops (R46), so the load
  balancer stops sending it new connections.
- Port 80 redirects to 443. Allow TLS 1.2 and 1.3 only.
- Forward only the game's own host name, and answer any other name with a 404. A build may make the links in its
  emails from the request's `Host` header; ours did. Otherwise anyone could make the game's email link to another
  site.

### The database

- Give each build its own database and role. Builds store their data differently, so another build can't take over a
  database. The accounts database of the spec of 14 December 2026 is the exception: its tables are fixed (section
  4.7), so builds can share it, and a person keeps one account across them.
- A copy holds at most 10 connections to a database (R49). During a deploy, old and new copies run side by side, so with 4 copies
  at most, 8 can run at once. Set the role's connection limit to fit: we use 90.
- Allow the role to log in only to its own database, and only from your network.
- The build makes and upgrades its tables itself, under a lock (R73). Back up the database as you back up the server.

### Secrets

- Keep the four secrets in Secrets Manager, and pass them to the container with ECS's `secrets` field.
- Only the task's execution role reads them. The game's container has no task role.
- Don't print them, and don't put them in the image, the task definition's plain settings or a log.

### Running code an agent wrote

The build is code that an agent wrote, so give it as little as it needs:

- Run it as a user other than root, drop every Linux capability, and set `no-new-privileges`.
- Give the task no role.
- With host networking, the container shares the instance's network. So keep the build's code from reaching the
  instance metadata service, where it could take the instance's role, and from your private network. A hop limit of 1
  on metadata tokens doesn't stop it, because the container isn't a hop away from the instance. Add firewall rules for
  the container's user, before the ECS agent starts, and test them from inside a container, as that user.
- Open only the ports the game needs: in, 3000 from the load balancer and from the other copies. Out, Postgres, 443
  and 465.

### Email

- Make an SMTP login for the game alone: an IAM user whose only policy allows `ses:SendRawEmail` when the sender is
  the game's address. Then the game can't send as anyone else, and you can remove the login without touching other
  email.
- The sending region must be out of the SES sandbox, or the game can email only addresses you have verified.
- Allow port 465 out. Our first deploy didn't, and every sign-up failed after two minutes.
- Check the login without emailing a real person: SES's mailbox simulator, such as `success@simulator.amazonses.com`,
  accepts mail and delivers nothing.

### AI players

Make an Anthropic workspace for the game, with its own key and a monthly spending limit. When the limit is reached,
the model calls fail and the server makes each AI player's move itself (R42), so tables never wait.

## The steps

1. **The database.** Make the role, with a generated password and the connection limit, and the database it owns.
   Limit where the role can log in from. Put the connection string in Secrets Manager.
2. **The other secrets.** The SMTP URL, the Turnstile secret key and the Anthropic key, each in Secrets Manager.
3. **The stack.** The image, the cluster, the instances and their capacity provider, the service with its scaling,
   the load balancer with its listener rules and target group, the log group and the alarms. Don't make the DNS record
   yet.
4. **Check through the load balancer's own name**, before anyone can find the game:
   - `/health` answers from each copy;
   - a table made through one copy, joined through another, plays a hand;
   - stopping a task mid-hand: the table goes on through another copy within 15 seconds (R67);
   - scaling: set each scaling alarm's state by hand with `aws cloudwatch set-alarm-state`, which runs the policy as
     real load would;
   - from inside a container, as the build's user: the metadata service and your private network refuse it.
5. **The DNS record.** An alias record from the game's name to the load balancer.
6. **A person's check.** On a phone: sign up with a real address, confirm the code, play a hand against AI players,
   invite someone and reset a password.

## Moving to another commit or build

- **Another commit of the same build:** read its `DEPLOY.md` again. An ECS deploy starts new copies before it stops
  old ones (a maximum of 200%). If the commit changes the build's tables, plan a short stop of every old copy instead.
- **Another build:** it gets its own database, role and connection string, because builds store their data
  differently. Change the repository, the commit and `BUILD_LABEL` together.
- Fix a fault in the build in the build's own repository, then deploy that commit.

## Cost

Roughly, per month, in us-east-2 in December 2026:

| Item | Cost |
|---|---|
| 2 to 4 t4g.small instances, with 30 GB volumes | about $29, up to $59 at four |
| The load balancer | about $18, plus traffic |
| Public IPv4 addresses (one per instance, three for the load balancer) | about $18, up to $26 |
| Secrets, logs, the image and email | about $3 |
| AI players | up to the workspace's limit |

We already had a Postgres server, so a database costs nothing extra here. The instances have public addresses, so
there's no NAT gateway.
