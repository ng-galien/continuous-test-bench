# Généré par le banc. Ne pas modifier à la main.

# Ouvrir une session
POST http://127.0.0.1:4460/api/reading/session
{"password": "{{reading_password}}"}
HTTP 201
[Captures]
token: jsonpath "$.token"
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.token" matches /\S/

# Refuser sans jeton
GET http://127.0.0.1:4460/api/reading/lists/{{list}}/items
HTTP 401
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.error" == "Jeton absent ou inconnu."

# Ajouter Dune
POST http://127.0.0.1:4460/api/reading/lists/{{list}}/items
Authorization: Bearer {{token}}
{"title": "Dune"}
HTTP 201
[Captures]
dune: jsonpath "$.id"
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.id" isUuid
jsonpath "$.title" == "Dune"
jsonpath "$.addedAt" isIsoDate

# Ajouter Fondation
POST http://127.0.0.1:4460/api/reading/lists/{{list}}/items
Authorization: Bearer {{token}}
{"title": "Fondation"}
HTTP 201
[Captures]
fondation: jsonpath "$.id"
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.id" isUuid
jsonpath "$.title" == "Fondation"
jsonpath "$.addedAt" isIsoDate

# Relire Dune
GET http://127.0.0.1:4460/api/reading/lists/{{list}}/items/{{dune}}
Authorization: Bearer {{token}}
HTTP 200
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.id" == "{{dune}}"
jsonpath "$.title" == "Dune"
jsonpath "$.addedAt" isIsoDate

# Lire la liste
GET http://127.0.0.1:4460/api/reading/lists/{{list}}/items
Authorization: Bearer {{token}}
HTTP 200
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.list" == "{{list}}"
jsonpath "$.items" count == 2
jsonpath "$.items[?@.id=='{{fondation}}'].title" == "Fondation"
jsonpath "$.items[?@.id=='{{fondation}}'].addedAt" isIsoDate
jsonpath "$.items[?@.id=='{{dune}}'].title" == "Dune"
jsonpath "$.items[?@.id=='{{dune}}'].addedAt" isIsoDate
