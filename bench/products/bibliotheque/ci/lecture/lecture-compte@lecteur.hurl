# Généré par le banc. Ne pas modifier à la main.

# compte : lecteur

# Ouvrir une session
POST http://127.0.0.1:4460/api/reading/session
{"password": "{{reading_password}}"}
HTTP 201
[Captures]
account_token: jsonpath "$.token"

# Ajouter Dune
POST http://127.0.0.1:4460/api/reading/lists/{{list}}/items
Authorization: Bearer {{account_token}}
{"title": "Dune"}
HTTP 201
[Captures]
id: jsonpath "$.id"
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.id" isUuid
jsonpath "$.title" == "Dune"
jsonpath "$.addedAt" isIsoDate

# Relire la liste
GET http://127.0.0.1:4460/api/reading/lists/{{list}}/items
Authorization: Bearer {{account_token}}
HTTP 200
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.list" == "{{list}}"
jsonpath "$.items" count == 1
jsonpath "$.items[?@.id=='{{id}}'].title" == "Dune"
jsonpath "$.items[?@.id=='{{id}}'].addedAt" isIsoDate
