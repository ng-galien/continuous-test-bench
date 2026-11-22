# Généré par le banc. Ne pas modifier à la main.

# Écrire une note
POST http://127.0.0.1:4461/api/carnets/{{carnet}}/notes
{"text": "Relire Dune"}
HTTP 201
[Captures]
note: jsonpath "$.id"
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.id" exists
jsonpath "$.text" == "Relire Dune"

# Refuser une note vide
POST http://127.0.0.1:4461/api/carnets/{{carnet}}/notes
{"text": "  "}
HTTP 400
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.error" == "Texte attendu."

# Lire le carnet
GET http://127.0.0.1:4461/api/carnets/{{carnet}}/notes
HTTP 200
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$" count == 1
jsonpath "$[0].id" == {{note}}
jsonpath "$[0].text" == "Relire Dune"
