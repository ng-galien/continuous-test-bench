# Généré par le banc. Ne pas modifier à la main.

# compte : lecteur

# Demander un jeton
POST http://127.0.0.1:4462/token
[BasicAuth]
notes: {{notes_client_secret}}
[Form]
grant_type: password
username: bruno
password: {{bruno_password}}
scope: notes
HTTP 200
[Captures]
account_token: jsonpath "$.access_token"

# Écrire une note
POST http://127.0.0.1:4461/api/carnets/{{carnet}}/notes
Authorization: Bearer {{account_token}}
{"text": "À supprimer"}
HTTP 201
[Captures]
id: jsonpath "$.id"
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.id" isInteger
jsonpath "$.text" == "À supprimer"

# Supprimer la note
DELETE http://127.0.0.1:4461/api/carnets/{{carnet}}/notes/{{id}}
Authorization: Bearer {{account_token}}
HTTP 403
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.error" == "Suppression réservée à l'administrateur."

# Relire le carnet
GET http://127.0.0.1:4461/api/carnets/{{carnet}}/notes
Authorization: Bearer {{account_token}}
HTTP 200
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$" count == 1
jsonpath "$[?@.id=={{id}}].text" == "À supprimer"
