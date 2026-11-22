# Généré par le banc. Ne pas modifier à la main.

# Créer un livre
POST http://127.0.0.1:4460/api/shelves/{{shelf}}/books
{"title": "Dune", "author": "Frank Herbert"}
HTTP 201
[Captures]
book: jsonpath "$.id"
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.id" exists

# Livre sans auteur
POST http://127.0.0.1:4460/api/shelves/{{shelf}}/books
{"title": "Fondation"}
HTTP 422
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.errors" count == 1
jsonpath "$.errors[0]" == "L'auteur est obligatoire."

# Poser une étiquette
POST http://127.0.0.1:4460/api/books/{{book}}/tags
{"name": "classique"}
HTTP 201
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.tags" count == 1
jsonpath "$.tags[0]" == "classique"

# Lire le catalogue
GET http://127.0.0.1:4460/api/shelves/{{shelf}}/catalog
HTTP 200
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.books" count == 1
jsonpath "$.books[0].id" == {{book}}
jsonpath "$.books[0].tags" count == 1
jsonpath "$.books[0].tags[0]" == "classique"
jsonpath "$.books[0].title" == "Dune"
jsonpath "$.books[0].author" == "Frank Herbert"
# jsonpath "$.books[0].href" ignorée : règle identifiant-livre

# Retirer l'étiquette
DELETE http://127.0.0.1:4460/api/books/{{book}}/tags
{"name": "classique"}
HTTP 200
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.tags" count == 0

# Livre inconnu
GET http://127.0.0.1:4460/api/books/0
HTTP 404
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.error" == "Livre introuvable."
