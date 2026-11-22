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

# Poser une étiquette
POST http://127.0.0.1:4460/api/books/{{book}}/tags
{"name": "classique"}
HTTP 201
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.tags" count == 1
jsonpath "$.tags[0]" == "classique"

# Étiquette en double
POST http://127.0.0.1:4460/api/books/{{book}}/tags
{"name": "classique"}
HTTP 409
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.errors" count == 1
jsonpath "$.errors[0]" == "L'étiquette « classique » est déjà posée sur ce livre."

# Étiquette vide
POST http://127.0.0.1:4460/api/books/{{book}}/tags
{"name": " "}
HTTP 422
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.errors" count == 1
jsonpath "$.errors[0]" == "Le nom de l'étiquette est obligatoire."

# Lire le livre
GET http://127.0.0.1:4460/api/books/{{book}}
HTTP 200
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.id" == {{book}}
jsonpath "$.isbn" == null
jsonpath "$.shelf" == "{{shelf}}"
jsonpath "$.title" == "Dune"
jsonpath "$.author" == "Frank Herbert"

# Compter par étiquette
GET http://127.0.0.1:4460/api/shelves/{{shelf}}/tags
HTTP 200
[Asserts]
header "content-type" == "application/json; charset=utf-8"
jsonpath "$.tags" count == 1
jsonpath "$.tags[0].name" == "classique"
jsonpath "$.tags[0].books" == 1
