#!/bin/sh
# Creates a self-signed "Quay Development" code-signing identity in the login
# keychain. Dev builds signed with it keep the same identity across rebuilds,
# so Keychain access and privacy permissions only need granting once.
# Remove it any time from Keychain Access (search "Quay Development").
set -eu
if security find-certificate -c "Quay Development" >/dev/null 2>&1; then
  echo "Quay Development certificate already exists"
  exit 0
fi
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cat > "$dir/cert.cnf" <<'CNF'
[ req ]
distinguished_name = dn
prompt = no
x509_extensions = ext
[ dn ]
CN = Quay Development
[ ext ]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
CNF
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$dir/key.pem" -out "$dir/cert.pem" -days 3650 -config "$dir/cert.cnf" 2>/dev/null
pw=$(openssl rand -hex 16)
openssl pkcs12 -export -inkey "$dir/key.pem" -in "$dir/cert.pem" -name "Quay Development" -out "$dir/quay.p12" \
  -passout "pass:$pw" -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1
security import "$dir/quay.p12" -k "$HOME/Library/Keychains/login.keychain-db" -P "$pw" -T /usr/bin/codesign
echo "Created the Quay Development signing identity"
