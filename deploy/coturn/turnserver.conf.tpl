# TURN for phones that cannot reach the computer directly (doc/MOBILE.md P3).
# Filled in by the compose file: __TURN_SECRET__, __EXTERNAL_IP__ (public address), __LISTEN_IP__ (private address of this machine).
listening-port=3478
listening-ip=__LISTEN_IP__
relay-ip=__LISTEN_IP__
# Behind 1:1 NAT: clients are told the public address.
external-ip=__EXTERNAL_IP__/__LISTEN_IP__
fingerprint
realm=loop
# Short-lived credentials minted by the computer: user name = <expiry unix time>:<who>,
# password = base64(HMAC-SHA1(secret, user name)).
use-auth-secret
static-auth-secret=__TURN_SECRET__
# A small, fixed relay range, so only it needs opening.
min-port=49152
max-port=49251
total-quota=60
user-quota=6
# Bytes per second per session (12 Mbit/s): a 6 Mbit/s screen fits with room.
max-bps=1500000
# UDP relaying only, no multicast, no loopback peers.
no-tcp-relay
no-multicast-peers
no-loopback-peers
no-cli
no-tls
no-dtls
# Never relay into this machine or the networks behind it: private ranges, Docker bridges, loopback, link-local.
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=224.0.0.0-255.255.255.255
log-file=stdout
simple-log
