# Alibaba Cloud ECS deployment for @echo-hand/cloud

This deployment keeps the release service on 127.0.0.1:18788, exposes only the
client gateway on loopback port 18443, and lets Caddy terminate public HTTPS.
The gateway still enforces the fixed client paths, request-size limits and the
service token before forwarding to the release service.

The repository does not contain an ECS address, SSH key, domain, certificate, or
production secrets. Fill those values on the server only.

## Install

Copy the repository to /opt/echo-hand, then run as root:

    DOMAIN=cloud.example.com bash deploy/cloud/install-ecs.sh

Create /var/lib/loop-evolution/config.json from config.example.json. Set a fresh
clientServiceToken, a separate management member token, and the Ed25519 bundle
signing key. Create gateway.json from gateway.example.json, using the same
service token and the local certificate. Keep both files mode 0600.

Start and verify:

    systemctl enable --now loop-evolution loop-evolution-gateway caddy
    node cloud/scripts/healthcheck.ts https://cloud.example.com

The check must report the public health endpoint as 200, the client gateway as
200, and an unauthenticated bundle pull as 401.

## External evolution loop

The desktop build pins the public bundle key and uses the public origin:

    LOOP_EVOLUTION_ORIGIN=https://webrtc.callfansai.com:7878
    LOOP_EVOLUTION_PUBLIC_KEYS={"evolution-20261218-01":"-----BEGIN PUBLIC KEY-----\\nMCowBQYDK2VwAyEAXnt3TPC4HtcMUM3LbhkaKEIFwneUjYwPrUcoJ7KkqXU=\\n-----END PUBLIC KEY-----\\n"}

In desktop settings for the selected phone-engine/<scope> partition, enable
idleFeedback with origin equal to the same HTTPS origin. Use aggregate, samples,
or receive according to the granted consent. The existing idle worker registers
the installation, uploads signed feedback, pulls at most one bundle per cycle,
verifies the pinned release key locally, and sends an installation or rejection
receipt. No admin token is placed in the desktop build.

To expose the pinned release key for the desktop build, run on the server:

    node cloud/scripts/export-bundle-public-key.ts /var/lib/loop-evolution/config.json

Copy the JSON object into LOOP_EVOLUTION_PUBLIC_KEYS. The private signing key remains on the server.
