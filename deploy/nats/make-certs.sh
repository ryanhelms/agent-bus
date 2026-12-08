#!/bin/sh
# Create a private certificate authority and one server certificate for the broker.
# Usage: make-certs.sh OUTPUT_DIR HOST [HOST...]    HOST is a DNS name or an IP address the clients will use.
# Give every client ca.pem (as tls.ca_file). Keep ca.key offline; the broker needs only server.pem and server.key.
set -eu
[ "$#" -ge 2 ] || { echo "usage: $0 OUTPUT_DIR HOST [HOST...]" >&2; exit 2; }
out=$1; shift
umask 077
mkdir -p "$out"
san=""; n=0
for h in "$@"; do
  n=$((n + 1))
  case "$h" in
    *[!0-9.]*) kind=DNS ;;
    *) kind=IP ;;
  esac
  san="${san:+$san,}$kind:$h"
done
printf 'basicConstraints=CA:FALSE\nsubjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$san" > "$out/server.ext"
printf 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n' > "$out/ca.ext"
openssl ecparam -name prime256v1 -genkey -noout -out "$out/ca.key"
openssl req -new -x509 -key "$out/ca.key" -sha256 -days 3650 -subj "/CN=Agent Bus broker CA" -out "$out/ca.pem" -extensions v3_ca -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
openssl ecparam -name prime256v1 -genkey -noout -out "$out/server.key"
openssl req -new -key "$out/server.key" -subj "/CN=agent-bus-broker" -out "$out/server.csr"
openssl x509 -req -in "$out/server.csr" -CA "$out/ca.pem" -CAkey "$out/ca.key" -CAcreateserial -days 825 -sha256 -extfile "$out/server.ext" -out "$out/server.pem" 2>/dev/null
rm -f "$out/server.csr" "$out/server.ext" "$out/ca.ext" "$out/ca.srl"
chmod 0644 "$out/ca.pem" "$out/server.pem"
chmod 0640 "$out/server.key"
echo "wrote $out/ca.pem (give to clients), $out/server.pem and $out/server.key (broker); keep $out/ca.key offline"
