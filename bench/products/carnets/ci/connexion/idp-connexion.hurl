# Généré par le banc. Ne pas modifier à la main.

# Découvrir le fournisseur
GET http://127.0.0.1:4462/.well-known/openid-configuration
HTTP 200
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.issuer" == "http://127.0.0.1:4462"
jsonpath "$.token_endpoint" == "http://127.0.0.1:4462/token"
jsonpath "$.jwks_uri" == "http://127.0.0.1:4462/jwks"
jsonpath "$.grant_types_supported" count == 2
jsonpath "$.grant_types_supported" contains "password"
jsonpath "$.grant_types_supported" contains "client_credentials"
jsonpath "$.token_endpoint_auth_methods_supported" count == 2
jsonpath "$.token_endpoint_auth_methods_supported" contains "client_secret_basic"
jsonpath "$.token_endpoint_auth_methods_supported" contains "client_secret_post"
jsonpath "$.id_token_signing_alg_values_supported" count == 1
jsonpath "$.id_token_signing_alg_values_supported" contains "EdDSA"

# Demander un jeton
POST http://127.0.0.1:4462/token
[Form]
scope: notes
password: {{alice_password}}
username: alice
client_id: notes
grant_type: password
client_secret: {{notes_client_secret}}
HTTP 200
[Captures]
token: jsonpath "$.access_token"
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.access_token" matches /\S/
jsonpath "$.token_type" == "Bearer"
jsonpath "$.expires_in" == 300
jsonpath "$.scope" == "notes"

# Lire les clés publiques
GET http://127.0.0.1:4462/jwks
HTTP 200
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.keys" count == 1
jsonpath "$.keys[?@.kty=='OKP'].crv" == "Ed25519"
jsonpath "$.keys[?@.kty=='OKP'].x" == "lZIuoQv2rMP9M7rCCoJO4f_3J5twRW3zmsm0Z78JVKk"
jsonpath "$.keys[?@.kty=='OKP'].kid" == "bc364e313e4156aa"
jsonpath "$.keys[?@.kty=='OKP'].alg" == "EdDSA"
jsonpath "$.keys[?@.kty=='OKP'].use" == "sig"

# Refuser un mot de passe faux
POST http://127.0.0.1:4462/token
[Form]
password: faux
username: alice
client_id: notes
grant_type: password
client_secret: {{notes_client_secret}}
HTTP 400
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.error" == "invalid_grant"
jsonpath "$.error_description" == "Identifiant ou mot de passe refusé."

# Refuser un client inconnu
POST http://127.0.0.1:4462/token
[Form]
client_id: inconnu
grant_type: client_credentials
client_secret: faux
HTTP 401
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.error" == "invalid_client"
